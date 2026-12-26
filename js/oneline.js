/**
 * OneLine — Stippling with every dot joined into one unbroken line (TSP art).
 *
 *   1. dots: scattered by darkness, then evened out with weighted Voronoi relaxation
 *      (Secord 2002), because random clumps make a messy line.
 *   2. tour: one line per pen through its dots. Starts along a space-filling curve,
 *      then 2-opt and Or-opt moves shorten it, and a last pass undoes every crossing
 *      (undoing one always shortens the line, so it ends). The loop is left open at
 *      its longest gap.
 *
 * Seconds of work, so it runs in a Web Worker (this same file).
 */
const OneLine = (function () {
    'use strict';

    function rng(seed) {
        let a = seed >>> 0;
        return () => {
            a = (a + 0x6d2b79f5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    // Sites bucketed in square cells: near(x, y) gives the closest site.
    function nearest(xs, ys, W, H) {
        const n = xs.length;
        const cell = Math.max(1, Math.sqrt((W * H) / n));
        const gw = Math.ceil(W / cell) + 1;
        const gh = Math.ceil(H / cell) + 1;
        const at = new Int32Array(n);
        const start = new Int32Array(gw * gh + 1);
        for (let i = 0; i < n; i++) {
            at[i] = ((xs[i] / cell) | 0) + ((ys[i] / cell) | 0) * gw;
            start[at[i] + 1]++;
        }
        for (let i = 0; i < gw * gh; i++) start[i + 1] += start[i];
        const fill = start.slice();
        const ids = new Int32Array(n);
        for (let i = 0; i < n; i++) ids[fill[at[i]]++] = i;
        return { cell, gw, gh, start, ids };
    }

    function closest(g, xs, ys, x, y) {
        const X = (x / g.cell) | 0;
        const Y = (y / g.cell) | 0;
        let best = -1;
        let bd = Infinity;
        for (let r = 0; r <= g.gw + g.gh; r++) {
            for (let j = Math.max(0, Y - r); j <= Math.min(g.gh - 1, Y + r); j++) {
                const step = j === Y - r || j === Y + r || !r ? 1 : 2 * r;
                for (let i = X - r; i <= X + r; i += step) {
                    if (i < 0 || i >= g.gw) continue;
                    const c = i + j * g.gw;
                    for (let k = g.start[c]; k < g.start[c + 1]; k++) {
                        const s = g.ids[k];
                        const d = (xs[s] - x) * (xs[s] - x) + (ys[s] - y) * (ys[s] - y);
                        if (d < bd) {
                            bd = d;
                            best = s;
                        }
                    }
                }
            }
            if (best >= 0 && bd <= r * g.cell * (r * g.cell)) break;
        }
        return best;
    }

    // Each dot's K nearest neighbours, closest first, in one flat list.
    function neighbours(g, xs, ys, K) {
        const n = xs.length;
        const near = new Int32Array(n * K);
        for (let a = 0; a < n; a++) {
            const X = (xs[a] / g.cell) | 0;
            const Y = (ys[a] / g.cell) | 0;
            const d2 = (b) => (xs[a] - xs[b]) ** 2 + (ys[a] - ys[b]) ** 2;
            let found = [];
            for (let r = 1; ; r++) {
                found = [];
                for (let j = Math.max(0, Y - r); j <= Math.min(g.gh - 1, Y + r); j++)
                    for (let i = Math.max(0, X - r); i <= Math.min(g.gw - 1, X + r); i++) {
                        const c = i + j * g.gw;
                        for (let k = g.start[c]; k < g.start[c + 1]; k++)
                            if (g.ids[k] !== a) found.push([d2(g.ids[k]), g.ids[k]]);
                    }
                const reach = (r * g.cell) ** 2;
                if (found.filter((q) => q[0] <= reach).length >= K || r > g.gw + g.gh) break;
            }
            found.sort((p, q) => p[0] - q[0]);
            for (let k = 0; k < K; k++) near[a * K + k] = found[k][1];
        }
        return near;
    }

    // Leave out little groups of dots far from the rest: a stray fleck in a white sky
    // would send the line all the way there and back.
    function dropStrays(xs, ys, W, H) {
        const n = xs.length;
        if (n < 200) return Array.from(xs, (x, k) => [x, ys[k]]);
        const K = 6;
        const near = neighbours(nearest(xs, ys, W, H), xs, ys, K);
        const gap = (a, b) => Math.hypot(xs[a] - xs[b], ys[a] - ys[b]);
        const far = Float64Array.from(xs, (_, a) => gap(a, near[a * K])).sort()[n >> 1] * 8;
        const up = Int32Array.from(xs, (_, i) => i);
        const top = (i) => {
            while (up[i] !== i) i = up[i] = up[up[i]];
            return i;
        };
        for (let a = 0; a < n; a++)
            for (let k = 0; k < K; k++) {
                const b = near[a * K + k];
                if (gap(a, b) <= far) up[top(a)] = top(b);
            }
        const size = new Int32Array(n);
        for (let a = 0; a < n; a++) size[top(a)]++;
        const out = [];
        for (let a = 0; a < n; a++) if (size[top(a)] >= Math.max(4, n / 2000)) out.push([xs[a], ys[a]]);
        return out;
    }

    // Average over a square window, r cells each way.
    function blur(src, W, H, r) {
        const pass = function (a, len, rows, step, jump) {
            const out = new Float32Array(a.length);
            for (let y = 0; y < rows; y++) {
                let sum = 0;
                for (let x = -r; x < len; x++) {
                    if (x + r < len) sum += a[y * jump + (x + r) * step];
                    if (x - r > 0) sum -= a[y * jump + (x - r - 1) * step];
                    if (x < 0) continue;
                    const seen = Math.min(len - 1, x + r) - Math.max(0, x - r) + 1;
                    out[y * jump + x * step] = sum / seen;
                }
            }
            return out;
        };
        return pass(pass(src, W, H, 1, W), H, W, W, 1);
    }

    // How many dots each cell should pull in. Line tone follows the square root of dot
    // density, so darkness is squared. Raising local contrast first keeps eyes and mouths
    // readable; light tones keep some dots, so the line has stepping stones across a face.
    function weigh(dark, W, H) {
        const r = Math.max(1, Math.round(Math.min(W, H) * 0.035));
        const soft = blur(blur(dark, W, H, r), W, H, r);
        return dark.map(function (d, i) {
            if (d < 0.04) return 0;
            const v = Math.min(1, Math.max(d + 1.3 * (d - soft[i]), d * 0.65));
            return v * v;
        });
    }

    /**
     * o: { W, H, dark (Float32Array W x H, 0..1), cell (mm), pen (mm), count, seed }.
     * Returns [[x, y], ...] in grid cells. Uses fewer dots than count when the darks
     * would otherwise have less than a pen width between lines.
     */
    function dots(o, progress) {
        const { W, H } = o;
        const weight = weigh(o.dark, W, H);
        const r = rng(o.seed || 1);
        const cdf = new Float64Array(W * H);
        let acc = 0;
        let inked = 0;
        for (let i = 0; i < W * H; i++) {
            acc += weight[i];
            cdf[i] = acc;
            if (weight[i] > 0) inked++;
        }
        const room = Math.floor((acc * o.cell * o.cell) / (o.pen * o.pen));
        const n = Math.min(o.count, inked, room);
        if (n < 2) return [];
        const xs = new Float64Array(n);
        const ys = new Float64Array(n);
        for (let k = 0; k < n; k++) {
            // Evenly stepped draws, so the first scatter already follows the tones closely.
            const t = ((k + r()) / n) * acc;
            let lo = 0;
            let hi = W * H - 1;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (cdf[mid] < t) lo = mid + 1;
                else hi = mid;
            }
            xs[k] = (lo % W) + r();
            ys[k] = ((lo / W) | 0) + r();
        }
        const ROUNDS = 20;
        for (let it = 0; it < ROUNDS; it++) {
            const g = nearest(xs, ys, W, H);
            const sx = new Float64Array(n);
            const sy = new Float64Array(n);
            const sw = new Float64Array(n);
            for (let y = 0, i = 0; y < H; y++) {
                for (let x = 0; x < W; x++, i++) {
                    const w = weight[i];
                    if (!(w > 0)) continue;
                    const s = closest(g, xs, ys, x + 0.5, y + 0.5);
                    sx[s] += w * (x + 0.5);
                    sy[s] += w * (y + 0.5);
                    sw[s] += w;
                }
            }
            for (let k = 0; k < n; k++) {
                if (!sw[k]) continue;
                xs[k] = sx[k] / sw[k];
                ys[k] = sy[k] / sw[k];
            }
            if (progress) progress((it + 1) / ROUNDS);
        }
        return dropStrays(xs, ys, W, H);
    }

    // Place of (x, y), 0..1 each, along a Hilbert curve.
    function hilbert(x, y) {
        let X = Math.min(65535, (x * 65536) | 0);
        let Y = Math.min(65535, (y * 65536) | 0);
        let d = 0;
        for (let s = 32768; s > 0; s >>= 1) {
            const rx = X & s ? 1 : 0;
            const ry = Y & s ? 1 : 0;
            d += s * s * ((3 * rx) ^ ry);
            if (!ry) {
                if (rx) {
                    X = 65535 - X;
                    Y = 65535 - Y;
                }
                const t = X;
                X = Y;
                Y = t;
            }
        }
        return d;
    }

    /** One open line through all of pts ([[x, y], ...]), short and without crossings. */
    function tour(pts, progress) {
        const n = pts.length;
        if (n < 4) return pts.slice();
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const p of pts) {
            x0 = Math.min(x0, p[0]);
            x1 = Math.max(x1, p[0]);
            y0 = Math.min(y0, p[1]);
            y1 = Math.max(y1, p[1]);
        }
        const size = Math.max(x1 - x0, y1 - y0) || 1;
        const xs = Float64Array.from(pts, (p) => p[0] - x0);
        const ys = Float64Array.from(pts, (p) => p[1] - y0);
        const dist = (a, b) => Math.hypot(xs[a] - xs[b], ys[a] - ys[b]);

        const key = Float64Array.from(xs, (x, i) => hilbert(x / size, ys[i] / size));
        const T = Int32Array.from(xs, (_, i) => i).sort((a, b) => key[a] - key[b]);
        const pos = new Int32Array(n);
        T.forEach((c, i) => (pos[c] = i));
        const next = (c) => T[pos[c] + 1 === n ? 0 : pos[c] + 1];
        const prev = (c) => T[pos[c] ? pos[c] - 1 : n - 1];

        const K = Math.min(10, n - 1);
        const g = nearest(xs, ys, x1 - x0 + 1e-6, y1 - y0 + 1e-6);
        const near = neighbours(g, xs, ys, K);

        // Turn round the stretch of line from dot a on to dot b (or the rest: same loop).
        function flip(a, b) {
            let i = pos[a];
            let j = pos[b];
            let len = j - i + 1;
            if (len <= 0) len += n;
            if (len * 2 > n) {
                const t = i;
                i = j + 1 === n ? 0 : j + 1;
                j = t ? t - 1 : n - 1;
                len = n - len;
            }
            for (let k = len >> 1; k > 0; k--) {
                const c = T[i];
                const d = T[j];
                T[i] = d;
                pos[d] = i;
                T[j] = c;
                pos[c] = j;
                i = i + 1 === n ? 0 : i + 1;
                j = j ? j - 1 : n - 1;
            }
        }

        const queue = Int32Array.from(T);
        const queued = new Uint8Array(n).fill(1);
        let head = 0;
        let waiting = n;
        function wake(...cs) {
            for (const c of cs) {
                if (queued[c]) continue;
                queued[c] = 1;
                queue[(head + waiting++) % n] = c;
            }
        }

        function improve(a) {
            for (let k = 0; k < K; k++) {
                const c = near[a * K + k];
                const ac = dist(a, c);
                const an = next(a);
                const ap = prev(a);
                const cn = next(c);
                const cp = prev(c);
                const dn = dist(a, an);
                const dp = dist(a, ap);
                if (ac >= dn && ac >= dp) break;
                if (dn + dist(c, cn) - ac - dist(an, cn) > 1e-9) {
                    trade(a, an, c, cn);
                    return true;
                }
                if (dp + dist(c, cp) - ac - dist(ap, cp) > 1e-9) {
                    trade(a, ap, c, cp);
                    return true;
                }
            }
            // Or-opt: move a run of 1 to 3 dots, starting at a, to beside a near dot.
            for (let way = 0; way < 2; way++) {
                const on = way ? prev : next;
                const back = way ? next : prev;
                let e = a;
                for (let len = 1; len <= 3; len++, e = on(e)) {
                    const p = back(a);
                    const q = on(e);
                    if (q === p || q === a) break;
                    const save = dist(p, a) + dist(e, q) - dist(p, q);
                    if (save <= 1e-9) continue;
                    for (let k = 0; k < K; k++) {
                        const c = near[a * K + k];
                        const ac = dist(a, c);
                        if (ac >= save) break;
                        // c must be outside the run.
                        const off = way ? pos[a] - pos[c] : pos[c] - pos[a];
                        if ((off + n) % n < len) continue;
                        for (let side = 0; side < 2; side++) {
                            const d = side ? prev(c) : next(c);
                            if (c === p && d === a) continue;
                            if (c === q && d === e) continue;
                            if (save + dist(c, d) - ac - dist(e, d) <= 1e-9) continue;
                            move(a, e, c, d);
                            return true;
                        }
                    }
                }
            }
            return false;
        }

        // Trade edges a-b and c-d for a-c and b-d, whichever way round the loop is stored.
        function trade(a, b, c, d) {
            if (next(a) === b) flip(b, c);
            else flip(c, b);
            wake(a, b, c, d);
        }

        // Take the run a..e out of the line and put it between c and d, with a beside c.
        function move(a, e, c, d) {
            // In line order: l, the run s..f, r, ..., u, v (or mirrored, if that is shorter).
            const fwd = (pos[e] - pos[a] + n) % n < 3;
            let s = fwd ? a : e;
            let f = fwd ? e : a;
            let l = prev(s);
            let r = next(f);
            let u = next(c) === d ? c : d;
            let v = u === c ? d : c;
            if ((pos[u] - pos[f] + n) % n > (pos[l] - pos[v] + n) % n) {
                [s, f, l, r, u, v] = [f, s, r, l, v, u];
            }
            trade(l, s, u, v); // l u..r f..s v
            if (u !== r) trade(l, u, r, f); // l r..u f..s v
            if ((u === c ? f : s) !== a) trade(u, f, s, v); // l r..u s..f v
        }

        let done = 0;
        while (waiting) {
            const a = queue[head];
            head = (head + 1) % n;
            waiting--;
            queued[a] = 0;
            while (improve(a));
            if (progress && ++done % 2000 === 0) progress(Math.min(0.95, done / (n * 5)));
        }

        uncross();

        // Edges bucketed by the cells they pass; any crossing pair is swapped away.
        function uncross() {
            for (let round = 0; round < 50; round++) {
                const cells = new Map();
                for (let a = 0; a < n; a++) {
                    const b = next(a);
                    const i1 = (Math.max(xs[a], xs[b]) / g.cell) | 0;
                    const j1 = (Math.max(ys[a], ys[b]) / g.cell) | 0;
                    for (let j = (Math.min(ys[a], ys[b]) / g.cell) | 0; j <= j1; j++)
                        for (let i = (Math.min(xs[a], xs[b]) / g.cell) | 0; i <= i1; i++) {
                            const c = i + j * g.gw;
                            if (cells.has(c)) cells.get(c).push([a, b]);
                            else cells.set(c, [[a, b]]);
                        }
                }
                let hits = 0;
                for (const list of cells.values())
                    for (let i = 0; i < list.length; i++)
                        for (let j = i + 1; j < list.length; j++) {
                            let [a, b] = list[i];
                            let [c, d] = list[j];
                            if (a === c || a === d || b === c || b === d) continue;
                            // Swaps in this round can turn an edge round, or remove it.
                            if (next(b) === a) [a, b] = [b, a];
                            if (next(d) === c) [c, d] = [d, c];
                            if (next(a) !== b || next(c) !== d) continue;
                            if (!crosses(a, b, c, d)) continue;
                            flip(b, c);
                            hits++;
                        }
                if (!hits) return;
            }
        }

        function crosses(a, b, c, d) {
            const side = (p, q, r) =>
                (xs[q] - xs[p]) * (ys[r] - ys[p]) - (ys[q] - ys[p]) * (xs[r] - xs[p]);
            return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
        }

        let cut = 0;
        for (let i = 1; i < n; i++) if (dist(T[i], T[(i + 1) % n]) > dist(T[cut], T[(cut + 1) % n])) cut = i;
        const line = [];
        for (let i = 1; i <= n; i++) line.push(pts[T[(cut + i) % n]]);
        return line;
    }

    // ── Main page side ──
    let worker = null;

    // Run one step in the worker; resolves with its result.
    function call(step, input, progress) {
        if (!worker) worker = new Worker(ONELINE_URL);
        return new Promise(function (resolve, reject) {
            const stop = function (e) {
                worker.terminate();
                worker = null;
                reject(new Error(e.message || 'The one-line worker could not start'));
            };
            worker.onerror = stop;
            worker.onmessage = function (e) {
                if (e.data.error) stop({ message: e.data.error });
                else if (e.data.result) resolve(e.data.result);
                else if (progress) progress(e.data.progress);
            };
            worker.postMessage({ step: step, input: input });
        });
    }

    return { dots, tour, call };
})();

/* global module */
// The script's own address, for starting the worker (currentScript is gone after load).
var ONELINE_URL =
    typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : '';

if (typeof window === 'undefined' && typeof self !== 'undefined' && typeof module === 'undefined') {
    self.onmessage = function (e) {
        try {
            const result = OneLine[e.data.step](e.data.input, function (p) {
                self.postMessage({ progress: p });
            });
            self.postMessage({ result: result });
        } catch (err) {
            self.postMessage({ error: err.message || String(err) });
        }
    };
}
if (typeof module !== 'undefined') module.exports = OneLine;
