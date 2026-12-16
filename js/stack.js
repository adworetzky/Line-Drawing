/**
 * Layer stacking with hidden lines: a pattern sits behind the photo drawing, and the
 * pattern's lines are cut away wherever the figure is, so the figure reads as solid
 * (the idea behind the vpype "occult" plugin, done on a mask instead of filled shapes).
 *
 * The figure is a mask on a grid over the sheet, s cells per mm, in the same shape as
 * Decor's text masks so Decor.outline can trace it. It comes from either:
 *   - the photo's own cut-out (the transparent background left by Remove background), or
 *   - the drawing's footprint: its lines thickened until gaps close, holes filled, then
 *     thinned back.
 * All sizes are in mm.
 */
const Stack = (function () {
    'use strict';

    // Cells per mm: fine enough for a clean edge, small enough to stay quick.
    function cellsPerMm(pageW, pageH) {
        return Math.max(2, Math.min(8, 2400 / Math.max(pageW, pageH)));
    }

    function newCanvas(W, H) {
        const c = document.createElement('canvas');
        c.width = W;
        c.height = H;
        return c;
    }

    /**
     * Chamfer (3-4) distance, in cells, from every cell to the nearest cell where
     * grid is set (on = true) or unset (on = false). Values are 3x the distance.
     */
    function distance(grid, W, H, on) {
        const INF = 1e9;
        const d = new Float32Array(W * H);
        for (let i = 0; i < W * H; i++) d[i] = grid[i] > 127 === on ? 0 : INF;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = x + y * W;
                let v = d[i];
                if (v === 0) continue;
                if (x > 0) v = Math.min(v, d[i - 1] + 3);
                if (y > 0) {
                    v = Math.min(v, d[i - W] + 3);
                    if (x > 0) v = Math.min(v, d[i - W - 1] + 4);
                    if (x < W - 1) v = Math.min(v, d[i - W + 1] + 4);
                }
                d[i] = v;
            }
        }
        for (let y = H - 1; y >= 0; y--) {
            for (let x = W - 1; x >= 0; x--) {
                const i = x + y * W;
                let v = d[i];
                if (v === 0) continue;
                if (x < W - 1) v = Math.min(v, d[i + 1] + 3);
                if (y < H - 1) {
                    v = Math.min(v, d[i + W] + 3);
                    if (x < W - 1) v = Math.min(v, d[i + W + 1] + 4);
                    if (x > 0) v = Math.min(v, d[i + W - 1] + 4);
                }
                d[i] = v;
            }
        }
        return d;
    }

    // Grow (mm > 0) or shrink (mm < 0) the set cells by a distance.
    function grow(grid, W, H, s, mm) {
        if (!mm) return grid;
        const r = Math.abs(mm) * s * 3;
        const out = new Uint8Array(W * H);
        if (mm > 0) {
            const d = distance(grid, W, H, true);
            for (let i = 0; i < W * H; i++) out[i] = d[i] <= r ? 255 : 0;
        } else {
            const d = distance(grid, W, H, false);
            for (let i = 0; i < W * H; i++) out[i] = d[i] > r ? 255 : 0;
        }
        return out;
    }

    // Set every cell that the outside can't reach (holes inside the shape).
    function fillHoles(grid, W, H) {
        const outside = new Uint8Array(W * H);
        const stack = [];
        function seed(x, y) {
            const i = x + y * W;
            if (grid[i] > 127 || outside[i]) return;
            outside[i] = 1;
            stack.push(i);
        }
        for (let x = 0; x < W; x++) {
            seed(x, 0);
            seed(x, H - 1);
        }
        for (let y = 0; y < H; y++) {
            seed(0, y);
            seed(W - 1, y);
        }
        while (stack.length) {
            const i = stack.pop();
            const x = i % W;
            const y = (i - x) / W;
            if (x > 0) seed(x - 1, y);
            if (x < W - 1) seed(x + 1, y);
            if (y > 0) seed(x, y - 1);
            if (y < H - 1) seed(x, y + 1);
        }
        const out = new Uint8Array(W * H);
        for (let i = 0; i < W * H; i++) out[i] = outside[i] ? 0 : 255;
        return out;
    }

    // Wrap a grid as a mask: grid is the figure, cutGrid the figure plus its gap.
    function wrap(grid, cutGrid, W, H, s) {
        let x0 = W;
        let y0 = H;
        let x1 = -1;
        let y1 = -1;
        let count = 0;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                if (cutGrid[x + y * W] > 127) {
                    count++;
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                    if (y < y0) y0 = y;
                    if (y > y1) y1 = y;
                }
            }
        }
        if (x1 < 0) return null;
        function at(g, xm, ym) {
            const u = Math.floor(xm * s);
            const v = Math.floor(ym * s);
            if (u < 0 || v < 0 || u >= W || v >= H) return false;
            return g[u + v * W] > 127;
        }
        return {
            s: s,
            W: W,
            H: H,
            grid: grid,
            cutGrid: cutGrid,
            coverage: count / (W * H),
            bounds: { x: x0 / s, y: y0 / s, w: (x1 - x0 + 1) / s, h: (y1 - y0 + 1) / s },
            inside: function (xm, ym) {
                return at(grid, xm, ym);
            },
            cut: function (xm, ym) {
                return at(cutGrid, xm, ym);
            }
        };
    }

    /**
     * Mask from the photo's transparency. place is where the photo sits and clip the
     * part of the sheet it may cover, both {x, y, w, h} in mm. Returns null when the
     * photo has no real cut-out (under 0.5% of it see-through).
     */
    function fromCutout(img, place, clip, pageW, pageH, gapMm) {
        const s = cellsPerMm(pageW, pageH);
        const W = Math.ceil(pageW * s);
        const H = Math.ceil(pageH * s);
        const c = newCanvas(W, H);
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.save();
        ctx.beginPath();
        ctx.rect(clip.x * s, clip.y * s, clip.w * s, clip.h * s);
        ctx.clip();
        ctx.drawImage(img, place.x * s, place.y * s, place.w * s, place.h * s);
        ctx.restore();
        const a = ctx.getImageData(0, 0, W, H).data;
        const grid = new Uint8Array(W * H);
        // Only count see-through cells inside the photo itself, not around it.
        const ix0 = Math.max(0, Math.floor(Math.max(place.x, clip.x) * s));
        const iy0 = Math.max(0, Math.floor(Math.max(place.y, clip.y) * s));
        const ix1 = Math.min(W, Math.ceil(Math.min(place.x + place.w, clip.x + clip.w) * s));
        const iy1 = Math.min(H, Math.ceil(Math.min(place.y + place.h, clip.y + clip.h) * s));
        let clear = 0;
        let total = 0;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = x + y * W;
                const on = a[i * 4 + 3] > 127;
                grid[i] = on ? 255 : 0;
                if (x >= ix0 && x < ix1 && y >= iy0 && y < iy1) {
                    total++;
                    if (!on) clear++;
                }
            }
        }
        if (!total || clear / total < 0.005) return null;
        return wrap(grid, grow(grid, W, H, s, gapMm), W, H, s);
    }

    /**
     * Mask from the drawing itself: paths (paper.js, canvas px with k px per mm) are
     * thickened by closeMm so nearby lines merge, holes are filled, and the shape is
     * thinned back by the same amount.
     */
    function fromDrawing(paths, k, pageW, pageH, closeMm, gapMm) {
        const s = cellsPerMm(pageW, pageH);
        const W = Math.ceil(pageW * s);
        const H = Math.ceil(pageH * s);
        const c = newCanvas(W, H);
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.strokeStyle = '#000';
        ctx.fillStyle = '#000';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(1, 2 * closeMm * s);
        const f = s / k;
        let any = false;
        paths.forEach(function (p) {
            const segs = p.segments;
            if (!segs || !segs.length) return;
            ctx.beginPath();
            ctx.moveTo(segs[0].point.x * f, segs[0].point.y * f);
            for (let i = 1; i < segs.length; i++)
                ctx.lineTo(segs[i].point.x * f, segs[i].point.y * f);
            if (p.closed) ctx.closePath();
            if (segs.length === 1) ctx.lineTo(segs[0].point.x * f + 0.01, segs[0].point.y * f);
            ctx.stroke();
            any = true;
        });
        if (!any) return null;
        const a = ctx.getImageData(0, 0, W, H).data;
        let grid = new Uint8Array(W * H);
        for (let i = 0; i < W * H; i++) grid[i] = a[i * 4 + 3] > 127 ? 255 : 0;
        grid = fillHoles(grid, W, H);
        grid = grow(grid, W, H, s, -closeMm);
        // Thinning can leave pinholes where lines were sparse; fill them again.
        grid = fillHoles(grid, W, H);
        return wrap(grid, grow(grid, W, H, s, gapMm), W, H, s);
    }

    /**
     * Cut polylines (mm) where they enter the mask; keep what is outside it. Ends are
     * moved onto the mask's edge, so the cut lines stop cleanly at the figure.
     * minLenMm drops leftovers shorter than that. Returns new polylines (pen kept).
     */
    function hide(lines, mask, simplify, minLenMm) {
        const step = 0.5 / mask.s;
        const minLen = minLenMm == null ? 0.3 : minLenMm;
        const b = mask.bounds;
        const out = [];
        function edge(a, c) {
            // a is outside, c inside (or the other way): find the crossing between them.
            const aIn = mask.cut(a[0], a[1]);
            let lo = a;
            let hi = c;
            for (let i = 0; i < 7; i++) {
                const m = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
                if (mask.cut(m[0], m[1]) === aIn) lo = m;
                else hi = m;
            }
            return aIn ? hi : lo;
        }
        function keep(run, pen) {
            let len = 0;
            for (let i = 1; i < run.length; i++)
                len += Math.hypot(run[i][0] - run[i - 1][0], run[i][1] - run[i - 1][1]);
            if (len < minLen || run.length < 2) return;
            const r = simplify ? simplify(run, 0.02) : run;
            r.pen = pen;
            out.push(r);
        }
        lines.forEach(function (l) {
            if (l.length < 2) return;
            // Skip lines that never come near the figure.
            let lx0 = 1e9;
            let ly0 = 1e9;
            let lx1 = -1e9;
            let ly1 = -1e9;
            for (const q of l) {
                if (q[0] < lx0) lx0 = q[0];
                if (q[0] > lx1) lx1 = q[0];
                if (q[1] < ly0) ly0 = q[1];
                if (q[1] > ly1) ly1 = q[1];
            }
            if (lx1 < b.x || ly1 < b.y || lx0 > b.x + b.w || ly0 > b.y + b.h) {
                out.push(l);
                return;
            }
            let run = null;
            let prev = l[0];
            let prevIn = mask.cut(prev[0], prev[1]);
            if (!prevIn) run = [prev];
            let cutAny = prevIn;
            for (let i = 1; i < l.length; i++) {
                const a = l[i - 1];
                const c = l[i];
                const d = Math.hypot(c[0] - a[0], c[1] - a[1]);
                const n = Math.max(1, Math.ceil(d / step));
                for (let j = 1; j <= n; j++) {
                    const t = j / n;
                    const q = j === n ? c : [a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t];
                    const qIn = mask.cut(q[0], q[1]);
                    if (qIn !== prevIn) {
                        cutAny = true;
                        const e = edge(prev, q);
                        if (qIn) {
                            run.push(e);
                            keep(run, l.pen);
                            run = null;
                        } else {
                            run = [e];
                        }
                    }
                    // Only the line's own corners are kept; the in-between samples
                    // just find the crossings.
                    if (!qIn && j === n) run.push(q);
                    prev = q;
                    prevIn = qIn;
                }
            }
            if (!cutAny) {
                out.push(l);
                return;
            }
            if (run) keep(run, l.pen);
        });
        return out;
    }

    return {
        fromCutout: fromCutout,
        fromDrawing: fromDrawing,
        hide: hide,
        // For tests.
        _grow: grow,
        _fillHoles: fillHoles,
        _wrap: wrap
    };
})();

/* global module */
if (typeof module !== 'undefined') module.exports = Stack;
