/**
 * Sketch: a loose, hand-drawn rendering of a photo for pen plotters.
 *
 * Instead of tracing edge pixels, this reads the direction the shapes flow in a
 * blurred copy of the photo (a smoothed structure tensor) and draws curved strokes
 * along it, the way an artist builds a drawing:
 *   1. Gesture: long, searching lines on the big shapes (pen layer 0).
 *   2. Accents: shorter, firmer lines on the strongest small edges (pen layer 1).
 *   3. Shading: patches of parallel hatching only in the darks (pen layer 2).
 * Each line is then made human: simplified to a confident curve, overshot past its
 * ends, repeated two or three times with drift, and sometimes broken by a gap.
 *
 * Works in millimetres and registers itself as the photo generator "sketch" in
 * Patterns, so seeds, pen splits, plotting order and export work as for the others.
 */
const Sketch = (function () {
    'use strict';

    const TAU = Math.PI * 2;
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

    // ── Grid helpers (a regular grid of cells over the drawing box) ──

    // Box blur along rows (horizontal) or down columns, edges clamped. Columns are done
    // a whole row at a time so memory is read in order.
    function boxBlurH(src, dst, w, h, r) {
        const inv = 1 / (2 * r + 1);
        for (let y = 0; y < h; y++) {
            const o = y * w;
            let acc = 0;
            for (let i = -r; i <= r; i++) acc += src[o + (i < 0 ? 0 : i >= w ? w - 1 : i)];
            for (let x = 0; x < w; x++) {
                dst[o + x] = acc * inv;
                const add = x + r + 1;
                const sub = x - r;
                acc += src[o + (add >= w ? w - 1 : add)] - src[o + (sub < 0 ? 0 : sub)];
            }
        }
    }

    function boxBlurV(src, dst, w, h, r) {
        const inv = 1 / (2 * r + 1);
        const acc = new Float32Array(w);
        for (let i = -r; i <= r; i++) {
            const o = (i < 0 ? 0 : i >= h ? h - 1 : i) * w;
            for (let x = 0; x < w; x++) acc[x] += src[o + x];
        }
        for (let y = 0; y < h; y++) {
            const o = y * w;
            const add = y + r + 1;
            const sub = y - r;
            const oa = (add >= h ? h - 1 : add) * w;
            const os = (sub < 0 ? 0 : sub) * w;
            for (let x = 0; x < w; x++) {
                dst[o + x] = acc[x] * inv;
                acc[x] += src[oa + x] - src[os + x];
            }
        }
    }

    /** Gaussian-like blur from three box passes; sigma in cells. */
    function blur(src, w, h, sigma) {
        const out = Float32Array.from(src);
        if (!(sigma >= 0.5)) return out;
        const r = Math.max(1, Math.round(Math.sqrt(sigma * sigma + 0.25) - 0.5));
        const tmp = new Float32Array(src.length);
        for (let k = 0; k < 3; k++) {
            boxBlurH(out, tmp, w, h, r);
            boxBlurV(tmp, out, w, h, r);
        }
        return out;
    }

    function percentile(arr, q) {
        const step = Math.max(1, Math.floor(arr.length / 40000));
        const s = [];
        for (let i = 0; i < arr.length; i += step) s.push(arr[i]);
        s.sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.floor(q * s.length))] || 0;
    }

    function makeGrid(b, cell) {
        const w = Math.max(4, Math.ceil(b.w / cell));
        const h = Math.max(4, Math.ceil(b.h / cell));
        return { w, h, c: cell, x: b.x, y: b.y };
    }

    // Bilinear sample of a grid array at a point in mm.
    function sampler(G) {
        return function (arr, x, y) {
            let u = (x - G.x) / G.c - 0.5;
            let v = (y - G.y) / G.c - 0.5;
            u = clamp(u, 0, G.w - 1.001);
            v = clamp(v, 0, G.h - 1.001);
            const i = u | 0;
            const j = v | 0;
            const fu = u - i;
            const fv = v - j;
            const k = i + j * G.w;
            return (
                (arr[k] * (1 - fu) + arr[k + 1] * fu) * (1 - fv) +
                (arr[k + G.w] * (1 - fu) + arr[k + G.w + 1] * fu) * fv
            );
        };
    }

    /** Edge strength (0..1, from gradient magnitude) of a grid blurred by sigma mm. */
    function edgeMap(dark, G, sigmaMm, localWeight) {
        const s = blur(dark, G.w, G.h, sigmaMm / G.c);
        const w = G.w;
        const h = G.h;
        const gx = new Float32Array(w * h);
        const gy = new Float32Array(w * h);
        const mag = new Float32Array(w * h);
        for (let y = 0; y < h; y++) {
            const ym = Math.max(0, y - 1) * w;
            const yp = Math.min(h - 1, y + 1) * w;
            for (let x = 0; x < w; x++) {
                const xm = Math.max(0, x - 1);
                const xp = Math.min(w - 1, x + 1);
                const k = x + y * w;
                const dx = (s[xp + y * w] - s[xm + y * w]) / (2 * G.c);
                const dy = (s[x + yp] - s[x + ym]) / (2 * G.c);
                gx[k] = dx;
                gy[k] = dy;
                mag[k] = Math.sqrt(dx * dx + dy * dy);
            }
        }
        const top = Math.max(1e-4, percentile(mag, 0.985));
        // Judge each edge against its neighbourhood as well as the whole photo, so soft
        // features (eyes, lips, folds) still count next to a hard silhouette.
        const local = blur(mag, w, h, 6 / G.c);
        const E = new Float32Array(w * h);
        const fade = Math.max(2, Math.round(1.5 / G.c));
        for (let k = 0; k < E.length; k++) {
            const g = mag[k] / top;
            const l = mag[k] / (2.2 * local[k] + 0.18 * top);
            // Fade out right at the frame, where a blur only sees half a neighbourhood.
            const x = k % w;
            const y = (k / w) | 0;
            const edge = Math.min(x, y, w - 1 - x, h - 1 - y);
            E[k] = Math.min(1, Math.max(g, localWeight * l)) * Math.min(1, edge / fade);
        }
        return { E, gx, gy, top };
    }

    // ── Human strokes ──

    function polyLen(p) {
        let L = 0;
        for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        return L;
    }

    /** Uniform Catmull-Rom through the points, sampled about every `step` mm. */
    function spline(p, step) {
        if (p.length < 3) return p.slice();
        const out = [p[0]];
        for (let i = 0; i < p.length - 1; i++) {
            const p0 = p[Math.max(0, i - 1)];
            const p1 = p[i];
            const p2 = p[i + 1];
            const p3 = p[Math.min(p.length - 1, i + 2)];
            const seg = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
            const n = Math.max(1, Math.ceil(seg / step));
            for (let s = 1; s <= n; s++) {
                const t = s / n;
                const t2 = t * t;
                const t3 = t2 * t;
                const f = (a, b, c, d) =>
                    0.5 *
                    (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
                out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
            }
        }
        return out;
    }

    /** Moving average that keeps both ends in place. */
    function smoothPts(p, r) {
        if (r < 1 || p.length < 3) return p;
        const out = [];
        for (let i = 0; i < p.length; i++) {
            const k = Math.min(r, i, p.length - 1 - i);
            let sx = 0;
            let sy = 0;
            for (let j = i - k; j <= i + k; j++) {
                sx += p[j][0];
                sy += p[j][1];
            }
            out.push([sx / (2 * k + 1), sy / (2 * k + 1)]);
        }
        return out;
    }

    /** Continue a stroke past its end along its last direction, curling slightly. */
    function overshoot(p, len, curl, fromStart) {
        if (len <= 0.05 || p.length < 2) return p;
        const n = p.length;
        const a = fromStart ? p[Math.min(n - 1, 3)] : p[Math.max(0, n - 4)];
        const e = fromStart ? p[0] : p[n - 1];
        let ang = Math.atan2(e[1] - a[1], e[0] - a[0]);
        const steps = Math.max(1, Math.round(len / 0.5));
        const ext = [];
        let x = e[0];
        let y = e[1];
        for (let i = 0; i < steps; i++) {
            ang += curl / steps;
            x += Math.cos(ang) * (len / steps);
            y += Math.sin(ang) * (len / steps);
            ext.push([x, y]);
        }
        return fromStart ? ext.reverse().concat(p) : p.concat(ext);
    }

    /**
     * Turn one traced path into one to four hand-drawn strokes: a confident curve that
     * overshoots its ends, repeated with drift, sometimes broken by a small gap.
     */
    function humanize(raw, o, r, N, out, pen) {
        let p = Patterns.rdp(smoothPts(raw, 2), o.simplify);
        p = spline(p, 0.4);
        if (p.length < 2) return;
        const L0 = polyLen(p);
        if (L0 < o.minLen) return;
        const over = o.over * Math.min(1, L0 / 12);
        p = overshoot(p, over * (0.2 + 0.8 * r()), (r() - 0.5) * 0.5 * o.loose, true);
        p = overshoot(p, over * (0.4 + 0.8 * r()), (r() - 0.5) * 0.7 * o.loose, false);

        // Arc length and normals of the base curve.
        const n = p.length;
        const s = new Float32Array(n);
        const nx = new Float32Array(n);
        const ny = new Float32Array(n);
        for (let i = 1; i < n; i++) s[i] = s[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        for (let i = 0; i < n; i++) {
            const a = p[Math.max(0, i - 1)];
            const b = p[Math.min(n - 1, i + 1)];
            const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
            nx[i] = -(b[1] - a[1]) / l;
            ny[i] = (b[0] - a[0]) / l;
        }
        const L = s[n - 1];
        const passes = Math.max(1, o.passes | 0);
        for (let k = 0; k < passes; k++) {
            const first = k === 0;
            const amp = o.drift * (first ? 0.45 : 1);
            const shift = (r() - 0.5) * 2 * o.drift * (first ? 0.3 : 0.9);
            const z = r() * 200;
            const t0 = first ? 0 : r() * 0.22 * L;
            const t1 = first ? L : L * (0.78 + 0.22 * r());
            const freq = 1 / (6 + 10 * r());
            let cur = [];
            // A gap now and then, as if the pen skipped or the hand paused.
            const gapAt = r() < o.gaps ? t0 + (t1 - t0) * (0.25 + 0.5 * r()) : -1;
            const gapLen = 0.6 + 1.6 * r();
            for (let i = 0; i < n; i++) {
                if (s[i] < t0 || s[i] > t1) continue;
                if (gapAt >= 0 && s[i] > gapAt && s[i] < gapAt + gapLen) {
                    if (cur.length > 1) {
                        cur.pen = pen;
                        out.push(cur);
                    }
                    cur = [];
                    continue;
                }
                // Drift grows away from where the stroke starts, like a hand losing the line.
                const grow = 0.55 + 0.45 * Math.min(1, (s[i] - t0) / 10);
                const off =
                    shift +
                    amp * grow * N(s[i] * freq, z, k * 3.1 + pen) * 1.6 +
                    o.wobble * N(s[i] * 0.7, z + 40, 9.7);
                cur.push([p[i][0] + nx[i] * off, p[i][1] + ny[i] * off]);
            }
            if (cur.length > 1) {
                cur.pen = pen;
                out.push(cur);
            }
        }
    }

    // ── Main ──

    function draw(P, b, r, N, D) {
        const loose = clamp(P.loose, 0, 1);
        const detail = clamp(P.detail, 0, 1);
        const hatchAmt = clamp(P.hatch, 0, 1);
        const lines = [];

        // 1. Sample the photo's darkness on a grid (2x2 samples per cell).
        const cell = Math.max(0.35, Math.sqrt((b.w * b.h) / 220000));
        const G = makeGrid(b, cell);
        const bil = sampler(G);
        const dark = new Float32Array(G.w * G.h);
        // Sample only inside the box, so its edge never reads as a line in the photo.
        const sx = (v) => Math.min(b.x + b.w - 0.01, v);
        const sy = (v) => Math.min(b.y + b.h - 0.01, v);
        for (let y = 0; y < G.h; y++) {
            for (let x = 0; x < G.w; x++) {
                const mx = G.x + (x + 0.25) * cell;
                const my = G.y + (y + 0.25) * cell;
                const h = cell / 2;
                dark[x + y * G.w] =
                    (D(sx(mx), sy(my)) +
                        D(sx(mx + h), sy(my)) +
                        D(sx(mx), sy(my + h)) +
                        D(sx(mx + h), sy(my + h))) /
                    4;
            }
        }
        const tone = blur(dark, G.w, G.h, 0.8 / cell);

        // 2. Direction field: structure tensor of a blurred copy, smoothed heavily so the
        //    strokes follow the form rather than every wiggle of an edge.
        // More detail means a finer look at the photo.
        const scale = 1.25 - 0.5 * detail;
        const fine = edgeMap(dark, G, (0.55 + 0.35 * loose) * scale, 0.8);
        const coarse = edgeMap(dark, G, (1.0 + 1.6 * loose) * scale, 0.35);
        const Jxx = new Float32Array(G.w * G.h);
        const Jxy = new Float32Array(G.w * G.h);
        const Jyy = new Float32Array(G.w * G.h);
        const reg = 0.015 * coarse.top * coarse.top;
        for (let y = 0; y < G.h; y++) {
            for (let x = 0; x < G.w; x++) {
                const k = x + y * G.w;
                const ax = coarse.gx[k];
                const ay = coarse.gy[k];
                // Where the photo is flat, fall back to a gentle drifting direction.
                const phi = N(x * cell * 0.02, y * cell * 0.02, 5.5) * Math.PI;
                const c = Math.cos(phi);
                const s = Math.sin(phi);
                Jxx[k] = ax * ax + reg * c * c;
                Jxy[k] = ax * ay + reg * c * s;
                Jyy[k] = ay * ay + reg * s * s;
            }
        }
        const sigT = ((1.5 + 3 * loose) * scale) / cell;
        const Txx = blur(Jxx, G.w, G.h, sigT);
        const Txy = blur(Jxy, G.w, G.h, sigT);
        const Tyy = blur(Jyy, G.w, G.h, sigT);

        // Unit tangent (along the edge, across the gradient) at a point.
        function tangent(x, y) {
            const a = bil(Txx, x, y);
            const bxy = bil(Txy, x, y);
            const c = bil(Tyy, x, y);
            const th = 0.5 * Math.atan2(2 * bxy, a - c);
            return [-Math.sin(th), Math.cos(th)];
        }

        // 3. Occupancy, so each edge gets one stroke (its repeats are added later).
        const oc = Math.max(0.4, 0.6 - 0.2 * detail);
        const ow = Math.ceil(b.w / oc) + 1;
        const oh = Math.ceil(b.h / oc) + 1;
        const occ = new Int32Array(ow * oh).fill(-1);
        function free(x, y, id, rad) {
            const cx = Math.floor((x - b.x) / oc);
            const cy = Math.floor((y - b.y) / oc);
            for (let j = -rad; j <= rad; j++) {
                const Y = cy + j;
                if (Y < 0 || Y >= oh) continue;
                for (let i = -rad; i <= rad; i++) {
                    const X = cx + i;
                    if (X < 0 || X >= ow) continue;
                    const v = occ[X + Y * ow];
                    if (v >= 0 && v !== id) return false;
                }
            }
            return true;
        }
        function mark(pts, id) {
            for (const q of pts) {
                const X = Math.floor((q[0] - b.x) / oc);
                const Y = Math.floor((q[1] - b.y) / oc);
                if (X >= 0 && Y >= 0 && X < ow && Y < oh) occ[X + Y * ow] = id;
            }
        }
        const inside = (x, y) => x > b.x && x < b.x + b.w && y > b.y && y < b.y + b.h;

        let nextId = 0;
        const STEP = 0.5;

        function traceDir(x, y, dx, dy, o, id) {
            const pts = [];
            let len = 0;
            let weak = 0;
            const maxSteps = Math.ceil(o.maxLen / STEP);
            for (let i = 0; i < maxSteps; i++) {
                let [tx, ty] = tangent(x, y);
                if (tx * dx + ty * dy < 0) {
                    tx = -tx;
                    ty = -ty;
                }
                // Break at sharp corners: an artist lifts the pen there.
                if (tx * dx + ty * dy < o.turnCos) break;
                let nx = dx * o.inertia + tx * (1 - o.inertia);
                let ny = dy * o.inertia + ty * (1 - o.inertia);
                let l = Math.hypot(nx, ny) || 1;
                nx /= l;
                ny /= l;
                // Pull gently back onto the edge, so lines drift but don't wander off.
                if (o.snap > 0) {
                    const e0 = o.E;
                    const ex = (bil(e0, x + cell, y) - bil(e0, x - cell, y)) / (2 * cell);
                    const ey = (bil(e0, x, y + cell) - bil(e0, x, y - cell)) / (2 * cell);
                    const comp = clamp((ex * -ny + ey * nx) * o.snap, -0.45, 0.45);
                    const sx = nx - ny * comp;
                    const sy = ny + nx * comp;
                    nx = sx;
                    ny = sy;
                    l = Math.hypot(nx, ny) || 1;
                    nx /= l;
                    ny /= l;
                }
                x += nx * STEP;
                y += ny * STEP;
                if (!inside(x, y)) break;
                if (!free(x, y, id, o.rad)) break;
                if (bil(o.E, x, y) < o.tStop) {
                    weak++;
                    if (weak * STEP > o.bridge) break;
                } else weak = 0;
                pts.push([x, y]);
                len += STEP;
                dx = nx;
                dy = ny;
            }
            if (weak > 0) pts.length = Math.max(0, pts.length - weak);
            return pts;
        }

        function contourPass(o, pen) {
            const E = o.E;
            const cand = [];
            for (let k = 0; k < E.length; k++) {
                if (E[k] > o.tSeed) cand.push(k);
            }
            const key = new Float32Array(cand.length);
            for (let i = 0; i < cand.length; i++) key[i] = E[cand[i]] * (0.5 + r());
            const idx = Array.from(cand.keys()).sort((a, c) => key[c] - key[a]);
            let made = 0;
            for (const ii of idx) {
                if (made >= o.maxStrokes) break;
                const k = cand[ii];
                const x = G.x + ((k % G.w) + r()) * cell;
                const y = G.y + (Math.floor(k / G.w) + r()) * cell;
                if (!inside(x, y) || !free(x, y, -2, o.rad)) continue;
                const id = nextId++;
                const [tx, ty] = tangent(x, y);
                const lim = o.len * (0.55 + 0.9 * r());
                const fw = traceDir(x, y, tx, ty, Object.assign({}, o, { maxLen: lim / 2 }), id);
                const bk = traceDir(x, y, -tx, -ty, Object.assign({}, o, { maxLen: lim / 2 }), id);
                const pts = bk.reverse().concat([[x, y]], fw);
                if (polyLen(pts) < o.minLen) {
                    // Too short to draw, but keep its spot so the area isn't retried endlessly.
                    mark([[x, y]], id);
                    continue;
                }
                mark(pts, id);
                humanize(pts, o.human, r, N, lines, pen);
                made++;
            }
        }

        const human = {
            loose: loose,
            simplify: 0.12 + 0.5 * loose,
            over: 0.6 + 3.2 * loose,
            drift: 0.12 + 0.75 * loose,
            wobble: 0.04 + 0.12 * loose,
            gaps: 0.08 + 0.35 * loose,
            passes: P.passes,
            minLen: 2.2
        };
        const len = P.len;

        // Gesture: the big shapes, long and loose.
        contourPass(
            {
                E: coarse.E,
                tSeed: 0.62 - 0.32 * detail,
                tStop: 0.3 - 0.15 * detail,
                bridge: 1.5 + 4 * loose,
                maxLen: len,
                len: len,
                inertia: 0.55 + 0.35 * loose,
                snap: 0.9 * (1 - loose) + 0.15,
                turnCos: Math.cos(1.0),
                rad: Math.round((1.6 + 1.2 * loose - 0.6 * detail) / oc),
                minLen: 3 + 3 * loose,
                maxStrokes: 4000,
                human: human
            },
            0
        );

        // Accents: firmer, shorter lines on the strongest small edges (eyes, mouth, folds).
        contourPass(
            {
                E: fine.E,
                tSeed: 0.66 - 0.4 * detail,
                tStop: 0.32 - 0.18 * detail,
                bridge: 0.8 + 1.5 * loose,
                maxLen: len * 0.5,
                len: len * 0.5,
                inertia: 0.4 + 0.3 * loose,
                snap: 1.2 * (1 - loose) + 0.3,
                turnCos: Math.cos(0.9),
                rad: Math.max(1, Math.round((1.0 - 0.4 * detail) / oc)),
                minLen: 1.6 + 1.5 * loose,
                maxStrokes: 6000,
                human: Object.assign({}, human, {
                    drift: human.drift * 0.6,
                    over: human.over * 0.6,
                    passes: Math.max(1, P.passes - 1)
                })
            },
            1
        );

        // Shading: patches of parallel hatching only in the darks, crossed in the darkest.
        // Thresholds come from the photo's own tones, so a dark sweater doesn't fill solid.
        if (hatchAmt > 0) {
            const inBox = [];
            for (let k = 0; k < tone.length; k++) if (dark[k] > 0.02) inBox.push(tone[k]);
            const tq = (q) => percentile(Float32Array.from(inBox), q);
            const cover = 0.06 + 0.42 * hatchAmt;
            const t1 = Math.max(0.3, tq(1 - cover));
            const t2 = Math.max(t1 + 0.12, tq(1 - cover * 0.4));
            const t3 = Math.max(t2 + 0.1, tq(1 - cover * 0.12));
            const levels = [
                { t: t1, ang: -0.95 },
                { t: t2, ang: -0.95 + 1.2 },
                { t: t3, ang: -0.95 - 0.7 }
            ];
            const S = 4.5 + 5 * loose + (P.len / 80) * 3;
            const sMin = 0.75;
            const sMax = 1.9 + 0.8 * loose;
            levels.forEach(function (lv) {
                if (lv.t >= 0.97) return;
                const pitch = S * 0.7;
                const oy = r() * pitch;
                const ox = r() * pitch;
                for (let gy = b.y - oy; gy < b.y + b.h; gy += pitch) {
                    for (let gx = b.x - ox; gx < b.x + b.w; gx += pitch) {
                        const cx = gx + (r() - 0.2) * pitch;
                        const cy = gy + (r() - 0.2) * pitch;
                        if (!inside(cx, cy)) continue;
                        const t = bil(tone, cx, cy);
                        if (t < lv.t) continue;
                        // Mostly a steady hand angle, turned a little toward the form.
                        const [fx, fy] = tangent(cx, cy);
                        let d = Math.atan2(fy, fx) - lv.ang;
                        d -= Math.round(d / Math.PI) * Math.PI;
                        const ang = lv.ang + 0.3 * d + (r() - 0.5) * 0.25;
                        hatchPatch(cx, cy, ang, t, lv.t, S, sMin, sMax, 2);
                    }
                }
            });
        }

        function hatchPatch(cx, cy, ang, t, thr, S, sMin, sMax, pen) {
            const ux = Math.cos(ang);
            const uy = Math.sin(ang);
            const px = -uy;
            const py = ux;
            const dens = clamp((t - thr) / Math.max(0.05, 1 - thr), 0, 1);
            const spacing = sMax - Math.sqrt(dens) * (sMax - sMin);
            const halfW = S * (0.5 + 0.18 * r());
            const slant = (r() - 0.5) * 0.9;
            for (let off = -halfW; off <= halfW; off += spacing * (0.8 + 0.4 * r())) {
                const len = S * (0.75 + 0.55 * r());
                const along = off * slant + (r() - 0.5) * S * 0.12;
                const mx = cx + px * off + ux * along;
                const my = cy + py * off + uy * along;
                if (!inside(mx, my) || bil(tone, mx, my) < thr - 0.04) continue;
                // Keep the stroke inside the dark it shades.
                let a = 0;
                let z = 0;
                while (a < len / 2) {
                    const q = a + 0.4;
                    const xx = mx - ux * q;
                    const yy = my - uy * q;
                    if (!inside(xx, yy) || bil(tone, xx, yy) < thr - 0.06) break;
                    a = q;
                }
                while (z < len / 2) {
                    const q = z + 0.4;
                    const xx = mx + ux * q;
                    const yy = my + uy * q;
                    if (!inside(xx, yy) || bil(tone, xx, yy) < thr - 0.06) break;
                    z = q;
                }
                const L = a + z;
                if (L < 1.4) continue;
                const bow = (r() - 0.5) * L * (0.04 + 0.1 * loose);
                const pts = [];
                const segs = Math.max(3, Math.ceil(L / 1.2));
                for (let i = 0; i <= segs; i++) {
                    const f = i / segs;
                    const along2 = -a + L * f;
                    const bend = bow * 4 * f * (1 - f) + 0.06 * N(mx * 0.3 + f, my * 0.3, 21.3);
                    pts.push([mx + ux * along2 + px * bend, my + uy * along2 + py * bend]);
                }
                // A quick flick back at the end now and then, like a fast hatch.
                if (r() < 0.12 * loose) {
                    const e = pts[pts.length - 1];
                    pts.push([e[0] - ux * 0.6 + px * 0.5, e[1] - uy * 0.6 + py * 0.5]);
                }
                pts.pen = pen;
                lines.push(pts);
            }
        }

        if (!lines.length) lines.note = 'No lines found. Try more Detail or a photo with more contrast.';
        return lines;
    }

    const GENERATOR = {
        name: 'Sketch',
        img: true,
        seeded: true,
        layers: ['Gesture', 'Accents', 'Shading'],
        f: draw,
        p: [
            ['loose', 'Looseness', 0, 1, 0.01, 0.5],
            ['len', 'Stroke length (mm)', 6, 80, 1, 28],
            ['passes', 'Passes', 1, 4, 1, 2],
            ['detail', 'Detail', 0, 1, 0.01, 0.5],
            ['hatch', 'Hatching', 0, 1, 0.01, 0.5]
        ]
    };

    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.sketch = GENERATOR;

    return { draw: draw, GENERATOR: GENERATOR, TAU: TAU };
})();
