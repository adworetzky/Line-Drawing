/**
 * Mosaic — a Photo style that cuts the photo into pieces (Voronoi cells or triangles)
 * and draws each piece in its own style: hatching at its own angle, stippled dots or
 * contour rings that echo the piece's outline. Every style follows the photo's tone,
 * so the picture still reads through the patchwork.
 *
 * Each style is its own layer, so "Split between pens: By layer" gives every style
 * its own pen. All pieces are convex, which keeps the clipping and insets simple.
 *
 * Registered as the photo generator `mosaic` in Patterns (load after patterns.js).
 */
const Mosaic = (function () {
    'use strict';

    const LAYERS = ['Hatch', 'Stipple', 'Contour', 'Outlines'];
    const MIXES = { all: [0, 1, 2], lines: [0, 2], hatch: [0] };

    // Keep the part of convex polygon P where nx*x + ny*y <= c (one Sutherland-Hodgman pass).
    function clipHalf(P, nx, ny, c) {
        const out = [];
        for (let i = 0; i < P.length; i++) {
            const a = P[i],
                b = P[(i + 1) % P.length];
            const da = nx * a[0] + ny * a[1] - c,
                db = nx * b[0] + ny * b[1] - c;
            if (da <= 0) out.push(a);
            if (da * db < 0) {
                const t = da / (da - db);
                out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
        }
        return out;
    }

    function centroid(P) {
        let x = 0,
            y = 0;
        for (const p of P) {
            x += p[0];
            y += p[1];
        }
        return [x / P.length, y / P.length];
    }

    function area(P) {
        let s = 0;
        for (let i = 0; i < P.length; i++) {
            const a = P[i],
                b = P[(i + 1) % P.length];
            s += a[0] * b[1] - b[0] * a[1];
        }
        return Math.abs(s) / 2;
    }

    // Shrink convex polygon P by d mm on every side (empty array when nothing is left).
    function inset(P, d) {
        if (d <= 0) return P;
        const c = centroid(P);
        let Q = P;
        for (let i = 0; i < P.length && Q.length > 2; i++) {
            const a = P[i],
                b = P[(i + 1) % P.length];
            let nx = b[1] - a[1],
                ny = a[0] - b[0];
            const len = Math.hypot(nx, ny);
            if (len < 1e-9) continue;
            nx /= len;
            ny /= len;
            if (nx * (c[0] - a[0]) + ny * (c[1] - a[1]) > 0) {
                nx = -nx;
                ny = -ny;
            }
            Q = clipHalf(Q, nx, ny, nx * a[0] + ny * a[1] - d);
        }
        return Q.length > 2 ? Q : [];
    }

    function inside(P, x, y) {
        let sign = 0;
        for (let i = 0; i < P.length; i++) {
            const a = P[i],
                b = P[(i + 1) % P.length];
            const s = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
            if (s !== 0) {
                if (sign && Math.sign(s) !== sign) return false;
                sign = Math.sign(s);
            }
        }
        return true;
    }

    // How busy the photo is around (x, y): tone change over ~2 mm, 0..1.
    function busy(D, x, y) {
        const h = 2;
        return Math.min(
            1,
            (Math.abs(D(x + h, y) - D(x - h, y)) + Math.abs(D(x, y + h) - D(x, y - h))) * 3
        );
    }

    // Seeds by best-candidate sampling: evenly spread, closer together where the photo is busy.
    function seeds(n, b, r, D, detail) {
        const pts = [];
        for (let i = 0; i < n; i++) {
            let best = null,
                bs = -1;
            for (let k = 0; k < 10; k++) {
                const x = b.x + r() * b.w,
                    y = b.y + r() * b.h;
                let md = Infinity;
                for (const p of pts) md = Math.min(md, (p[0] - x) ** 2 + (p[1] - y) ** 2);
                const s = md * (1 - detail + detail * (0.15 + busy(D, x, y)) * 4);
                if (s > bs) {
                    bs = s;
                    best = [x, y];
                }
            }
            pts.push(best);
        }
        return pts;
    }

    function voronoi(n, b, r, D, detail) {
        const S = seeds(n, b, r, D, detail);
        const box = [
            [b.x, b.y],
            [b.x + b.w, b.y],
            [b.x + b.w, b.y + b.h],
            [b.x, b.y + b.h]
        ];
        return S.map(function (s) {
            let P = box;
            for (const q of S) {
                if (q === s || P.length < 3) continue;
                const nx = q[0] - s[0],
                    ny = q[1] - s[1];
                P = clipHalf(P, nx, ny, (nx * (q[0] + s[0]) + ny * (q[1] + s[1])) / 2);
            }
            return P;
        }).filter((P) => P.length > 2);
    }

    // Jittered grid split into triangles; busy triangles are split into four, twice at most.
    function triangles(n, b, r, D, detail) {
        const cols = Math.max(1, Math.round(Math.sqrt(((n / 2) * b.w) / b.h))),
            rows = Math.max(1, Math.round(n / 2 / cols)),
            cw = b.w / cols,
            ch = b.h / rows,
            G = [];
        for (let j = 0; j <= rows; j++) {
            const row = [];
            for (let i = 0; i <= cols; i++) {
                const jx = i > 0 && i < cols ? (r() - 0.5) * 0.7 * cw : 0,
                    jy = j > 0 && j < rows ? (r() - 0.5) * 0.7 * ch : 0;
                row.push([b.x + i * cw + jx, b.y + j * ch + jy]);
            }
            G.push(row);
        }
        const out = [];
        function add(T, depth) {
            const c = centroid(T);
            if (depth < 2 && detail > 0 && busy(D, c[0], c[1]) > 1 - detail * 0.85) {
                const m = (a, b2) => [(a[0] + b2[0]) / 2, (a[1] + b2[1]) / 2];
                const ab = m(T[0], T[1]),
                    bc = m(T[1], T[2]),
                    ca = m(T[2], T[0]);
                add([T[0], ab, ca], depth + 1);
                add([ab, T[1], bc], depth + 1);
                add([ca, bc, T[2]], depth + 1);
                add([ab, bc, ca], depth + 1);
            } else out.push(T);
        }
        for (let j = 0; j < rows; j++)
            for (let i = 0; i < cols; i++) {
                const a = G[j][i],
                    b2 = G[j][i + 1],
                    c = G[j + 1][i + 1],
                    d = G[j + 1][i];
                if (r() < 0.5) {
                    add([a, b2, c], 0);
                    add([a, c, d], 0);
                } else {
                    add([a, b2, d], 0);
                    add([b2, c, d], 0);
                }
            }
        return out;
    }

    // Keep the parts of polyline L that are darker than thr, sampled every ~0.4 mm.
    function toneMask(L, thr, D, out, layer) {
        keepRuns(L, (x, y) => D(x, y) > thr, out, layer);
    }

    // Keep the parts of polyline L where ok(x, y), sampled every ~0.4 mm.
    function keepRuns(L, ok, out, layer) {
        let cur = null;
        const flush = function () {
            if (cur && cur.length > 1) {
                cur.pen = layer;
                out.push(cur);
            }
            cur = null;
        };
        for (let i = 0; i < L.length - 1; i++) {
            const a = L[i],
                b = L[i + 1],
                n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.4));
            for (let k = i === 0 ? 0 : 1; k <= n; k++) {
                const x = a[0] + ((b[0] - a[0]) * k) / n,
                    y = a[1] + ((b[1] - a[1]) * k) / n;
                if (ok(x, y)) {
                    if (!cur) cur = [];
                    cur.push([x, y]);
                } else flush();
            }
        }
        flush();
    }

    // Parallel lines across convex polygon P at angle th, spacing s.
    function hatchLines(P, th, s) {
        const ux = Math.cos(th),
            uy = Math.sin(th),
            vx = -uy,
            vy = ux;
        let lo = Infinity,
            hi = -Infinity;
        for (const p of P) {
            const t = p[0] * vx + p[1] * vy;
            lo = Math.min(lo, t);
            hi = Math.max(hi, t);
        }
        const L = [];
        for (let t = lo + s / 2; t < hi; t += s) {
            // Where the line t*v + λu crosses the polygon's edges.
            let a = Infinity,
                b = -Infinity;
            for (let i = 0; i < P.length; i++) {
                const p = P[i],
                    q = P[(i + 1) % P.length];
                const dp = p[0] * vx + p[1] * vy - t,
                    dq = q[0] * vx + q[1] * vy - t;
                if ((dp <= 0 && dq >= 0) || (dp >= 0 && dq <= 0)) {
                    const f = dp === dq ? 0 : dp / (dp - dq),
                        x = p[0] + (q[0] - p[0]) * f,
                        y = p[1] + (q[1] - p[1]) * f,
                        l = x * ux + y * uy;
                    a = Math.min(a, l);
                    b = Math.max(b, l);
                }
            }
            if (b - a > 0.05)
                L.push([
                    [t * vx + a * ux, t * vy + a * uy],
                    [t * vx + b * ux, t * vy + b * uy]
                ]);
        }
        return L;
    }

    // Follow the form hatching (LineRender.formHatching) inside one piece: the piece's
    // bounding box is sampled into a 0.25 mm tone grid, then strokes are clipped to the piece.
    const U = 0.25;
    function formHatch(shape, th, s, lvl, D, out) {
        let x0 = Infinity,
            y0 = Infinity,
            x1 = -Infinity,
            y1 = -Infinity;
        for (const q of shape) {
            x0 = Math.min(x0, q[0]);
            y0 = Math.min(y0, q[1]);
            x1 = Math.max(x1, q[0]);
            y1 = Math.max(y1, q[1]);
        }
        // Two pixels of margin, since formHatching keeps one pixel off its box edge.
        x0 -= 2 * U;
        y0 -= 2 * U;
        const w = Math.ceil((x1 - x0) / U) + 4,
            h = Math.ceil((y1 - y0) / U) + 4,
            g = new Float32Array(w * h);
        for (let j = 0; j < h; j++)
            for (let i = 0; i < w; i++)
                g[j * w + i] = 255 * (1 - D(x0 + (i + 0.5) * U, y0 + (j + 0.5) * U));
        const passes = [
            [0, 0.1],
            [Math.PI / 2, 0.4],
            [Math.PI / 4, 0.7]
        ].map((p) => ({ angle: th + p[0], thresh: 255 * (1 - lvl(p[1])) }));
        const strokes = LineRender.formHatching(
            { w, h, g },
            { x: 0, y: 0, w, h },
            passes,
            s / U,
            th,
            1
        );
        for (const st of strokes)
            keepRuns(
                st.pts.map((p) => [x0 + p[0] * U, y0 + p[1] * U]),
                (x, y) => inside(shape, x, y),
                out,
                0
            );
    }

    function closed(P) {
        return P.concat([P[0]]);
    }

    function draw(P, b, r, N, D) {
        const s = P.spacing,
            skip = P.skip,
            lvl = (f) => skip + (1 - skip) * f,
            styles = MIXES[P.mix] || MIXES.all,
            cells =
                P.cells === 'tri'
                    ? triangles(P.count, b, r, D, P.detail)
                    : voronoi(P.count, b, r, D, P.detail),
            out = [];
        for (const cell of cells) {
            const style = styles[Math.floor(r() * styles.length)];
            const shape = inset(cell, P.gap / 2);
            if (!shape.length) continue;
            if (P.outline) {
                const o = closed(shape);
                o.pen = 3;
                out.push(o);
            }
            if (area(shape) < s * s) continue;
            if (style === 0) {
                // Hatch: one direction in the mids, a cross direction in the darks, a third in the deepest.
                const th = r() * Math.PI;
                if (P.form && typeof LineRender !== 'undefined' && LineRender.formHatching)
                    formHatch(shape, th, s, lvl, D, out);
                else
                    [
                        [0, 0.1],
                        [Math.PI / 2, 0.4],
                        [Math.PI / 4, 0.7]
                    ].forEach(function (h) {
                        for (const l of hatchLines(shape, th + h[0], s))
                            toneMask(l, lvl(h[1]), D, out, 0);
                    });
            } else if (style === 1) {
                // Stipple: a jittered grid of tiny circles, kept more often where it's darker.
                const p = s * 0.75,
                    dot = 0.15;
                let x0 = Infinity,
                    y0 = Infinity,
                    x1 = -Infinity,
                    y1 = -Infinity;
                for (const q of shape) {
                    x0 = Math.min(x0, q[0]);
                    y0 = Math.min(y0, q[1]);
                    x1 = Math.max(x1, q[0]);
                    y1 = Math.max(y1, q[1]);
                }
                for (let y = y0; y < y1; y += p)
                    for (let x = x0; x < x1; x += p) {
                        const cx = x + r() * p,
                            cy = y + r() * p;
                        if (!inside(shape, cx, cy)) continue;
                        const d = (D(cx, cy) - skip) / (1 - skip);
                        if (d <= 0 || r() > d ** 1.5) continue;
                        const c = [];
                        for (let k = 0; k <= 6; k++) {
                            const a = (k / 6) * Math.PI * 2;
                            c.push([cx + Math.cos(a) * dot, cy + Math.sin(a) * dot]);
                        }
                        c.pen = 1;
                        out.push(c);
                    }
            } else {
                // Contour: rings that echo the piece's outline, every other ring only in the darks.
                for (let k = 1; ; k++) {
                    const ring = inset(shape, (k * s) / 2);
                    if (!ring.length || area(ring) < 0.5) break;
                    toneMask(closed(ring), lvl(k % 2 ? 0.1 : 0.45), D, out, 2);
                }
            }
        }
        lastCells = cells.length;
        return out;
    }

    let lastCells = 0;

    const GENERATOR = {
        name: 'Mosaic',
        img: true,
        seeded: true,
        layers: LAYERS,
        f: draw,
        p: [
            [
                'cells',
                'Pieces',
                'select',
                [
                    ['voronoi', 'Voronoi cells'],
                    ['tri', 'Triangles']
                ],
                null,
                'voronoi'
            ],
            [
                'mix',
                'Styles',
                'select',
                [
                    ['all', 'Hatch, stipple and contour'],
                    ['lines', 'Hatch and contour'],
                    ['hatch', 'Hatch only, mixed angles']
                ],
                null,
                'all'
            ],
            ['form', 'Hatch follows the form', 0, 1, 1, 1],
            ['count', 'Number of pieces', 8, 400, 1, 100],
            ['detail', 'Smaller pieces at details', 0, 1, 0.01, 0.6],
            ['spacing', 'Line spacing (mm)', 0.4, 4, 0.05, 1],
            ['skip', 'Leave lights blank', 0, 0.6, 0.01, 0.15],
            ['gap', 'Gap between pieces (mm)', 0, 4, 0.1, 1],
            ['outline', 'Outline each piece', 0, 1, 1, 1]
        ]
    };

    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.mosaic = GENERATOR;

    return { draw: draw, inset: inset, clipHalf: clipHalf, area: area, stats: () => lastCells };
})();

if (typeof module !== 'undefined') module.exports = Mosaic;
