/**
 * Growth: a line that grows and folds like coral (differential growth), filling the
 * drawing area or a shape (letters, a figure's cut-out) without ever crossing itself.
 * Each starting point grows one closed loop. After Jason Webb's "2D differential growth
 * in JS": neighbours along the line pull together, every other point within the line
 * spacing pushes away, and long edges split, so the line lengthens and folds to fit.
 *
 * Growing a full sheet takes seconds, so it runs in a Web Worker (this same file). The
 * generator hands back the latest result at once and calls Growth.onUpdate as it grows.
 */
const Growth = (function () {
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

    // Smooth value noise in -1..1, for the spacing variation.
    function valueNoise(r) {
        const v = new Float32Array(256);
        for (let i = 0; i < 256; i++) v[i] = r() * 2 - 1;
        const h = (x, y) => v[(x * 73 + y * 151 + ((x * y) & 1023)) & 255];
        const s = (t) => t * t * (3 - 2 * t);
        return function (x, y) {
            const fx = Math.floor(x);
            const fy = Math.floor(y);
            const u = s(x - fx);
            const w = s(y - fy);
            const a = h(fx, fy) + (h(fx + 1, fy) - h(fx, fy)) * u;
            const b = h(fx, fy + 1) + (h(fx + 1, fy + 1) - h(fx, fy + 1)) * u;
            return a + (b - a) * w;
        };
    }

    /**
     * Grow the loops. o: {box {x,y,w,h} mm, spacing mm, starts, vary 0..1, fold 0..1,
     * fill 0..1, seed, mask: {grid, W, H, s} where set cells may be drawn in, or null}.
     * frame(loops, progress 0..1) is called now and then; returns the final loops,
     * each a closed array of [x, y] in mm.
     */
    function grow(o, frame) {
        const box = o.box;
        const R = Math.max(0.2, o.spacing);
        const vary = Math.max(0, Math.min(0.5, o.vary || 0));
        const fold = Math.max(0, Math.min(1, o.fold || 0));
        const r = rng(o.seed || 1);
        const noise = valueNoise(r);
        const mask = o.mask;
        const inset = R * 0.35;
        const x0 = box.x + inset;
        const y0 = box.y + inset;
        const x1 = box.x + box.w - inset;
        const y1 = box.y + box.h - inset;
        function allowed(x, y) {
            if (x < x0 || y < y0 || x > x1 || y > y1) return false;
            if (!mask) return true;
            const u = Math.floor(x * mask.s);
            const v = Math.floor(y * mask.s);
            if (u < 0 || v < 0 || u >= mask.W || v >= mask.H) return false;
            return mask.grid[u + v * mask.W] > 127;
        }
        // Local spacing: the noise makes some passes tighter and some looser.
        const nf = 1 / Math.max(15, Math.min(box.w, box.h) / 4);
        function spacingAt(x, y) {
            return R * (1 + vary * noise(x * nf, y * nf));
        }

        // Where to start: the deepest point of each separate region, then extra starts.
        const c = Math.max(0.25, R * 0.5);
        const gw = Math.max(1, Math.ceil(box.w / c));
        const gh = Math.max(1, Math.ceil(box.h / c));
        const ok = new Uint8Array(gw * gh);
        let area = 0;
        for (let j = 0; j < gh; j++)
            for (let i = 0; i < gw; i++)
                if (allowed(box.x + (i + 0.5) * c, box.y + (j + 0.5) * c)) {
                    ok[i + j * gw] = 1;
                    area += c * c;
                }
        const depth = new Float32Array(gw * gh);
        for (let k = 0; k < gw * gh; k++) depth[k] = ok[k] ? 1e9 : 0;
        for (let pass = 0; pass < 2; pass++) {
            const dir = pass ? -1 : 1;
            for (let jj = 0; jj < gh; jj++) {
                const j = pass ? gh - 1 - jj : jj;
                for (let ii = 0; ii < gw; ii++) {
                    const i = pass ? gw - 1 - ii : ii;
                    const k = i + j * gw;
                    if (!depth[k]) continue;
                    let d = depth[k];
                    const pi = i - dir;
                    const pj = j - dir;
                    d = Math.min(d, pi >= 0 && pi < gw ? depth[pi + j * gw] + 1 : 1);
                    d = Math.min(d, pj >= 0 && pj < gh ? depth[i + pj * gw] + 1 : 1);
                    depth[k] = d;
                }
            }
        }
        const label = new Int32Array(gw * gh).fill(-1);
        const seeds = [];
        const stack = [];
        for (let k = 0; k < gw * gh; k++) {
            if (!ok[k] || label[k] >= 0) continue;
            const id = seeds.length;
            let best = k;
            let n = 0;
            label[k] = id;
            stack.push(k);
            while (stack.length) {
                const q = stack.pop();
                n++;
                if (depth[q] > depth[best]) best = q;
                const qi = q % gw;
                const nb = [qi > 0 ? q - 1 : -1, qi < gw - 1 ? q + 1 : -1, q - gw, q + gw];
                for (const t of nb) {
                    if (t < 0 || t >= gw * gh || !ok[t] || label[t] >= 0) continue;
                    label[t] = id;
                    stack.push(t);
                }
            }
            seeds.push({ k: best, n: n });
        }
        const starts = [];
        function addStart(k) {
            const d = depth[k] * c;
            const rad = Math.min(R * 1.2, d * 0.5);
            if (rad < R * 0.35) return false;
            starts.push({
                x: box.x + ((k % gw) + 0.5) * c,
                y: box.y + (Math.floor(k / gw) + 0.5) * c,
                r: rad
            });
            return true;
        }
        seeds.filter((s) => s.n * c * c >= R * R * 3).forEach((s) => addStart(s.k));
        for (let tries = 0; starts.length < o.starts && tries < 400; tries++) {
            const k = Math.floor(r() * gw * gh);
            if (depth[k] * c < R * 1.5) continue;
            const x = box.x + ((k % gw) + 0.5) * c;
            const y = box.y + (Math.floor(k / gw) + 0.5) * c;
            if (starts.some((s) => Math.hypot(s.x - x, s.y - y) < R * 6)) continue;
            addStart(k);
        }

        // The loops live end to end in flat arrays; loopStart marks where each begins.
        let X = [];
        let Y = [];
        let loopStart = [];
        let loopLen = [];
        for (const s of starts) {
            const n = Math.max(6, Math.ceil((Math.PI * 2 * s.r) / (R * 0.4)));
            loopStart.push(X.length);
            loopLen.push(n);
            const a0 = r() * Math.PI * 2;
            for (let i = 0; i < n; i++) {
                const a = a0 + (i / n) * Math.PI * 2;
                X.push(s.x + Math.cos(a) * s.r);
                Y.push(s.y + Math.sin(a) * s.r);
            }
        }
        X = Float64Array.from(X);
        Y = Float64Array.from(Y);
        let Rest = new Uint16Array(X.length);

        function loops() {
            const out = [];
            for (let l = 0; l < loopStart.length; l++) {
                const a = [];
                for (let i = loopStart[l]; i < loopStart[l] + loopLen[l]; i++) a.push([X[i], Y[i]]);
                if (a.length) a.push(a[0].slice());
                out.push(a);
            }
            return out;
        }
        if (!starts.length) return [];

        // Stop once the line is long enough to fill the space at this spacing.
        const fillTo = Math.max(0.05, Math.min(1, o.fill == null ? 1 : o.fill));
        const target = (area / (R * 1.3)) * fillTo;
        const maxNodes = o.maxNodes || 160000;
        const maxStep = R * 0.2;
        const EDGE = 0.4; // rest edge length, as a share of the spacing
        const CROWD = 0.35; // grow no more once neighbours press this hard
        const cs = R * (1 + vary);
        const cw = Math.ceil(box.w / cs) + 2;
        const ch = Math.ceil(box.h / cs) + 2;
        const cellStart = new Int32Array(cw * ch + 1);
        let lastFrame = 0;
        let still = 0;
        let prevN = X.length;
        for (let iter = 0; iter < 20000; iter++) {
            const n = X.length;
            // Spatial hash, cell size = the widest spacing.
            const cellOf = new Int32Array(n);
            cellStart.fill(0);
            for (let i = 0; i < n; i++) {
                const k =
                    Math.max(0, Math.min(cw - 1, Math.floor((X[i] - box.x) / cs) + 1)) +
                    Math.max(0, Math.min(ch - 1, Math.floor((Y[i] - box.y) / cs) + 1)) * cw;
                cellOf[i] = k;
                cellStart[k + 1]++;
            }
            for (let k = 0; k < cw * ch; k++) cellStart[k + 1] += cellStart[k];
            const fillAt = cellStart.slice(0, cw * ch);
            const items = new Int32Array(n);
            for (let i = 0; i < n; i++) items[fillAt[cellOf[i]]++] = i;

            const NX = new Float64Array(n);
            const NY = new Float64Array(n);
            const Rl = new Float64Array(n);
            const Press = new Float64Array(n);
            let length = 0;
            for (let l = 0; l < loopStart.length; l++) {
                const s0 = loopStart[l];
                const m = loopLen[l];
                for (let q = 0; q < m; q++) {
                    const i = s0 + q;
                    const p = s0 + ((q + m - 1) % m);
                    const nx = s0 + ((q + 1) % m);
                    const x = X[i];
                    const y = Y[i];
                    const Ri = spacingAt(x, y);
                    Rl[i] = Ri;
                    length += Math.hypot(X[nx] - x, Y[nx] - y);
                    // Settled points (packed in, not moving) are skipped; they still push others away.
                    if (Rest[i] > 40) {
                        NX[i] = x;
                        NY[i] = y;
                        Press[i] = CROWD;
                        continue;
                    }
                    // Springs keep each edge near its rest length; the midpoint pull keeps it smooth.
                    let dx = ((X[p] + X[nx]) / 2 - x) * 0.15;
                    let dy = ((Y[p] + Y[nx]) / 2 - y) * 0.15;
                    const E = Ri * EDGE;
                    for (const nb of [p, nx]) {
                        const vx = X[nb] - x;
                        const vy = Y[nb] - y;
                        const d = Math.hypot(vx, vy) || 1e-9;
                        dx += (vx * (d - E) * 0.25) / d;
                        dy += (vy * (d - E) * 0.25) / d;
                    }
                    // Push away from every other point closer than the spacing.
                    const ci = cellOf[i] % cw;
                    const cj = (cellOf[i] - ci) / cw;
                    let rx = 0;
                    let ry = 0;
                    let press = 0;
                    const R2 = Ri * Ri;
                    for (let b = Math.max(0, cj - 1); b <= Math.min(ch - 1, cj + 1); b++) {
                        for (let a = Math.max(0, ci - 1); a <= Math.min(cw - 1, ci + 1); a++) {
                            const k = a + b * cw;
                            for (let t = cellStart[k]; t < cellStart[k + 1]; t++) {
                                const j = items[t];
                                if (j === i || j === p || j === nx) continue;
                                const ex = x - X[j];
                                const ey = y - Y[j];
                                const d2 = ex * ex + ey * ey;
                                if (d2 >= R2 || d2 < 1e-12) continue;
                                const d = Math.sqrt(d2);
                                const w = (Ri - d) / Ri;
                                press += w;
                                rx += (ex * w) / d;
                                ry += (ey * w) / d;
                            }
                        }
                    }
                    Press[i] = press;
                    dx += rx * Ri * 0.3;
                    dy += ry * Ri * 0.3;
                    const len = Math.hypot(dx, dy);
                    if (len > maxStep) {
                        dx *= maxStep / len;
                        dy *= maxStep / len;
                    }
                    // Walls stop a point; it may still slide along them.
                    if (allowed(x + dx, y + dy)) {
                        NX[i] = x + dx;
                        NY[i] = y + dy;
                    } else if (allowed(x + dx, y)) {
                        NX[i] = x + dx;
                        NY[i] = y;
                    } else if (allowed(x, y + dy)) {
                        NX[i] = x;
                        NY[i] = y + dy;
                    } else {
                        NX[i] = x;
                        NY[i] = y;
                    }
                    const moved = Math.abs(NX[i] - x) + Math.abs(NY[i] - y);
                    Rest[i] = moved < R * 0.05 && press > CROWD * 1.2 ? Rest[i] + 1 : 0;
                }
            }
            X = NX;
            Y = NY;

            const progress = Math.min(0.99, length / target);
            const done =
                (fillTo < 1 && length >= target) || n >= maxNodes || still > 80 || iter === 19999;
            if (done || Date.now() - lastFrame > 700) {
                lastFrame = Date.now();
                if (frame) frame(loops(), done ? 1 : progress);
            }
            if (done) break;

            // Split long edges; now and then split a shorter one too, so it folds.
            const AX = [];
            const AY = [];
            const AR = [];
            const starts2 = [];
            const lens2 = [];
            for (let l = 0; l < loopStart.length; l++) {
                const s0 = loopStart[l];
                const m = loopLen[l];
                starts2.push(AX.length);
                for (let q = 0; q < m; q++) {
                    const i = s0 + q;
                    const nx = s0 + ((q + 1) % m);
                    AX.push(X[i]);
                    AY.push(Y[i]);
                    AR.push(Rest[i]);
                    const e = Math.hypot(X[nx] - X[i], Y[nx] - Y[i]);
                    // Grow where there is room: a long edge, or now and then one with space around it.
                    const lim = Rl[i] * EDGE * 1.6;
                    if (e > lim || (Press[i] < CROWD && r() < 0.01 + fold * 0.08)) {
                        const mx = (X[i] + X[nx]) / 2;
                        const my = (Y[i] + Y[nx]) / 2;
                        if (allowed(mx, my) || e > lim) {
                            AX.push(mx);
                            AY.push(my);
                            AR.push(0);
                            AR[AR.length - 2] = 0;
                        }
                    }
                }
                lens2.push(AX.length - starts2[l]);
            }
            X = Float64Array.from(AX);
            Y = Float64Array.from(AY);
            Rest = Uint16Array.from(AR);
            loopStart = starts2;
            loopLen = lens2;
            // Count rounds where the line barely grew: it has filled what it can reach.
            still = X.length - prevN < Math.max(1, prevN * 0.0001) ? still + 1 : 0;
            prevN = X.length;
        }
        return loops();
    }

    // ── Main page side ──
    const cache = new Map();
    let job = null;
    let worker = null;

    // A grid of where lines may go, from a test function (xmm, ymm) -> bool.
    function maskFrom(test, W, H, s) {
        const grid = new Uint8Array(W * H);
        for (let v = 0; v < H; v++)
            for (let u = 0; u < W; u++)
                grid[u + v * W] = test((u + 0.5) / s, (v + 0.5) / s) ? 255 : 0;
        return { grid: grid, W: W, H: H, s: s };
    }

    function hashMask(m) {
        if (!m) return 'none';
        let h = 2166136261;
        const g = m.grid;
        for (let i = 0; i < g.length; i++) h = Math.imul(h ^ g[i], 16777619);
        return m.W + 'x' + m.H + '@' + m.s + ':' + (h >>> 0);
    }

    function stop() {
        if (worker) worker.terminate();
        worker = null;
        job = null;
    }

    function run(key, o) {
        if (job && job.key === key) return;
        stop();
        job = { key: key };
        const self = job;
        try {
            worker = new Worker(SCRIPT_URL);
        } catch (e) {
            cache.set(key, {
                lines: [],
                progress: 1,
                error: 'This browser could not grow the pattern.'
            });
            return;
        }
        worker.onmessage = function (e) {
            if (job !== self) return;
            const d = e.data;
            cache.set(key, { lines: d.loops, progress: d.progress, done: d.done });
            if (d.done) {
                job = null;
                worker.terminate();
                worker = null;
            }
            if (api.onUpdate) api.onUpdate(d.progress, d.done);
        };
        worker.onerror = function (e) {
            if (job !== self) return;
            cache.set(key, {
                lines: [],
                progress: 1,
                done: true,
                error: e.message || 'Growing failed.'
            });
            job = null;
            if (api.onUpdate) api.onUpdate(1, true);
        };
        worker.postMessage(o);
    }

    // The generator: hands back the latest growth and starts growing if needed.
    function draw(P, box, r) {
        const o = {
            box: { x: box.x, y: box.y, w: box.w, h: box.h },
            spacing: P.spacing,
            starts: P.starts,
            vary: P.vary,
            fold: P.fold,
            fill: P.fill / 100,
            seed: Math.floor(r() * 2147483646) + 1,
            mask: P._mask || null
        };
        const key =
            JSON.stringify([o.box, o.spacing, o.starts, o.vary, o.fold, o.fill, o.seed]) +
            hashMask(o.mask);
        let got = cache.get(key);
        if (!got || !got.done) run(key, o);
        got = cache.get(key);
        // Keep only a few finished results.
        if (cache.size > 6) cache.delete(cache.keys().next().value);
        const out = got ? got.lines.map((l) => l.slice()) : [];
        out.note = got && got.error ? got.error : got && got.done ? '' : 'Growing\u2026';
        return out;
    }

    const GENERATOR = {
        name: 'Growth',
        f: draw,
        p: [
            ['spacing', 'Line spacing (mm)', 0.8, 5, 0.1, 2.2],
            ['starts', 'Starting points', 1, 20, 1, 1],
            ['vary', 'Spacing variation', 0, 0.5, 0.01, 0.3],
            ['fold', 'Folding', 0, 1, 0.01, 0.5],
            ['fill', 'Grow until full (%)', 10, 100, 1, 100]
        ]
    };

    const api = {
        grow: grow,
        maskFrom: maskFrom,
        stop: stop,
        onUpdate: null,
        GENERATOR: GENERATOR
    };
    return api;
})();

/* global SCRIPT_URL, module */
// The script's own address, for starting the worker (currentScript is gone after load).
var SCRIPT_URL =
    typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : '';

if (typeof window !== 'undefined') {
    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.growth = Growth.GENERATOR;
} else if (typeof self !== 'undefined' && typeof module === 'undefined') {
    // Inside the worker: grow, posting the line as it grows.
    self.onmessage = function (e) {
        const post = function (loops, progress, done) {
            self.postMessage({ loops: loops, progress: progress, done: !!done });
        };
        const final = Growth.grow(e.data, function (loops, p) {
            if (p < 1) post(loops, p, false);
        });
        post(final, 1, true);
    };
}
if (typeof module !== 'undefined') module.exports = Growth;
