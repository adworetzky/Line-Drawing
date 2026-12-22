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

    function drawFlow(P, b, r, N, D, shadeOnly) {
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
        if (!shadeOnly) contourPass(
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
        if (!shadeOnly) contourPass(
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

    // ── Drawn from a line-art map (the in-browser model's output) ──
    //
    // The model decides which lines a person would draw. From its ink map we:
    //   1. keep the inked pixels (hysteresis, so faint lines survive only if they touch
    //      strong ones), fill pinholes and thin them to one-pixel centre lines;
    //   2. trace the centre lines into segments, prune spurs and rejoin segments that
    //      continue each other, so a line runs on through junctions and small breaks;
    //   3. judge each stroke (length, darkness, weight, lines already drawn alongside it) and keep the
    //      ones that carry the drawing;
    //   4. redraw each in a human hand: simplified, wobbling, overshooting at its ends and
    //      corners, heavy lines gone over twice.

    const N8X = [0, 1, 1, 1, 0, -1, -1, -1];
    const N8Y = [-1, -1, 0, 1, 1, 1, 0, -1];

    /** Inked pixels: above hi, or above lo and connected to one above hi. */
    function hysteresis(I, w, h, lo, hi) {
        const M = new Uint8Array(w * h);
        const st = [];
        for (let k = 0; k < I.length; k++) {
            if (I[k] >= hi) {
                M[k] = 1;
                st.push(k);
            }
        }
        while (st.length) {
            const k = st.pop();
            const x = k % w;
            const y = (k / w) | 0;
            for (let d = 0; d < 8; d++) {
                const X = x + N8X[d];
                const Y = y + N8Y[d];
                if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
                const q = X + Y * w;
                if (!M[q] && I[q] >= lo) {
                    M[q] = 1;
                    st.push(q);
                }
            }
        }
        return M;
    }

    /** Fill holes in the mask smaller than maxArea pixels (they thin into tiny loops). */
    function fillHoles(M, w, h, maxArea) {
        const seen = new Uint8Array(w * h);
        const comp = [];
        for (let k0 = 0; k0 < M.length; k0++) {
            if (M[k0] || seen[k0]) continue;
            comp.length = 0;
            let border = false;
            const st = [k0];
            seen[k0] = 1;
            while (st.length) {
                const k = st.pop();
                comp.push(k);
                const x = k % w;
                const y = (k / w) | 0;
                if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
                if (x > 0 && !M[k - 1] && !seen[k - 1]) (seen[k - 1] = 1), st.push(k - 1);
                if (x < w - 1 && !M[k + 1] && !seen[k + 1]) (seen[k + 1] = 1), st.push(k + 1);
                if (y > 0 && !M[k - w] && !seen[k - w]) (seen[k - w] = 1), st.push(k - w);
                if (y < h - 1 && !M[k + w] && !seen[k + w]) (seen[k + w] = 1), st.push(k + w);
            }
            if (!border && comp.length <= maxArea) for (const k of comp) M[k] = 1;
        }
    }

    /** Chamfer distance (in pixels) from each inked pixel to the nearest blank one. */
    function distanceIn(M, w, h) {
        const D = new Float32Array(w * h);
        const INF = 1e9;
        for (let k = 0; k < M.length; k++) D[k] = M[k] ? INF : 0;
        const a = 1;
        const c = 1.4142;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const k = x + y * w;
                if (!D[k]) continue;
                let v = D[k];
                if (x > 0) v = Math.min(v, D[k - 1] + a);
                if (y > 0) {
                    v = Math.min(v, D[k - w] + a);
                    if (x > 0) v = Math.min(v, D[k - w - 1] + c);
                    if (x < w - 1) v = Math.min(v, D[k - w + 1] + c);
                }
                if (x === 0 || y === 0 || x === w - 1) v = Math.min(v, 1);
                D[k] = v;
            }
        }
        for (let y = h - 1; y >= 0; y--) {
            for (let x = w - 1; x >= 0; x--) {
                const k = x + y * w;
                if (!D[k]) continue;
                let v = D[k];
                if (x < w - 1) v = Math.min(v, D[k + 1] + a);
                if (y < h - 1) {
                    v = Math.min(v, D[k + w] + a);
                    if (x < w - 1) v = Math.min(v, D[k + w + 1] + c);
                    if (x > 0) v = Math.min(v, D[k + w - 1] + c);
                }
                if (y === h - 1) v = Math.min(v, 1);
                D[k] = v;
            }
        }
        return D;
    }

    /** Zhang-Suen thinning, in place, to one-pixel centre lines. */
    function thin(M, w, h) {
        const del = [];
        const P = new Array(9);
        let changed = true;
        let iter = 0;
        while (changed && iter++ < 60) {
            changed = false;
            for (let pass = 0; pass < 2; pass++) {
                del.length = 0;
                for (let y = 1; y < h - 1; y++) {
                    for (let x = 1; x < w - 1; x++) {
                        const k = x + y * w;
                        if (!M[k]) continue;
                        // P2..P9 clockwise from north.
                        P[1] = M[k - w];
                        P[2] = M[k - w + 1];
                        P[3] = M[k + 1];
                        P[4] = M[k + w + 1];
                        P[5] = M[k + w];
                        P[6] = M[k + w - 1];
                        P[7] = M[k - 1];
                        P[8] = M[k - w - 1];
                        let B = 0;
                        for (let i = 1; i <= 8; i++) B += P[i];
                        if (B < 2 || B > 6) continue;
                        let A = 0;
                        for (let i = 1; i <= 8; i++) if (!P[i] && P[i === 8 ? 1 : i + 1]) A++;
                        if (A !== 1) continue;
                        if (pass === 0) {
                            if (P[1] && P[3] && P[5]) continue;
                            if (P[3] && P[5] && P[7]) continue;
                        } else {
                            if (P[1] && P[3] && P[7]) continue;
                            if (P[1] && P[5] && P[7]) continue;
                        }
                        del.push(k);
                    }
                }
                if (del.length) changed = true;
                for (const k of del) M[k] = 0;
            }
        }
        // Clear the frame row/column, which thinning never touches.
        for (let x = 0; x < w; x++) M[x] = M[x + (h - 1) * w] = 0;
        for (let y = 0; y < h; y++) M[y * w] = M[w - 1 + y * w] = 0;
    }

    /** Neighbour count of a skeleton pixel. */
    function degree(S, w, k) {
        return (
            S[k - w - 1] + S[k - w] + S[k - w + 1] + S[k - 1] + S[k + 1] + S[k + w - 1] + S[k + w] + S[k + w + 1]
        );
    }

    /**
     * Trace a one-pixel skeleton into segments between end and junction pixels.
     * Junction pixels may be shared by several segments; every other pixel is used once.
     */
    function traceSkeleton(S, w, h) {
        const node = new Uint8Array(w * h); // 1 end, 2 junction
        for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
                const k = x + y * w;
                if (!S[k]) continue;
                const d = degree(S, w, k);
                if (d <= 1) node[k] = 1;
                else if (d >= 3) {
                    // Count separate neighbour runs: a staircase corner has 3 neighbours
                    // but only 2 runs, and is not a real junction.
                    let runs = 0;
                    for (let i = 0; i < 8; i++) {
                        const a = S[x + N8X[i] + (y + N8Y[i]) * w];
                        const b2 = S[x + N8X[(i + 1) % 8] + (y + N8Y[(i + 1) % 8]) * w];
                        if (!a && b2) runs++;
                    }
                    if (runs >= 3 || d >= 5) node[k] = 2;
                }
            }
        }
        const used = new Uint8Array(w * h);
        const segs = [];
        function walk(start, first) {
            const pts = [start, first];
            let prev = start;
            let cur = first;
            used[first] = node[first] === 2 ? used[first] : 1;
            while (!node[cur]) {
                const x = cur % w;
                const y = (cur / w) | 0;
                let next = -1;
                // Prefer edge neighbours over diagonal ones, so staircases are walked in order.
                for (let pass = 0; pass < 2 && next < 0; pass++) {
                    for (let d = pass; d < 8; d += 2) {
                        const q = x + N8X[d] + (y + N8Y[d]) * w;
                        if (!S[q] || q === prev) continue;
                        if (node[q] === 2 && q !== start) {
                            next = q;
                            break;
                        }
                        if (used[q] || node[q] === 2) continue;
                        next = q;
                        break;
                    }
                }
                if (next < 0) break;
                if (node[next] !== 2) used[next] = 1;
                pts.push(next);
                prev = cur;
                cur = next;
                if (cur === start) break;
            }
            return pts;
        }
        for (let k = 0; k < S.length; k++) {
            if (!node[k] || (node[k] === 1 && used[k])) continue;
            const x = k % w;
            const y = (k / w) | 0;
            if (node[k] === 1) used[k] = 1;
            for (let d = 0; d < 8; d++) {
                const q = x + N8X[d] + (y + N8Y[d]) * w;
                if (!S[q] || used[q]) continue;
                if (node[q] === 2 && node[k] === 2) continue; // inside a junction cluster
                const seg = walk(k, q);
                if (seg.length >= 2) segs.push(seg);
            }
        }
        // Closed loops with no end or junction.
        for (let k = 0; k < S.length; k++) {
            if (!S[k] || used[k] || node[k]) continue;
            used[k] = 1;
            const x = k % w;
            const y = (k / w) | 0;
            for (let d = 0; d < 8; d++) {
                const q = x + N8X[d] + (y + N8Y[d]) * w;
                if (S[q] && !used[q]) {
                    const seg = walk(k, q);
                    seg.push(k);
                    if (seg.length > 3) segs.push(seg);
                    break;
                }
            }
        }
        return segs.map(function (seg) {
            const pts = seg.map((k) => [k % w, (k / w) | 0]);
            pts.startNode = node[seg[0]];
            pts.endNode = node[seg[seg.length - 1]];
            return pts;
        });
    }

    /** Unit direction leaving a polyline at one end, read over `span` points. */
    function endDir(p, atEnd, span) {
        const n = p.length;
        const m = Math.min(n - 1, span);
        const a = atEnd ? p[n - 1] : p[0];
        const b = atEnd ? p[n - 1 - m] : p[m];
        const dx = a[0] - b[0];
        const dy = a[1] - b[1];
        const l = Math.hypot(dx, dy) || 1;
        return [dx / l, dy / l];
    }

    /**
     * Join segments that continue each other, at a junction (ends touching) or across a
     * small break, so strokes run on as a hand would draw them.
     */
    function joinSegments(segs, bridgePx) {
        const ends = [];
        segs.forEach(function (p, i) {
            ends.push({ s: i, e: 0, p: p[0], d: endDir(p, false, 6) });
            ends.push({ s: i, e: 1, p: p[p.length - 1], d: endDir(p, true, 6) });
        });
        // Bucket ends on a grid for neighbour lookups.
        const cs = Math.max(4, bridgePx);
        const grid = new Map();
        ends.forEach(function (E, i) {
            const key = Math.floor(E.p[0] / cs) + ',' + Math.floor(E.p[1] / cs);
            if (!grid.has(key)) grid.set(key, []);
            grid.get(key).push(i);
        });
        const pairs = [];
        ends.forEach(function (A, i) {
            const gx = Math.floor(A.p[0] / cs);
            const gy = Math.floor(A.p[1] / cs);
            for (let j2 = -1; j2 <= 1; j2++) {
                for (let i2 = -1; i2 <= 1; i2++) {
                    const list = grid.get(gx + i2 + ',' + (gy + j2));
                    if (!list) continue;
                    for (const j of list) {
                        if (j <= i) continue;
                        const B = ends[j];
                        if (B.s === A.s && segs[A.s].length < 12) continue;
                        const dx = B.p[0] - A.p[0];
                        const dy = B.p[1] - A.p[1];
                        const dist = Math.hypot(dx, dy);
                        if (dist > bridgePx) continue;
                        // Continuing means the two ends point at each other.
                        const cont = -(A.d[0] * B.d[0] + A.d[1] * B.d[1]);
                        const touching = dist <= 2.9;
                        if (cont < (touching ? 0.5 : 0.82)) continue;
                        if (!touching) {
                            // The gap itself must lie along the line.
                            const along = (A.d[0] * dx + A.d[1] * dy) / (dist || 1);
                            if (along < 0.75) continue;
                        }
                        pairs.push({ i: i, j: j, cost: 1 - cont + (touching ? 0 : 0.25 + (0.5 * dist) / bridgePx) });
                    }
                }
            }
        });
        pairs.sort((a, c) => a.cost - c.cost);
        const link = new Int32Array(ends.length).fill(-1);
        // Union-find over segments, so a chain never links back into itself.
        const parent = segs.map((_, i) => i);
        const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
        for (const pr of pairs) {
            if (link[pr.i] >= 0 || link[pr.j] >= 0) continue;
            const a = find(ends[pr.i].s);
            const c = find(ends[pr.j].s);
            if (a === c) continue;
            parent[a] = c;
            link[pr.i] = pr.j;
            link[pr.j] = pr.i;
        }
        // Walk chains from segments with a free end.
        const done = new Uint8Array(segs.length);
        const out = [];
        function chainFrom(s, enterEnd) {
            const pts = [];
            let seg = s;
            let entry = enterEnd;
            while (seg >= 0 && !done[seg]) {
                done[seg] = 1;
                const p = segs[seg];
                const ordered = entry === 0 ? p : p.slice().reverse();
                for (let i = pts.length ? 1 : 0; i < ordered.length; i++) pts.push(ordered[i]);
                const exitEnd = 1 - entry;
                const other = link[seg * 2 + exitEnd];
                if (other < 0) break;
                seg = ends[other].s;
                entry = ends[other].e;
            }
            return pts;
        }
        for (let s = 0; s < segs.length; s++) {
            if (done[s]) continue;
            if (link[s * 2] < 0) out.push(chainFrom(s, 0));
            else if (link[s * 2 + 1] < 0) out.push(chainFrom(s, 1));
        }
        for (let s = 0; s < segs.length; s++) if (!done[s]) out.push(chainFrom(s, 0));
        return out;
    }

    /** Smooth with Chaikin cuts, leaving sharp corners sharp. */
    function chaikin(p, iters, cornerCos) {
        for (let it = 0; it < iters; it++) {
            if (p.length < 3) return p;
            const out = [p[0]];
            for (let i = 1; i < p.length - 1; i++) {
                const a = p[i - 1];
                const b2 = p[i];
                const c = p[i + 1];
                const ux = b2[0] - a[0];
                const uy = b2[1] - a[1];
                const vx = c[0] - b2[0];
                const vy = c[1] - b2[1];
                const cos = (ux * vx + uy * vy) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1);
                if (cos < cornerCos) {
                    out.push(b2);
                    continue;
                }
                out.push([0.75 * b2[0] + 0.25 * a[0], 0.75 * b2[1] + 0.25 * a[1]]);
                out.push([0.75 * b2[0] + 0.25 * c[0], 0.75 * b2[1] + 0.25 * c[1]]);
            }
            out.push(p[p.length - 1]);
            p = out;
        }
        return p;
    }

    /** Points about every `step` mm along a polyline. */
    function resample(p, step) {
        if (p.length < 2) return p.slice();
        const out = [p[0]];
        let carry = 0;
        for (let i = 1; i < p.length; i++) {
            const a = p[i - 1];
            const c = p[i];
            const L = Math.hypot(c[0] - a[0], c[1] - a[1]);
            let t = step - carry;
            while (t <= L) {
                out.push([a[0] + ((c[0] - a[0]) * t) / L, a[1] + ((c[1] - a[1]) * t) / L]);
                t += step;
            }
            carry = L - (t - step);
        }
        const last = p[p.length - 1];
        const e = out[out.length - 1];
        if (Math.hypot(last[0] - e[0], last[1] - e[1]) > step * 0.3) out.push(last);
        return out;
    }

    /** Split a polyline at its sharp corners. Returns pieces and the indices cut at. */
    function splitCorners(p, cornerCos, minGap) {
        const pieces = [];
        let startI = 0;
        for (let i = 1; i < p.length - 1; i++) {
            const a = p[Math.max(0, i - 2)];
            const b2 = p[i];
            const c = p[Math.min(p.length - 1, i + 2)];
            const ux = b2[0] - a[0];
            const uy = b2[1] - a[1];
            const vx = c[0] - b2[0];
            const vy = c[1] - b2[1];
            const cos = (ux * vx + uy * vy) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1);
            if (cos < cornerCos && i - startI >= minGap && p.length - 1 - i >= minGap) {
                pieces.push(p.slice(startI, i + 1));
                startI = i;
                i += minGap - 1;
            }
        }
        pieces.push(p.slice(startI));
        return pieces;
    }

    /**
     * Redraw one stroke (mm points) by hand. Adds the pieces to `out` on `pen`.
     * o: { wob, tremor, over, cornerSplit, gaps, passes, heavy, drift }
     */
    function handDraw(p, o, r, N, out, pen) {
        // Corners: an artist often lifts the pen and starts the next edge across the
        // last, leaving a small crossing.
        const pieces = r() < o.cornerSplit ? splitCorners(p, 0.35, 3) : [p];
        pieces.forEach(function (q) {
            let s = resample(q, 0.5);
            if (s.length < 2) return;
            const L0 = polyLen(s);
            const ov = o.over * Math.min(1, L0 / 10);
            if (pieces.length > 1 || r() < 0.55) s = overshoot(s, ov * (0.15 + 0.7 * r()), (r() - 0.5) * 0.3, true);
            if (pieces.length > 1 || r() < 0.7) s = overshoot(s, ov * (0.3 + 0.8 * r()), (r() - 0.5) * 0.4, false);
            const passes = o.passes + (o.heavy ? 1 : 0);
            for (let k = 0; k < passes; k++) {
                const extra = k > 0;
                const heavyPass = o.heavy && k === passes - 1 && k > 0;
                const drift = extra ? (heavyPass ? o.heavyGap : o.drift) : 0;
                const from = out.length;
                wobblePass(s, o, r, N, out, pen, k, drift, extra);
                if (k === 0 && o.thick > 0) {
                    const end = out.length;
                    for (let j = from; j < end; j++) thicken(out[j], o.thick, o.thickGap, r, N, out, pen);
                }
            }
        });
    }

    /**
     * Line weight for a plotter: extra passes hugging a drawn line, a fraction of a
     * millimetre to either side, so the pen lays down one bold line. The passes close
     * in at both ends, the way a marker or a pressed nib swells and tapers.
     */
    function thicken(line, n, gap, r, N, out, pen) {
        const m = line.length;
        if (m < 3) return;
        const cum = new Float32Array(m);
        for (let i = 1; i < m; i++) cum[i] = cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
        const L = cum[m - 1];
        if (L < 1.5) return;
        const taper = Math.min(0.3 * L, 5);
        for (let j = 1; j <= n; j++) {
            const side = j % 2 ? 1 : -1;
            const d = gap * Math.ceil(j / 2) * (0.85 + 0.3 * r());
            const z = r() * 500;
            // Each pass starts and ends a little inside the line, at its own spot.
            const t0 = L * 0.06 * r();
            const t1 = L * (1 - 0.06 * r());
            const q = [];
            for (let i = 0; i < m; i++) {
                const t = cum[i];
                if (t < t0 || t > t1) continue;
                const a = line[Math.max(0, i - 1)];
                const c = line[Math.min(m - 1, i + 1)];
                const l = Math.hypot(c[0] - a[0], c[1] - a[1]) || 1;
                const e = Math.min(1, (t - t0) / taper, (t1 - t) / taper);
                const prof = e <= 0 ? 0 : e * e * (3 - 2 * e);
                const off = side * d * prof * (0.8 + 0.4 * N(t * 0.08, z, 5.3 + j));
                q.push([line[i][0] - ((c[1] - a[1]) / l) * off, line[i][1] + ((c[0] - a[0]) / l) * off]);
            }
            if (q.length < 2) continue;
            // Alternate directions, as the pen comes back along the line.
            if (j % 2) q.reverse();
            q.pen = pen;
            out.push(q);
        }
    }

    function wobblePass(s, o, r, N, out, pen, k, drift, extra) {
        const n = s.length;
        const cum = new Float32Array(n);
        for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]);
        const L = cum[n - 1];
        const z = r() * 500;
        const side = r() < 0.5 ? -1 : 1;
        const t0 = extra ? r() * 0.18 * L : 0;
        const t1 = extra ? L * (0.8 + 0.2 * r()) : L;
        const freq = 1 / (9 + 14 * r());
        const gapAt = L > 18 && r() < o.gaps ? t0 + (t1 - t0) * (0.25 + 0.5 * r()) : -1;
        const gapLen = 0.5 + 1.2 * r();
        let cur = [];
        const flush = () => {
            if (cur.length > 1) {
                cur.pen = pen;
                out.push(cur);
            }
            cur = [];
        };
        for (let i = 0; i < n; i++) {
            if (cum[i] < t0 || cum[i] > t1) continue;
            if (gapAt >= 0 && cum[i] > gapAt && cum[i] < gapAt + gapLen) {
                flush();
                continue;
            }
            const a = s[Math.max(0, i - 1)];
            const c = s[Math.min(n - 1, i + 1)];
            const l = Math.hypot(c[0] - a[0], c[1] - a[1]) || 1;
            const nx = -(c[1] - a[1]) / l;
            const ny = (c[0] - a[0]) / l;
            // Drift grows away from where the pass starts, as a hand loses the line.
            const grow = Math.min(1, 0.35 + (cum[i] - t0) / 12);
            const off =
                side * drift * (0.6 + 0.4 * N(cum[i] * 0.05, z, 7.1)) * grow +
                o.wob * N(cum[i] * freq, z, k * 3.3 + pen) * 1.5 +
                o.tremor * N(cum[i] * 0.9, z + 31, 9.7);
            cur.push([s[i][0] + nx * off, s[i][1] + ny * off]);
        }
        flush();
    }

    /**
     * Strokes from an ink map: ink = { w, h, data: Float32Array 0..1 darkness, soft }.
     * Returns { strokes: [{ px (pixels), pts (mm), len, ink, width }], pxMm, w, h }.
     */
    function inkStrokes(ink, b) {
        const w = ink.w;
        const h = ink.h;
        const I = ink.data;
        const pxMm = b.w / w;
        const M = hysteresis(I, w, h, ink.soft ? 0.28 : 0.3, ink.soft ? 0.5 : 0.55);
        fillHoles(M, w, h, 14);
        const DT = distanceIn(M, w, h);
        // Solid patches (a dark window, a black jacket) would thin to a scribble down
        // their middle; an artist outlines them. Hollow out pixels far inside a patch, so
        // thinning leaves a loop around it.
        const inside = [];
        for (let k = 0; k < M.length; k += 3) if (M[k]) inside.push(DT[k]);
        const half = inside.length ? percentile(Float32Array.from(inside), 0.5) : 1.5;
        const solid = Math.max(2.5, 2.2 * half);
        for (let k = 0; k < M.length; k++) if (DT[k] > solid) M[k] = 0;
        thin(M, w, h);
        let segs = traceSkeleton(M, w, h);
        // Prune spurs: short twigs hanging off a junction.
        const spur = 5;
        segs = segs.filter(function (p) {
            const free = p.startNode === 1 || p.endNode === 1;
            const junc = p.startNode === 2 || p.endNode === 2;
            return !(free && junc && p.length <= spur);
        });
        const chains = joinSegments(segs, 7);
        let skelCount = 0;
        for (const c of chains) skelCount += c.length;
        const strokes = [];
        for (const c of chains) {
            if (c.length < 3) continue;
            let sInk = 0;
            let sW = 0;
            for (const q of c) {
                const k = q[0] + q[1] * w;
                sInk += I[k];
                sW += 2 * Math.min(DT[k], solid);
            }
            const n = c.length;
            // Pixel centres to mm.
            const pts = c.map((q) => [b.x + (q[0] + 0.5) * pxMm, b.y + (q[1] + 0.5) * pxMm]);
            strokes.push({
                px: c,
                pts: pts,
                len: polyLen(pts),
                ink: sInk / n,
                width: (sW / n) * pxMm
            });
        }
        return { strokes: strokes, pxMm: pxMm, skel: skelCount, w: w, h: h };
    }

    /** Direction bin (0..7 over half a turn) at each point of a pixel polyline. */
    function orientations(p) {
        const n = p.length;
        const o = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const a = p[Math.max(0, i - 3)];
            const c = p[Math.min(n - 1, i + 3)];
            let t = Math.atan2(c[1] - a[1], c[0] - a[0]);
            if (t < 0) t += Math.PI;
            o[i] = ((t / Math.PI) * 8) % 8;
        }
        return o;
    }

    /**
     * Density of drawn lines by direction, on a half-resolution grid. read() gives the
     * average number of already drawn lines running alongside a stroke (within about
     * 2 sigma), stamp() adds a stroke.
     */
    function coverMaps(w, h, sigma) {
        const f = 2;
        const gw = Math.ceil(w / f);
        const gh = Math.ceil(h / f);
        const sg = sigma / f;
        const R = Math.ceil(2.2 * sg);
        const K = [];
        for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) K.push([x, y, Math.exp(-(x * x + y * y) / (2 * sg * sg))]);
        // A straight line stamped point by point peaks at sqrt(2 pi) sg per grid step.
        const unit = Math.sqrt(2 * Math.PI) * sg;
        const maps = [];
        for (let i = 0; i < 8; i++) maps.push(new Float32Array(gw * gh));
        return {
            read: function (p, ori) {
                let sum = 0;
                let n = 0;
                for (let i = 0; i < p.length; i += 2) {
                    const x = Math.min(gw - 1, (p[i][0] / f) | 0);
                    const y = Math.min(gh - 1, (p[i][1] / f) | 0);
                    const bin = Math.round(ori[i]) % 8;
                    sum += maps[bin][x + y * gw];
                    n++;
                }
                return n ? sum / n / unit : 0;
            },
            stamp: function (p, ori) {
                // Pixel steps are 1 px = 1/f grid steps.
                for (let i = 0; i < p.length; i++) {
                    const cx = p[i][0] / f;
                    const cy = p[i][1] / f;
                    const o = ori[i];
                    const b0 = Math.floor(o) % 8;
                    const b1 = (b0 + 1) % 8;
                    const t = o - Math.floor(o);
                    // Spread into the neighbouring bins too, so near-parallel lines count.
                    const wts = [
                        [(b0 + 7) % 8, 0.5 * (1 - t)],
                        [b0, 1],
                        [b1, 1],
                        [(b1 + 1) % 8, 0.5 * t]
                    ];
                    const ix = Math.round(cx);
                    const iy = Math.round(cy);
                    for (const k of K) {
                        const X = ix + k[0];
                        const Y = iy + k[1];
                        if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
                        const q = X + Y * gw;
                        const v = (k[2] / f) * 1;
                        for (const wb of wts) maps[wb[0]][q] += v * (wb[0] === b0 ? 1 - t : wb[0] === b1 ? t : wb[1]);
                    }
                }
            }
        };
    }

    /** Moving-average smoothing of a traced pixel line (removes the stair steps). */
    function unstair(p, iters) {
        const n = p.length;
        if (n < 5) return p;
        const closed = Math.hypot(p[0][0] - p[n - 1][0], p[0][1] - p[n - 1][1]) < 1e-6;
        let a = p;
        for (let it = 0; it < iters; it++) {
            const out = new Array(n);
            for (let i = 0; i < n; i++) {
                if (!closed && (i < 2 || i > n - 3)) {
                    out[i] = a[i];
                    continue;
                }
                let sx = 0;
                let sy = 0;
                for (let j = -2; j <= 2; j++) {
                    const q = a[closed ? (i + j + n - 1) % (n - 1) : i + j];
                    sx += q[0];
                    sy += q[1];
                }
                out[i] = [sx / 5, sy / 5];
            }
            if (closed) out[n - 1] = out[0];
            a = out;
        }
        return a;
    }

    /** A stroke that is nearly straight is drawn straight, as a hand would rule it. */
    function straighten(p, frac) {
        const n = p.length;
        if (n < 3) return p;
        const a = p[0];
        const c = p[n - 1];
        const L = Math.hypot(c[0] - a[0], c[1] - a[1]);
        if (L < 6) return p;
        let dev = 0;
        for (const q of p) {
            const d = Math.abs((c[0] - a[0]) * (a[1] - q[1]) - (a[0] - q[0]) * (c[1] - a[1])) / L;
            if (d > dev) dev = d;
        }
        if (dev > L * frac) return p;
        return [a, c];
    }

    let lastStats = null;

    /**
     * Marks the strokes on the outer silhouette (s.outer): the drawing's lines are
     * smudged into a solid shape on a coarse grid, the empty space reachable from the
     * page edge is the outside, and a stroke that mostly runs along it is an outline.
     * A photo filled edge to edge has little outside, so few strokes are marked.
     */
    function markOutline(kept, w, h, minLen) {
        const g = 4;
        const gw = Math.ceil(w / g) + 2;
        const gh = Math.ceil(h / g) + 2;
        const R = Math.max(2, Math.round((0.018 * Math.hypot(w, h)) / g));
        let occ = new Uint8Array(gw * gh);
        for (const s of kept) for (const q of s.px) occ[((q[0] / g) | 0) + 1 + (((q[1] / g) | 0) + 1) * gw] = 1;
        // Smudge: grow the lines by R cells so they close into shapes.
        const grow = (src, rad) => {
            const tmp = new Uint8Array(gw * gh);
            const dst = new Uint8Array(gw * gh);
            for (let y = 0; y < gh; y++) {
                let last = -1e9;
                for (let x = 0; x < gw; x++) if (src[x + y * gw]) last = x; else if (x - last <= rad) tmp[x + y * gw] = 1;
                last = 1e9;
                for (let x = gw - 1; x >= 0; x--) if (src[x + y * gw]) last = x; else if (last - x <= rad) tmp[x + y * gw] = 1;
                for (let x = 0; x < gw; x++) if (src[x + y * gw]) tmp[x + y * gw] = 1;
            }
            for (let x = 0; x < gw; x++) {
                let last = -1e9;
                for (let y = 0; y < gh; y++) if (tmp[x + y * gw]) last = y; else if (y - last <= rad) dst[x + y * gw] = 1;
                last = 1e9;
                for (let y = gh - 1; y >= 0; y--) if (tmp[x + y * gw]) last = y; else if (last - y <= rad) dst[x + y * gw] = 1;
                for (let y = 0; y < gh; y++) if (tmp[x + y * gw]) dst[x + y * gw] = 1;
            }
            return dst;
        };
        occ = grow(occ, R);
        // Outside: empty cells reachable from the border (the grid has a 1-cell rim).
        const out = new Uint8Array(gw * gh);
        const stack = [];
        for (let x = 0; x < gw; x++) stack.push(x, x + (gh - 1) * gw);
        for (let y = 0; y < gh; y++) stack.push(y * gw, gw - 1 + y * gw);
        while (stack.length) {
            const i = stack.pop();
            if (out[i] || occ[i]) continue;
            out[i] = 1;
            const x = i % gw;
            if (x > 0) stack.push(i - 1);
            if (x < gw - 1) stack.push(i + 1);
            if (i >= gw) stack.push(i - gw);
            if (i < gw * (gh - 1)) stack.push(i + gw);
        }
        // Count only real outside, not the rim, so a full-frame photo marks little.
        let outside = 0;
        for (let y = 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) outside += out[x + y * gw];
        if (outside < 0.04 * (gw - 2) * (gh - 2)) return;
        const near = grow(out, R + 2);
        for (const s of kept) {
            if (s.len < minLen * 2) continue;
            let c = 0;
            for (const q of s.px) c += near[((q[0] / g) | 0) + 1 + (((q[1] / g) | 0) + 1) * gw];
            s.outer = c / s.px.length > 0.6;
        }
    }
    /**
     * Face ovals in mm from the detector's boxes (ink.faces, 0..1 of the photo). Each
     * may carry a closer line-art map of the face (ink, over crop) from lineart.js.
     */
    function faceOvals(faces, b) {
        return (faces || []).map(function (f) {
            const o = {
                cx: b.x + (f.x + f.w / 2) * b.w,
                cy: b.y + (f.y + f.h * 0.5) * b.h,
                rx: 0.6 * f.w * b.w,
                ry: 0.55 * f.h * b.h,
                ink: f.ink && f.ink.data ? f.ink : null
            };
            if (o.ink) o.box = { x: b.x + f.crop.x * b.w, y: b.y + f.crop.y * b.h, w: f.crop.w * b.w, h: f.crop.h * b.h };
            return o;
        });
    }
    const inOval = (o, q) => ((q[0] - o.cx) / o.rx) ** 2 + ((q[1] - o.cy) / o.ry) ** 2 <= 1;

    /** Pieces of strokes where keep(point) holds (runs of 3+ points). */
    function cutStrokes(strokes, keep) {
        const out = [];
        for (const s of strokes) {
            let i0 = -1;
            for (let i = 0; i <= s.pts.length; i++) {
                const k = i < s.pts.length && keep(s.pts[i]);
                if (k && i0 < 0) i0 = i;
                if (!k && i0 >= 0) {
                    if (i - i0 >= 3) {
                        const pts = s.pts.slice(i0, i);
                        out.push(i0 === 0 && i === s.pts.length ? s : Object.assign({}, s, { pts: pts, px: s.px.slice(i0, i), len: polyLen(pts) }));
                    }
                    i0 = -1;
                }
            }
        }
        return out;
    }

    /**
     * Inside a face, eyes, nostrils and the mouth are short marks that the page-wide
     * judgment drops. Here short dark marks and small loops (irises) stay, and
     * Simplicity and Declutter apply only lightly.
     */
    function judgeFace(strokes, res, o, simple, allow) {
        const fw = 2 * o.rx;
        strokes = strokes.filter(function (s) {
            const e0 = s.px[0];
            const e1 = s.px[s.px.length - 1];
            const loop = Math.abs(e0[0] - e1[0]) + Math.abs(e0[1] - e1[1]) <= 2;
            if (loop) return s.len >= Math.max(1, 0.05 * fw);
            if (s.len >= fw * (0.04 + 0.06 * simple)) return true;
            s.short = true;
            return s.len >= Math.max(0.6, 0.015 * fw) && s.ink > 0.55;
        });
        // Short marks in a crowd are stubble, freckles or hair texture, not features.
        const cell = 0.1 * fw;
        const cells = new Map();
        const at = (s) => Math.floor(s.pts[s.pts.length >> 1][0] / cell) + ',' + Math.floor(s.pts[s.pts.length >> 1][1] / cell);
        for (const s of strokes) if (s.short) cells.set(at(s), (cells.get(at(s)) || 0) + 1);
        strokes = strokes.filter(function (s) {
            if (!s.short) return true;
            const [cx, cy] = at(s).split(',').map(Number);
            let n = 0;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) n += cells.get(cx + dx + ',' + (cy + dy)) || 0;
            return n <= 3;
        });
        strokes.forEach((s) => (s.score = Math.pow(s.len, 0.6) * (0.3 + s.ink)));
        strokes.sort((a, c) => c.score - a.score);
        let total = 0;
        for (const s of strokes) total += s.len;
        // Eyes, brows, nose and mouth come to a few face widths of line; more is texture.
        const budget = Math.min(total, 12 * fw) * (1 - 0.4 * simple);
        const cover = coverMaps(res.w, res.h, Math.max(2, 0.005 * Math.hypot(res.w, res.h)));
        const kept = [];
        let acc = 0;
        for (const s of strokes) {
            if (acc >= budget) break;
            const ori = orientations(s.px);
            if (kept.length && cover.read(s.px, ori) > allow + 0.5) continue;
            cover.stamp(s.px, ori);
            s.face = fw;
            kept.push(s);
            acc += s.len;
        }
        // A small closed loop in a face is an iris or a nostril: traced around a dark
        // blob it comes out lumpy, so draw it as the ellipse it stands for.
        for (const s of kept) {
            const e0 = s.pts[0];
            const e1 = s.pts[s.pts.length - 1];
            if (s.len > 0.3 * fw || Math.hypot(e0[0] - e1[0], e0[1] - e1[1]) > 0.1 * s.len) continue;
            let mx = 0;
            let my = 0;
            for (const q of s.pts) (mx += q[0]), (my += q[1]);
            mx /= s.pts.length;
            my /= s.pts.length;
            let xx = 0;
            let yy = 0;
            let xy = 0;
            for (const q of s.pts) (xx += (q[0] - mx) ** 2), (yy += (q[1] - my) ** 2), (xy += (q[0] - mx) * (q[1] - my));
            xx /= s.pts.length;
            yy /= s.pts.length;
            xy /= s.pts.length;
            const t = 0.5 * Math.atan2(2 * xy, xx - yy);
            const d = Math.sqrt(((xx - yy) / 2) ** 2 + xy * xy);
            // Points spread evenly round an ellipse have variance a^2 / 2 along each axis.
            const a = Math.sqrt(2 * ((xx + yy) / 2 + d));
            const c = Math.sqrt(2 * Math.max(0, (xx + yy) / 2 - d));
            const pts = [];
            for (let i = 0; i <= 24; i++) {
                const u = (i / 24) * TAU;
                const x = a * Math.cos(u);
                const y = c * Math.sin(u);
                pts.push([mx + x * Math.cos(t) - y * Math.sin(t), my + x * Math.sin(t) + y * Math.cos(t)]);
            }
            s.pts = pts;
            s.round = true;
        }
        const cut = kept.length ? kept[Math.floor(kept.length * 0.6)].score : 0;
        kept.forEach((s) => (s.facePen = s.score >= cut ? 0 : 1));
        return kept;
    }

    function drawInk(P, b, r, N, D) {
        const ink = P._ink;
        const loose = clamp(P.loose, 0, 1);
        const simple = clamp(P.simple, 0, 1);
        const focus = clamp(P.focus, 0, 1);
        const weight = clamp(P.weight, 0, 1);
        const diag = Math.hypot(b.w, b.h);
        const lines = [];
        const res = inkStrokes(ink, b);
        let strokes = res.strokes;
        // Faces are judged on their own (judgeFace), from a closer map where there is one.
        const faces = faceOvals(ink.faces, b);
        const allStrokes = strokes;
        if (faces.length) strokes = cutStrokes(strokes, (q) => !faces.some((o) => inOval(o, q)));
        if (!strokes.length && !faces.length) {
            lines.note = 'No lines found. Try less Simplicity or a photo with more contrast.';
            return lines;
        }

        // 1. Judgment: which strokes carry the drawing.
        //    Base score: long, dark, heavy lines first. Then strokes are taken in that
        //    order, and a stroke that runs alongside lines already taken (hair, grass,
        //    wood grain, a doubled edge) is skipped once enough of its neighbours are
        //    drawn: the drawing suggests texture with a few lines and keeps the features.
        const widths = strokes.map((s) => s.width).sort((a, c) => a - c);
        const medW = widths[Math.floor(widths.length / 2)] || 1;
        const minLen = diag * (0.003 + 0.02 * simple);
        const busyLen = (s) => s.len >= minLen * (1 + 1.5 * busy);
        // Busy photos (a facade, a crowd, foliage) hold far more lines than a drawing
        // of them would. Past a set amount of line per page, the drawing keeps fewer
        // lines and favours the long, structural ones, as a person would.
        let raw = 0;
        for (const s of strokes) raw += s.len;
        const cap = diag * 24 * (1 - 0.6 * simple);
        const busy = clamp(raw / cap - 1, 0, 1);
        strokes.forEach(function (s) {
            const wRel = clamp(s.width / medW, 0.3, 2.5);
            s.score = Math.pow(s.len, 0.75 + 0.1 * busy) * (0.3 + s.ink) * (0.55 + 0.45 * wRel);
        });
        strokes = strokes.filter(function (s) {
            // Tiny closed loops are specks and dots, not lines.
            const e0 = s.px[0];
            const e1 = s.px[s.px.length - 1];
            const loop = Math.abs(e0[0] - e1[0]) + Math.abs(e0[1] - e1[1]) <= 2;
            if (loop && s.len < diag * (0.01 + 0.02 * simple + 0.02 * busy)) return false;
            if (busyLen(s)) return true;
            // Short marks survive only if they are dark (eyes, nostrils, corners of a mouth).
            return s.len >= Math.max(0.6, minLen * 0.3) && s.ink > 0.7 && simple < 0.9;
        });
        strokes.sort((a, c) => c.score - a.score);
        let total = 0;
        for (const s of strokes) total += s.len;
        const budget = Math.min(total * (1 - 0.7 * simple), cap);
        lastStats = { busy: busy, total: total / diag, n: strokes.length, short: strokes.filter((s) => s.len < diag * 0.04).length / strokes.length };
        // How many parallel neighbours a stroke may have before it is left out.
        const allow = (0.35 + 3.2 * (1 - focus) * (1 - 0.5 * simple)) / (1 + busy);
        const cover = coverMaps(res.w, res.h, Math.max(2.5, 0.007 * Math.hypot(res.w, res.h)));
        let acc = 0;
        const kept = [];
        for (const s of strokes) {
            if (acc >= budget) break;
            const ori = orientations(s.px);
            if (kept.length && cover.read(s.px, ori) > allow) continue;
            cover.stamp(s.px, ori);
            kept.push(s);
            acc += s.len;
        }
        const faceKept = [];
        faces.forEach(function (o, i) {
            const fr = o.ink ? inkStrokes(o.ink, o.box) : res;
            const own = (q) => inOval(o, q) && !faces.some((e, j) => j < i && inOval(e, q));
            // Faces keep what the model drew: Simplicity and Declutter thin a face into someone else.
            for (const s of judgeFace(cutStrokes(o.ink ? fr.strokes : allStrokes, own), fr, o, 0, Math.max(allow, 3.5))) faceKept.push(s);
        });
        if (!kept.length && !faceKept.length) {
            lines.note = 'Simplicity left no lines. Try a lower value.';
            return lines;
        }

        // 2. Weight: the outer silhouette is drawn heaviest, then the main lines (the
        //    strongest by score); fine inner detail stays light.
        markOutline(kept, res.w, res.h, minLen);
        lastStats.outer = kept.filter((s) => s.outer).length;
        lastStats.kept = kept.length;
        const cutScore = kept.length ? kept[Math.floor(kept.length * 0.45)].score : 0;
        for (const s of faceKept) kept.push(s);
        const gap = 0.16 * (0.8 + 0.4 * weight);
        const thickOut = weight < 0.1 ? 0 : weight < 0.7 ? 2 : 3;
        const thickMain = weight < 0.3 ? 0 : 1;
        const thickFine = weight < 0.85 ? 0 : 1;

        // 3. Hand.
        const scale = clamp(diag / 300, 0.5, 2.5);
        const hand = {
            simplify: (0.12 + 0.75 * loose) * Math.sqrt(scale),
            wob: (0.06 + 0.55 * loose) * Math.sqrt(scale),
            tremor: 0.02 + 0.05 * loose,
            over: (0.4 + 2.6 * loose) * Math.sqrt(scale),
            cornerSplit: 0.15 + 0.6 * loose,
            gaps: 0.05 + 0.3 * loose,
            passes: Math.max(1, P.passes | 0),
            drift: (0.25 + 0.9 * loose) * Math.sqrt(scale),
            heavyGap: 0.22 + 0.25 * loose
        };
        for (const s of kept) {
            // Small features are drawn with more care than long sweeping lines.
            // Facial features get a steadier hand: a wobbly eye reads as a different face.
            const care = clamp(s.len / 30, 0.25, 1) * (s.face ? 0.15 : 1);
            let p = s.round ? s.pts : unstair(s.pts, 2);
            p = Patterns.rdp(p, hand.simplify * clamp(s.len / 15, 0.3, 1) * (s.face ? 0.4 : 1));
            if (!s.face) p = straighten(p, 0.012 + 0.02 * loose);
            p = chaikin(p, 2, 0.45);
            if (p.length < 2) continue;
            const pen = s.face ? s.facePen : s.outer || s.score >= cutScore ? 0 : 1;
            // Doubled lines would clog small features; inside a face only long lines get them.
            const thick = s.outer ? thickOut : s.face && s.len < 0.5 * s.face ? 0 : pen === 0 ? thickMain : thickFine;
            handDraw(
                p,
                Object.assign({}, hand, {
                    heavy: false,
                    thick: thick,
                    thickGap: gap,
                    wob: hand.wob * care,
                    over: hand.over * care,
                    drift: hand.drift * care,
                    cornerSplit: hand.cornerSplit * care
                }),
                r,
                N,
                lines,
                pen
            );
        }

        // 4. Optional shading from the photo's darks (same patches as the Flow style).
        if (P.hatch > 0 && D) {
            const shade = drawFlow(Object.assign({}, P, { detail: 0, len: 6 }), b, r, N, D, true);
            for (const l of shade) lines.push(l);
        }
        return lines;
    }

    function draw(P, b, r, N, D) {
        if (P.style !== 'flow' && P._ink && P._ink.data) return drawInk(P, b, r, N, D);
        const lines = drawFlow(P, b, r, N, D);
        if (P.style !== 'flow' && P._inkError) lines.note = P._inkError;
        return lines;
    }

    const GENERATOR = {
        name: 'Sketch',
        img: true,
        seeded: true,
        layers: ['Main lines', 'Fine lines', 'Shading'],
        f: draw,
        // Runs before drawing: the app loads the line-art model and puts its ink map in
        // P._ink (see lineart.js). Flow needs nothing.
        needsInk: (P) => P.style !== 'flow',
        // Which settings apply to the chosen style.
        shows: function (P, key) {
            const flow = P.style === 'flow';
            if (key === 'len' || key === 'detail') return flow;
            if (key === 'res' || key === 'simple' || key === 'weight' || key === 'focus') return !flow;
            return true;
        },
        p: [
            [
                'style',
                'Style',
                'select',
                [
                    ['sketch', 'Loose sketch (AI)'],
                    ['contour', 'Clean contour (AI)'],
                    ['flow', 'Flow (no download)']
                ],
                null,
                'sketch'
            ],
            ['res', 'Detail', 384, 1024, 64, 768],
            ['simple', 'Simplicity', 0, 1, 0.01, 0.2],
            ['loose', 'Looseness', 0, 1, 0.01, 0.4],
            ['weight', 'Line weight', 0, 1, 0.01, 0.5],
            ['passes', 'Passes', 1, 4, 1, 1],
            ['focus', 'Declutter', 0, 1, 0.01, 0.5],
            ['hatch', 'Hatching', 0, 1, 0.01, 0],
            ['len', 'Stroke length (mm)', 6, 80, 1, 28],
            ['detail', 'Flow detail', 0, 1, 0.01, 0.5]
        ]
    };

    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.sketch = GENERATOR;

    return { draw: draw, GENERATOR: GENERATOR, TAU: TAU, stats: () => lastStats };
})();
