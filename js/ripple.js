/**
 * Ripple — a Photo style where lines spread out like topographic rings from points
 * placed on the photo, packed closer together in the darks.
 *
 * How it works: each point sends out a wave whose speed follows the photo's tone
 * (slow in the darks, fast in the lights). The wave's arrival time is solved over a
 * grid with the fast marching method, and the rings are the lines where that time
 * reaches a whole number, traced with marching squares and joined into long strokes.
 * Where waves from two points meet they fold into a crease, like ridges on a map.
 *
 * The centers live here, as fractions of the photo (0..1), so they stay on the
 * subject when the sheet size or DPI changes. The app calls Ripple.attach() once to
 * hand over the photo's on-canvas box and a way to redraw; after that the centers
 * tool (tap to add, drag to move, tap a center to remove) works with mouse and touch.
 *
 * Registered as the photo generator `ripple` in Patterns (load after patterns.js).
 */
const Ripple = (function () {
    'use strict';

    const MAX_CENTERS = 12;
    const DEFAULT_CENTERS = [[0.5, 0.4]];
    const STORE_KEY = 'ld-ripple-centers';
    let centers = loadCenters();
    let lastStats = null;

    function loadCenters() {
        try {
            const s = JSON.parse(localStorage.getItem(STORE_KEY));
            if (Array.isArray(s) && s.length && s.length <= MAX_CENTERS) {
                const ok = s.every(function (c) {
                    return Array.isArray(c) && isFinite(c[0]) && isFinite(c[1]);
                });
                if (ok) return s.map((c) => [clamp01(c[0]), clamp01(c[1])]);
            }
        } catch (e) {
            /* ignore a damaged saved state */
        }
        return DEFAULT_CENTERS.map((c) => c.slice());
    }

    function saveCenters() {
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify(centers));
        } catch (e) {
            /* ignore */
        }
    }

    function clamp01(v) {
        return Math.max(0, Math.min(1, v));
    }

    // ── Growable binary min-heap of (time, cell) pairs ──
    function makeHeap(cap) {
        let key = new Float64Array(cap);
        let val = new Int32Array(cap);
        let n = 0;
        return {
            get size() {
                return n;
            },
            push(k, v) {
                if (n === key.length) {
                    const k2 = new Float64Array(n * 2);
                    k2.set(key);
                    key = k2;
                    const v2 = new Int32Array(n * 2);
                    v2.set(val);
                    val = v2;
                }
                let i = n++;
                while (i > 0) {
                    const p = (i - 1) >> 1;
                    if (key[p] <= k) break;
                    key[i] = key[p];
                    val[i] = val[p];
                    i = p;
                }
                key[i] = k;
                val[i] = v;
            },
            // Returns the cell with the smallest time; its time is in .top.
            pop() {
                const out = val[0];
                this.top = key[0];
                const k = key[--n];
                const v = val[n];
                let i = 0;
                for (;;) {
                    let c = 2 * i + 1;
                    if (c >= n) break;
                    if (c + 1 < n && key[c + 1] < key[c]) c++;
                    if (key[c] >= k) break;
                    key[i] = key[c];
                    val[i] = val[c];
                    i = c;
                }
                key[i] = k;
                val[i] = v;
                return out;
            },
            top: 0
        };
    }

    // Separable box blur of a W x H field, radius rad cells, run twice (close to Gaussian).
    function blur(F, W, H, rad) {
        if (rad < 1) return F;
        const tmp = new Float32Array(W * H);
        for (let pass = 0; pass < 2; pass++) {
            for (let y = 0; y < H; y++) {
                const o = y * W;
                let acc = 0;
                for (let x = -rad; x <= rad; x++) acc += F[o + Math.min(W - 1, Math.max(0, x))];
                for (let x = 0; x < W; x++) {
                    tmp[o + x] = acc / (2 * rad + 1);
                    acc += F[o + Math.min(W - 1, x + rad + 1)] - F[o + Math.max(0, x - rad)];
                }
            }
            for (let x = 0; x < W; x++) {
                let acc = 0;
                for (let y = -rad; y <= rad; y++)
                    acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
                for (let y = 0; y < H; y++) {
                    F[y * W + x] = acc / (2 * rad + 1);
                    acc +=
                        tmp[Math.min(H - 1, y + rad + 1) * W + x] -
                        tmp[Math.max(0, y - rad) * W + x];
                }
            }
        }
        return F;
    }

    /**
     * Fast marching: solve |grad T| = S (S in rings per cell) from the seed cells.
     * Returns T, the arrival time in rings, for every cell.
     */
    function march(S, W, H, seeds) {
        const N = W * H;
        const T = new Float64Array(N).fill(Infinity);
        const state = new Uint8Array(N); // 0 far, 1 trial, 2 done
        const heap = makeHeap(Math.max(1024, (W + H) * 8));
        seeds.forEach(function (s) {
            const r = 2;
            const ci = Math.round(s[0]);
            const cj = Math.round(s[1]);
            for (let j = cj - r; j <= cj + r; j++) {
                for (let i = ci - r; i <= ci + r; i++) {
                    if (i < 0 || j < 0 || i >= W || j >= H) continue;
                    const d = Math.hypot(i - s[0], j - s[1]);
                    if (d > r + 0.01) continue;
                    const id = i + j * W;
                    const t = d * S[id];
                    if (t < T[id]) {
                        T[id] = t;
                        state[id] = 1;
                        heap.push(t, id);
                    }
                }
            }
        });
        // Upwind update of one cell from its done neighbours.
        function update(n) {
            if (state[n] === 2) return;
            const i = n % W;
            const l = i > 0 ? T[n - 1] : Infinity;
            const rr = i < W - 1 ? T[n + 1] : Infinity;
            const u = n >= W ? T[n - W] : Infinity;
            const d = n < N - W ? T[n + W] : Infinity;
            const a = l < rr ? l : rr;
            const b = u < d ? u : d;
            const f = S[n];
            let t;
            if (a === Infinity) t = b + f;
            else if (b === Infinity) t = a + f;
            else {
                const df = a - b;
                if (df >= f || -df >= f) t = (a < b ? a : b) + f;
                else t = (a + b + Math.sqrt(2 * f * f - df * df)) * 0.5;
            }
            if (t < T[n]) {
                T[n] = t;
                state[n] = 1;
                heap.push(t, n);
            }
        }
        while (heap.size) {
            const id = heap.pop();
            if (state[id] === 2 || heap.top > T[id]) continue;
            state[id] = 2;
            const i = id % W;
            if (i > 0) update(id - 1);
            if (i < W - 1) update(id + 1);
            if (id >= W) update(id - W);
            if (id < N - W) update(id + W);
        }
        return T;
    }

    /**
     * Trace the lines where T crosses each whole number (marching squares), and join
     * the pieces into polylines. Points come back in grid units. The grid is fine
     * enough that T changes by less than one ring along any cell edge, so each edge
     * holds at most one crossing and plain arrays can index them.
     */
    function trace(T, W, H) {
        const HE = H * (W - 1); // horizontal edges come first, then vertical ones
        const NE = HE + W * (H - 1);
        const ex = new Float32Array(NE);
        const ey = new Float32Array(NE);
        const link0 = new Int32Array(NE).fill(-1);
        const link1 = new Int32Array(NE).fill(-1);
        const segA = [];
        const segB = [];
        // The crossing on the edge from corner (i0, j0) to (i1, j1), if any.
        function cross(e, i0, j0, i1, j1) {
            const a = T[i0 + j0 * W];
            const b = T[i1 + j1 * W];
            const L = Math.floor(Math.max(a, b));
            if (L < 1 || Math.min(a, b) >= L) return -1;
            const t = (L - a) / (b - a);
            ex[e] = i0 + (i1 - i0) * t;
            ey[e] = j0 + (j1 - j0) * t;
            return e;
        }
        function add(k0, k1) {
            const s = segA.length;
            segA.push(k0);
            segB.push(k1);
            if (link0[k0] < 0) link0[k0] = s;
            else link1[k0] = s;
            if (link0[k1] < 0) link0[k1] = s;
            else link1[k1] = s;
        }
        // Crossings of every edge, computed once.
        const hx = new Int32Array(NE).fill(-1);
        for (let j = 0; j < H; j++)
            for (let i = 0; i < W - 1; i++)
                hx[j * (W - 1) + i] = cross(j * (W - 1) + i, i, j, i + 1, j);
        for (let j = 0; j < H - 1; j++)
            for (let i = 0; i < W; i++) hx[HE + j * W + i] = cross(HE + j * W + i, i, j, i, j + 1);
        for (let j = 0; j < H - 1; j++) {
            for (let i = 0; i < W - 1; i++) {
                const top = hx[j * (W - 1) + i];
                const right = hx[HE + j * W + i + 1];
                const bottom = hx[(j + 1) * (W - 1) + i];
                const left = hx[HE + j * W + i];
                const cnt = (top >= 0) + (right >= 0) + (bottom >= 0) + (left >= 0);
                if (cnt === 0) continue;
                if (cnt === 2) {
                    // Both crossings must be of the same ring to join.
                    let k0 = -1;
                    let k1 = -1;
                    for (const k of [top, right, bottom, left]) {
                        if (k < 0) continue;
                        if (k0 < 0) k0 = k;
                        else k1 = k;
                    }
                    add(k0, k1);
                } else if (cnt === 4) {
                    // Saddle: decide by the middle value which corners join up.
                    const a = T[i + j * W];
                    const b = T[i + 1 + j * W];
                    const cc = T[i + 1 + (j + 1) * W];
                    const d = T[i + (j + 1) * W];
                    const L = Math.floor(Math.max(a, b));
                    const mid = (a + b + cc + d) / 4 >= L;
                    if (mid === a >= L) {
                        add(top, right);
                        add(bottom, left);
                    } else {
                        add(left, top);
                        add(right, bottom);
                    }
                } else if (cnt === 3) {
                    // Two rings meet in one cell (a crease): join the nearest pair.
                    const c = [top, right, bottom, left].filter((k) => k >= 0);
                    let best = 0;
                    let bd = Infinity;
                    for (let p = 0; p < 3; p++) {
                        const q = (p + 1) % 3;
                        const d = (ex[c[p]] - ex[c[q]]) ** 2 + (ey[c[p]] - ey[c[q]]) ** 2;
                        if (d < bd) {
                            bd = d;
                            best = p;
                        }
                    }
                    add(c[best], c[(best + 1) % 3]);
                }
            }
        }
        // Each crossing is shared by at most two pieces: link them into strokes.
        const n = segA.length;
        const used = new Uint8Array(n);
        const lines = [];
        function other(k, s) {
            return link0[k] === s ? link1[k] : link0[k];
        }
        for (let s0 = 0; s0 < n; s0++) {
            if (used[s0]) continue;
            used[s0] = 1;
            const fwd = [segB[s0]];
            const back = [segA[s0]];
            for (let dir = 0; dir < 2; dir++) {
                const arr = dir === 0 ? fwd : back;
                let s = s0;
                let k = arr[0];
                for (;;) {
                    const t = other(k, s);
                    if (t < 0 || used[t]) break;
                    used[t] = 1;
                    const nk = segA[t] === k ? segB[t] : segA[t];
                    arr.push(nk);
                    s = t;
                    k = nk;
                }
            }
            const keys = back.reverse().concat(fwd);
            lines.push(keys.map((k) => [ex[k], ey[k]]));
        }
        return lines;
    }

    // One pass of Chaikin corner cutting, keeping the ends (closed loops stay closed).
    function chaikin(p) {
        if (p.length < 3) return p;
        const closed = p[0][0] === p[p.length - 1][0] && p[0][1] === p[p.length - 1][1];
        const out = closed ? [] : [p[0]];
        for (let i = 0; i < p.length - 1; i++) {
            const a = p[i];
            const b = p[i + 1];
            out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
            out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
        }
        if (closed) out.push(out[0]);
        else out.push(p[p.length - 1]);
        return out;
    }

    function polyLength(p) {
        let s = 0;
        for (let i = 1; i < p.length; i++)
            s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        return s;
    }

    /**
     * The generator. P holds the settings, b the photo's box in mm, N a noise function
     * and D(x, y) the photo's darkness 0..1 at a point in mm.
     */
    function draw(P, b, r, N, D) {
        const t0 = performance.now();
        const sMin = Math.max(0.2, P.spacing); // spacing in the darkest areas, mm
        const sMax = sMin * Math.max(1, P.range); // spacing in pure white, mm
        // Grid cell: a few cells per line in the darks, and at most ~1.2 M cells.
        let h = sMin / 2.5;
        const maxCells = 1.2e6;
        if ((b.w / h) * (b.h / h) > maxCells) h = Math.sqrt((b.w * b.h) / maxCells);
        const W = Math.max(3, Math.ceil(b.w / h) + 1);
        const H = Math.max(3, Math.ceil(b.h / h) + 1);

        // Darkness on the grid, softened so the rings follow shapes, not grain.
        const dk = new Float32Array(W * H);
        for (let j = 0; j < H; j++) {
            const y = Math.min(b.y + b.h, b.y + j * h);
            for (let i = 0; i < W; i++) dk[i + j * W] = D(Math.min(b.x + b.w, b.x + i * h), y);
        }
        blur(dk, W, H, Math.round(P.soften / h));

        // Rings per cell: from 1/sMax in white to 1/sMin in black, with a contrast curve
        // and a slow noise wobble so the rings swell and pinch like a hand-drawn map.
        const S = new Float32Array(W * H);
        const g = Math.max(0.1, P.contrast);
        const wob = P.wobble;
        // Slow noise, sampled every few cells and blended between samples.
        const step = Math.max(1, Math.round(2 / h));
        const NW = Math.ceil(W / step) + 2;
        const NH = Math.ceil(H / step) + 2;
        const NF = new Float32Array(NW * NH);
        if (wob > 0) {
            const ns = 1 / 45; // wobble scale, per mm
            for (let j = 0; j < NH; j++) {
                for (let i = 0; i < NW; i++) {
                    const x = b.x + i * step * h;
                    const y = b.y + j * step * h;
                    NF[i + j * NW] = Math.exp(
                        wob *
                            0.9 *
                            (N(x * ns, y * ns, 0.5) + 0.5 * N(x * ns * 2.3, y * ns * 2.3, 3.1))
                    );
                }
            }
        }
        for (let j = 0; j < H; j++) {
            for (let i = 0; i < W; i++) {
                const id = i + j * W;
                const t = Math.pow(dk[id], g);
                let dens = 1 / sMax + (1 / sMin - 1 / sMax) * t;
                if (wob > 0) {
                    const u = i / step;
                    const v = j / step;
                    const iu = u | 0;
                    const iv = v | 0;
                    const fu = u - iu;
                    const fv = v - iv;
                    const o = iu + iv * NW;
                    dens *=
                        (NF[o] * (1 - fu) + NF[o + 1] * fu) * (1 - fv) +
                        (NF[o + NW] * (1 - fu) + NF[o + NW + 1] * fu) * fv;
                }
                // Keep under one ring per cell so the tracer sees each crossing.
                S[id] = Math.min(0.85, dens * h);
            }
        }

        const seeds = (P._centers && P._centers.length ? P._centers : centers).map(function (c) {
            return [clamp01(c[0]) * (W - 1), clamp01(c[1]) * (H - 1)];
        });
        const T = march(S, W, H, seeds);
        const raw = trace(T, W, H);

        // To mm, smoothed; split where the photo is lighter than the skip level.
        const skip = P.skip;
        const minLen = P.min;
        const lines = [];
        function darkAt(gx, gy) {
            const i = Math.min(W - 1, Math.max(0, Math.round(gx)));
            const j = Math.min(H - 1, Math.max(0, Math.round(gy)));
            return dk[i + j * W];
        }
        for (const l of raw) {
            let p = chaikin(l);
            let cur = [];
            for (const q of p) {
                if (skip > 0 && darkAt(q[0], q[1]) < skip) {
                    if (cur.length > 1) lines.push(cur);
                    cur = [];
                    continue;
                }
                cur.push([b.x + q[0] * h, b.y + q[1] * h]);
            }
            if (cur.length > 1) lines.push(cur);
        }
        const out = lines.filter((l) => polyLength(l) >= minLen);
        out.forEach((l) => (l.pen = 0));
        let rings = 0;
        for (let i = 0; i < T.length; i++) if (isFinite(T[i]) && T[i] > rings) rings = T[i];
        lastStats = {
            ms: Math.round(performance.now() - t0),
            grid: W + ' x ' + H,
            rings: Math.floor(rings),
            lines: out.length
        };
        return out;
    }

    const GENERATOR = {
        name: 'Ripple',
        img: true,
        layers: ['Rings'],
        f: draw,
        p: [
            ['spacing', 'Line spacing in darks (mm)', 0.3, 3, 0.05, 0.8],
            ['range', 'Spacing in lights (x)', 1, 16, 0.5, 8],
            ['contrast', 'Contrast', 0.3, 3, 0.05, 1],
            ['skip', 'Leave lights blank', 0, 0.6, 0.01, 0.05],
            ['soften', 'Soften photo (mm)', 0, 6, 0.1, 0.6],
            ['wobble', 'Wobble', 0, 1, 0.01, 0.25],
            ['min', 'Drop strokes under (mm)', 0, 10, 0.5, 1.5]
        ]
    };

    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.ripple = GENERATOR;

    // ── Centers tool and markers on the canvas ──
    // host = { rect(): the photo's box in project units, redraw(): draw again }
    let host = null;
    let tool = null;
    let markerLayer = null;
    let active = false; // Ripple is the chosen Photo style

    function ensureMarkers() {
        if (markerLayer || typeof paper === 'undefined' || !paper.project) return;
        const main = paper.project.activeLayer;
        markerLayer = new paper.Layer({ name: 'ripple-centers', locked: true });
        main.activate();
    }

    function accent() {
        const v = getComputedStyle(document.body).getPropertyValue('--accent').trim();
        return v || '#0a6cff';
    }

    function drawMarkers() {
        ensureMarkers();
        if (!markerLayer || !host) return;
        // Keep the markers above the drawing (a new drawing goes into the main layer).
        if (markerLayer.index !== paper.project.layers.length - 1) markerLayer.bringToFront();
        markerLayer.removeChildren();
        markerLayer.visible = active;
        if (!active) return;
        const R = host.rect();
        if (!R || R.w < 1) return;
        const z = paper.view.zoom || 1;
        const col = accent();
        centers.forEach(function (c, n) {
            const pt = new paper.Point(R.x + c[0] * R.w, R.y + c[1] * R.h);
            const halo = new paper.Path.Circle({
                center: pt,
                radius: 11 / z,
                fillColor: 'rgba(255,255,255,0.75)',
                strokeColor: col,
                strokeWidth: 2 / z,
                parent: markerLayer
            });
            halo.data.center = n;
            new paper.Path.Circle({
                center: pt,
                radius: 3 / z,
                fillColor: col,
                parent: markerLayer
            });
        });
        paper.view.update();
    }

    function hitCenter(point) {
        const R = host.rect();
        const z = paper.view.zoom || 1;
        let best = -1;
        let bd = 22 / z; // generous for fingers
        centers.forEach(function (c, n) {
            const d = Math.hypot(point.x - (R.x + c[0] * R.w), point.y - (R.y + c[1] * R.h));
            if (d < bd) {
                bd = d;
                best = n;
            }
        });
        return best;
    }

    function toFraction(point) {
        const R = host.rect();
        return [clamp01((point.x - R.x) / R.w), clamp01((point.y - R.y) / R.h)];
    }

    function changed() {
        saveCenters();
        drawMarkers();
        updatePanel();
        if (host && host.redraw) host.redraw();
    }

    function makeTool() {
        tool = new paper.Tool();
        tool.name = 'ripple-centers';
        let drag = -1;
        let down = null;
        let moved = false;
        let last = null;
        tool.onMouseDown = function (e) {
            if (!host || !host.rect()) return;
            down = e.point;
            last = e.point;
            moved = false;
            drag = hitCenter(e.point);
        };
        tool.onMouseDrag = function (e) {
            if (!down) return;
            last = e.point;
            const z = paper.view.zoom || 1;
            if (!moved && last.getDistance(down) * z < 4) return;
            moved = true;
            if (drag >= 0) {
                centers[drag] = toFraction(last);
                drawMarkers();
            }
        };
        tool.onMouseUp = function () {
            if (!down) return;
            const wasDrag = drag;
            const p = last || down;
            down = null;
            drag = -1;
            if (wasDrag >= 0) {
                if (moved) return changed();
                // A tap on a center removes it (one always stays).
                if (centers.length > 1) {
                    centers.splice(wasDrag, 1);
                    return changed();
                }
                return note('Keep at least one center. Drag it to move it.');
            }
            if (moved) return; // a drag on empty paper does nothing
            if (centers.length >= MAX_CENTERS) return note('Up to ' + MAX_CENTERS + ' centers.');
            centers.push(toFraction(p));
            changed();
        };
    }

    function note(msg) {
        const el = document.getElementById('ripple-centers-note');
        if (el) el.textContent = msg;
    }

    function toolOn() {
        return !!tool && paper.tool === tool;
    }

    // Turn the centers tool on (and show it as the canvas tool).
    function startPlacing() {
        if (typeof paper === 'undefined' || !paper.project) return;
        if (!tool) makeTool();
        tool.activate();
        document.querySelectorAll('.tool-group .tool-btn').forEach(function (b) {
            b.classList.remove('active');
        });
        const c = document.getElementById('c-output');
        if (c) c.style.cursor = 'copy';
        updatePanel();
    }

    // Hand the canvas back to the select tool if the centers tool has it.
    function stopPlacing() {
        if (!toolOn()) return;
        const sel = document.getElementById('tool-select');
        if (sel) sel.click();
        updatePanel();
    }

    function panelHTML() {
        return (
            '<div class="ripple-centers" id="ripple-centers">' +
            '<div class="ripple-centers-head"><span>Centers</span><span id="ripple-centers-count"></span></div>' +
            '<span class="hint">Tap the drawing to add a center. Drag one to move it. Tap it to remove it.</span>' +
            '<div class="ripple-centers-btns">' +
            '<button id="btn-ripple-place" class="ld-btn" type="button" aria-pressed="false">Place centers</button>' +
            '<button id="btn-ripple-reset" class="ld-btn" type="button">Reset</button>' +
            '</div>' +
            '<span class="hint" id="ripple-centers-note"></span>' +
            '</div>'
        );
    }

    function updatePanel() {
        const n = document.getElementById('ripple-centers-count');
        if (n) n.textContent = centers.length + (centers.length === 1 ? ' center' : ' centers');
        const b = document.getElementById('btn-ripple-place');
        if (b) {
            const on = toolOn();
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on);
            b.textContent = on ? 'Placing centers' : 'Place centers';
        }
    }

    // Called by the app whenever the panel is rebuilt or the style or mode changes.
    function setActive(on) {
        const was = active;
        active = !!on;
        if (active) {
            // Picking Ripple hands the canvas to the centers tool (once; another tool
            // picked after that keeps the canvas).
            if (!was || !tool) startPlacing();
            drawMarkers();
        } else {
            stopPlacing();
            if (markerLayer) {
                markerLayer.visible = false;
                paper.view.update();
            }
        }
        updatePanel();
    }

    function attach(h) {
        const first = !host;
        host = h;
        if (!first) return;
        document.addEventListener('click', function (e) {
            if (e.target.closest('#btn-ripple-place')) {
                if (toolOn()) stopPlacing();
                else startPlacing();
            } else if (e.target.closest('#btn-ripple-reset')) {
                centers = DEFAULT_CENTERS.map((c) => c.slice());
                note('');
                changed();
            } else if (e.target.closest('.tool-group .tool-btn')) {
                // Another canvas tool was picked.
                setTimeout(updatePanel, 0);
            }
        });
    }

    return {
        GENERATOR: GENERATOR,
        draw: draw,
        march: march,
        trace: trace,
        blur: blur,
        chaikin: chaikin,
        attach: attach,
        setActive: setActive,
        panelHTML: panelHTML,
        drawMarkers: drawMarkers,
        get centers() {
            return centers.map((c) => c.slice());
        },
        set centers(v) {
            centers = v.map((c) => [clamp01(c[0]), clamp01(c[1])]);
        },
        stats: () => lastStats
    };
})();
