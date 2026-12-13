/**
 * Things laid over a finished drawing: text knocked out of the lines (PlotMaker's text
 * layer), an outline of those letters, and a small hand-lettered label in the margin.
 * Works on paper.js paths in canvas pixels; sizes are given in mm with k px per mm.
 */
const Decor = (function () {
    'use strict';

    const loaded = {};
    // Fonts come from Google Fonts in index.html; wait for the one in use.
    function loadFont(family) {
        if (!family || !document.fonts || !document.fonts.load) return Promise.resolve();
        if (loaded[family]) return loaded[family];
        loaded[family] = Promise.race([
            document.fonts.load('400 120px "' + family + '"', 'PLOT'),
            new Promise(function (r) {
                setTimeout(r, 4000);
            })
        ]).catch(function () {});
        return loaded[family];
    }

    /**
     * Draw the text into a mask covering the page. o: {text, font, size (% of box width),
     * x, y (% across the box), rot (degrees), lead, gap (mm)}; box in mm.
     * Returns {inside(xmm, ymm), cut(xmm, ymm), grid, s, bounds} or null for no text.
     */
    function makeMask(o, box, pageW, pageH) {
        const lines = String(o.text || '')
            .split(/\r?\n/)
            .map(function (l) {
                return l.trim();
            })
            .filter(function (l, i, a) {
                return l || (i > 0 && i < a.length - 1);
            });
        if (!lines.length) return null;
        const s = Math.max(2, Math.min(10, 2400 / Math.max(pageW, pageH))); // px per mm
        const W = Math.ceil(pageW * s);
        const H = Math.ceil(pageH * s);
        const fontPx = Math.max(4, (o.size / 100) * box.w * s);
        const family = '"' + o.font + '", Inter, sans-serif';
        const weight = o.font === 'Inter' ? '800 ' : o.font === 'Space Mono' ? '700 ' : '400 ';

        function paint(gapMm) {
            const cv = document.createElement('canvas');
            cv.width = W;
            cv.height = H;
            const ctx = cv.getContext('2d', { willReadFrequently: true });
            ctx.font = weight + fontPx + 'px ' + family;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            ctx.fillStyle = '#000';
            ctx.strokeStyle = '#000';
            ctx.lineJoin = 'round';
            ctx.lineWidth = 2 * gapMm * s;
            // Measure the cap height so the block is centred on the letters, not the em box.
            const m = ctx.measureText('H');
            const cap = m.actualBoundingBoxAscent || fontPx * 0.7;
            const step = fontPx * o.lead;
            const total = cap + step * (lines.length - 1);
            ctx.translate((box.x + (o.x / 100) * box.w) * s, (box.y + (o.y / 100) * box.h) * s);
            ctx.rotate((o.rot * Math.PI) / 180);
            lines.forEach(function (l, i) {
                const y = -total / 2 + cap + i * step;
                ctx.fillText(l, 0, y);
                if (gapMm > 0) ctx.strokeText(l, 0, y);
            });
            const a = ctx.getImageData(0, 0, W, H).data;
            const g = new Uint8Array(W * H);
            for (let i = 0; i < W * H; i++) g[i] = a[i * 4 + 3];
            return g;
        }

        const plain = paint(0);
        const cutGrid = o.gap > 0 ? paint(o.gap) : plain;
        let x0 = W;
        let y0 = H;
        let x1 = -1;
        let y1 = -1;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                if (cutGrid[x + y * W] > 127) {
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
            grid: plain,
            bounds: { x: x0 / s, y: y0 / s, w: (x1 - x0 + 1) / s, h: (y1 - y0 + 1) / s },
            inside: function (xm, ym) {
                return at(plain, xm, ym);
            },
            cut: function (xm, ym) {
                return at(cutGrid, xm, ym);
            }
        };
    }

    // Points along a path, about stepPx apart, with curves flattened.
    function densePoints(path, stepPx) {
        const c = path.clone({ insert: false });
        if (
            c.curves.some(function (cu) {
                return cu.hasHandles();
            })
        )
            c.flatten(Math.max(0.05, stepPx * 0.25));
        const segs = c.segments;
        const pts = [];
        for (let i = 0; i < segs.length; i++) {
            const a = segs[i].point;
            const b = i + 1 < segs.length ? segs[i + 1].point : c.closed ? segs[0].point : null;
            pts.push([a.x, a.y]);
            if (!b) continue;
            const d = Math.hypot(b.x - a.x, b.y - a.y);
            const n = Math.floor(d / stepPx);
            for (let j = 1; j < n; j++) {
                const t = j / n;
                pts.push([a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t]);
            }
        }
        if (c.closed && segs.length) pts.push([segs[0].point.x, segs[0].point.y]);
        return pts;
    }

    /**
     * Cut every path in groups where it crosses the letters. keepInside: keep only the
     * parts inside them instead. Paths keep their style and data. Returns how many
     * paths were cut.
     */
    function knockout(groups, mask, k, keepInside, simplify) {
        const b = mask.bounds;
        const bounds = new paper.Rectangle(b.x * k, b.y * k, b.w * k, b.h * k);
        const step = Math.max(0.5, (k / mask.s) * 0.75);
        const minLen = 0.3 * k;
        let cut = 0;
        groups.forEach(function (g) {
            g.children.slice().forEach(function (p) {
                if (!p.segments || p.data.decor) return;
                if (!p.bounds.intersects(bounds)) {
                    if (keepInside) p.remove();
                    return;
                }
                const pts = densePoints(p, step);
                const runs = [];
                let run = null;
                for (const q of pts) {
                    const hit = mask.cut(q[0] / k, q[1] / k);
                    if (hit === !!keepInside) {
                        if (!run) run = [];
                        run.push(q);
                    } else if (run) {
                        runs.push(run);
                        run = null;
                    }
                }
                if (run) runs.push(run);
                if (runs.length === 1 && runs[0].length === pts.length) return;
                // A closed path cut once: its two ends are one piece.
                if (
                    p.closed &&
                    runs.length > 1 &&
                    runs[0][0] === pts[0] &&
                    runs[runs.length - 1][runs[runs.length - 1].length - 1] === pts[pts.length - 1]
                ) {
                    runs[0] = runs.pop().concat(runs[0].slice(1));
                }
                const made = [];
                runs.forEach(function (r) {
                    let len = 0;
                    for (let i = 1; i < r.length; i++)
                        len += Math.hypot(r[i][0] - r[i - 1][0], r[i][1] - r[i - 1][1]);
                    if (len < minLen) return;
                    const segs = simplify ? simplify(r, 0.02 * k) : r;
                    const np = new paper.Path({ segments: segs, insert: false });
                    np.style = p.style;
                    np.data = Object.assign({}, p.data);
                    made.push(np);
                });
                if (made.length) p.parent.insertChildren(p.index, made);
                p.remove();
                cut++;
            });
        });
        return cut;
    }

    /**
     * The letters' outlines as polylines in mm (marching squares on the mask).
     */
    function outline(mask) {
        const W = mask.W;
        const H = mask.H;
        const g = mask.grid;
        const s = mask.s;
        const v = function (x, y) {
            if (x < 0 || y < 0 || x >= W || y >= H) return 0;
            return g[x + y * W];
        };
        const T = 127.5;
        const b = mask.bounds;
        const bx0 = Math.max(-1, Math.floor(b.x * s) - 2);
        const by0 = Math.max(-1, Math.floor(b.y * s) - 2);
        const bx1 = Math.min(W, Math.ceil((b.x + b.w) * s) + 2);
        const by1 = Math.min(H, Math.ceil((b.y + b.h) * s) + 2);
        // Edge points are keyed by the cell edge they sit on, so pieces chain up.
        const pt = {};
        function edgePoint(key, ax, ay, bx, by) {
            if (pt[key]) return key;
            const va = v(ax, ay);
            const vb = v(bx, by);
            const t = va === vb ? 0.5 : (T - va) / (vb - va);
            pt[key] = [(ax + (bx - ax) * t + 0.5) / s, (ay + (by - ay) * t + 0.5) / s];
            return key;
        }
        const next = {};
        const prev = {};
        function link(a, c) {
            next[a] = c;
            prev[c] = a;
        }
        for (let y = by0; y < by1; y++) {
            for (let x = bx0; x < bx1; x++) {
                const tl = v(x, y) > T ? 1 : 0;
                const tr = v(x + 1, y) > T ? 1 : 0;
                const br = v(x + 1, y + 1) > T ? 1 : 0;
                const bl = v(x, y + 1) > T ? 1 : 0;
                const c = tl * 8 + tr * 4 + br * 2 + bl;
                if (c === 0 || c === 15) continue;
                const top = function () {
                    return edgePoint('h' + x + ',' + y, x, y, x + 1, y);
                };
                const bot = function () {
                    return edgePoint('h' + x + ',' + (y + 1), x, y + 1, x + 1, y + 1);
                };
                const lef = function () {
                    return edgePoint('v' + x + ',' + y, x, y, x, y + 1);
                };
                const rig = function () {
                    return edgePoint('v' + (x + 1) + ',' + y, x + 1, y, x + 1, y + 1);
                };
                // Walk with the inside on the right.
                switch (c) {
                    case 1:
                        link(bot(), lef());
                        break;
                    case 2:
                        link(rig(), bot());
                        break;
                    case 3:
                        link(rig(), lef());
                        break;
                    case 4:
                        link(top(), rig());
                        break;
                    case 5:
                        link(top(), lef());
                        link(bot(), rig());
                        break;
                    case 6:
                        link(top(), bot());
                        break;
                    case 7:
                        link(top(), lef());
                        break;
                    case 8:
                        link(lef(), top());
                        break;
                    case 9:
                        link(bot(), top());
                        break;
                    case 10:
                        link(lef(), bot());
                        link(rig(), top());
                        break;
                    case 11:
                        link(rig(), top());
                        break;
                    case 12:
                        link(lef(), rig());
                        break;
                    case 13:
                        link(bot(), rig());
                        break;
                    case 14:
                        link(lef(), bot());
                        break;
                }
            }
        }
        const seen = {};
        const out = [];
        Object.keys(next).forEach(function (start) {
            if (seen[start]) return;
            // Go back to the start of an open chain, if this is one.
            let s0 = start;
            while (prev[s0] && prev[s0] !== start && !seen[prev[s0]]) s0 = prev[s0];
            const line = [];
            let cur = s0;
            while (cur && !seen[cur]) {
                seen[cur] = true;
                line.push(pt[cur]);
                cur = next[cur];
            }
            if (cur === s0) line.push(pt[s0]);
            if (line.length > 2) out.push(line);
        });
        return out;
    }

    return { loadFont: loadFont, makeMask: makeMask, knockout: knockout, outline: outline };
})();
