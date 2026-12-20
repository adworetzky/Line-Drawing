/**
 * Depth contours: a Photo style that draws level lines over the photo's depth, like a
 * topographic map of the subject, so the lines wrap around its real shape instead of
 * just following light and dark.
 *
 * A small depth model (Depth Anything V2 Small, run by LineArt.depthMap in the browser)
 * guesses how near each part of the photo is. Its map, softened and mixed with a little
 * of the photo's tone, is traced at whole-number heights with Ripple's marching squares.
 * A slow noise wobble keeps the lines from looking machine-made, and every few levels
 * an "index line" is gone over twice, the way a hand drawn map darkens its main contours.
 *
 * Registered as the photo generator `depth` in Patterns (load after ripple.js).
 */
const Depth = (function () {
    'use strict';

    const LAYERS = ['Contours', 'Index lines'];

    function polyLength(p) {
        let s = 0;
        for (let i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        return s;
    }

    function draw(P, b, r, N, D) {
        const M = P._depth;
        if (!M) {
            const none = [];
            none.note = P._depthError || 'The depth model did not run.';
            return none;
        }
        // Even out the spacing: push depth toward its rank among the parts that get drawn,
        // so the levels spread over the subject instead of the background.
        const hist = new Float32Array(257);
        for (const v of M.data) if (v >= P.far) hist[1 + Math.round(v * 255)]++;
        for (let i = 1; i < 257; i++) hist[i] += hist[i - 1];
        const total = hist[256] || 1;
        const dm = M.data.map((v) => (1 - P.even) * v + (P.even * hist[1 + Math.round(v * 255)]) / total);
        function depthAt(x, y, A) {
            A = A || dm;
            const u = Math.min(M.w - 1.001, Math.max(0, ((x - b.x) / b.w) * (M.w - 1)));
            const v = Math.min(M.h - 1.001, Math.max(0, ((y - b.y) / b.h) * (M.h - 1)));
            const i = u | 0,
                j = v | 0,
                fu = u - i,
                fv = v - j,
                o = i + j * M.w;
            return (A[o] * (1 - fu) + A[o + 1] * fu) * (1 - fv) + (A[o + M.w] * (1 - fu) + A[o + M.w + 1] * fu) * fv;
        }

        // Height field on a mm grid finer than the depth map, at most ~1 M cells.
        let h = Math.max(b.w, b.h) / 700;
        if ((b.w / h) * (b.h / h) > 1e6) h = Math.sqrt((b.w * b.h) / 1e6);
        const W = Math.ceil(b.w / h) + 1;
        const H = Math.ceil(b.h / h) + 1;
        const T = new Float32Array(W * H);
        const Z = new Float32Array(W * H); // raw depth, for the far cut
        const K = new Float32Array(W * H);
        const ns = 1 / 30; // wobble scale, per mm
        for (let j = 0; j < H; j++) {
            const y = Math.min(b.y + b.h, b.y + j * h);
            for (let i = 0; i < W; i++) {
                const x = Math.min(b.x + b.w, b.x + i * h);
                const id = i + j * W;
                Z[id] = depthAt(x, y, M.data);
                K[id] = D(x, y);
                T[id] = (1 - P.tone) * depthAt(x, y) + P.tone * K[id];
            }
        }
        // Soften so the lines follow forms, not the photo's or the model's grain.
        Ripple.blur(T, W, H, Math.round(P.soften / h));
        for (let j = 0; j < H; j++)
            for (let i = 0; i < W; i++) {
                const x = b.x + i * h,
                    y = b.y + j * h;
                T[i + j * W] =
                    P.levels * T[i + j * W] +
                    P.wobble * 0.9 * (N(x * ns, y * ns, 7.3) + 0.5 * N(x * ns * 2.7, y * ns * 2.7, 1.9));
            }
        const raw = Ripple.trace(T, W, H);
        // Where the ground is steep (a jaw line, an edge against the background) the levels
        // crowd into a blot. Keep only every k-th level there, so no two sit closer than gap.
        const G = new Uint8Array(W * H);
        for (let j = 0; j < H; j++)
            for (let i = 0; i < W; i++) {
                const gx = T[Math.min(W - 1, i + 1) + j * W] - T[Math.max(0, i - 1) + j * W];
                const gy = T[i + Math.min(H - 1, j + 1) * W] - T[i + Math.max(0, j - 1) * W];
                G[i + j * W] = Math.min(255, Math.ceil((Math.hypot(gx, gy) / (2 * h)) * P.gap));
            }

        const at = (A, q) => A[Math.min(W - 1, Math.round(q[0])) + Math.min(H - 1, Math.round(q[1])) * W];
        const out = [];
        for (const l of raw) {
            const level = Math.round(at(T, l[(l.length / 2) | 0]));
            const index = P.index > 0 && level % P.index === 0;
            let cur = [];
            const flush = () => {
                if (cur.length > 1 && polyLength(cur) >= P.min) {
                    cur.pen = 0;
                    out.push(cur);
                    if (index) {
                        // A second, slightly different pass, like going over the line again by hand.
                        const twice = cur.map((q) => [
                            q[0] + 0.25 * N(q[0] * 0.15, q[1] * 0.15, 11),
                            q[1] + 0.25 * N(q[0] * 0.15, q[1] * 0.15, 23)
                        ]);
                        twice.pen = 1;
                        out.push(twice);
                    }
                }
                cur = [];
            };
            for (const q of Ripple.chaikin(l)) {
                const k = at(G, q);
                if (at(Z, q) < P.far || at(K, q) < P.skip || (k > 1 && level % k)) {
                    flush();
                    continue;
                }
                cur.push([b.x + q[0] * h, b.y + q[1] * h]);
            }
            flush();
        }
        return out;
    }

    const GENERATOR = {
        name: 'Depth contours',
        img: true,
        layers: LAYERS,
        needsDepth: true,
        f: draw,
        p: [
            [
                'res',
                'Depth detail',
                'select',
                [
                    ['364', 'Fast'],
                    ['518', 'Standard'],
                    ['742', 'Fine (slower)']
                ],
                null,
                '518'
            ],
            ['levels', 'Levels', 8, 150, 1, 45],
            ['even', 'Even out the spacing', 0, 1, 0.01, 0.6],
            ['tone', 'Light shapes the lines', 0, 1, 0.01, 0.3],
            ['soften', 'Soften (mm)', 0, 8, 0.1, 1.2],
            ['wobble', 'Wobble', 0, 1, 0.01, 0.35],
            ['gap', 'Closest lines (mm)', 0, 3, 0.05, 0.6],
            ['index', 'Index line every', 0, 10, 1, 5],
            ['far', 'Leave far background blank', 0, 0.8, 0.01, 0.15],
            ['skip', 'Leave lights blank', 0, 0.6, 0.01, 0],
            ['min', 'Drop strokes under (mm)', 0, 10, 0.5, 4]
        ]
    };

    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.depth = GENERATOR;

    return { draw: draw, GENERATOR: GENERATOR };
})();

if (typeof module !== 'undefined') module.exports = Depth;
