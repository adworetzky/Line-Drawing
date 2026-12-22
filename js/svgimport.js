/**
 * Bring your own SVG: lettering, a logo or a drawing laid over the plot. Its stroked
 * lines plot as they are, its filled shapes are hatched (and outlined), and the drawing
 * underneath can be hidden inside its shapes, like the vpype "occult" plugin.
 * Works in mm; paper.js reads the file.
 */
const SvgImport = (function () {
    'use strict';

    const DROP_TAGS = ['script', 'foreignobject', 'iframe', 'object', 'embed', 'image', 'audio', 'video', 'canvas'];

    /**
     * Read SVG text into a paper item, not inserted. Throws with a plain message if the
     * file isn't an SVG. paper.js puts the file in the page for a moment to read its
     * styles, so anything that could run or load from it is taken out first.
     */
    function parse(text) {
        const doc = new DOMParser().parseFromString(String(text || ''), 'image/svg+xml');
        const root = doc.documentElement;
        if (!root || root.nodeName.toLowerCase() !== 'svg' || doc.getElementsByTagName('parsererror').length)
            throw new Error('This file is not an SVG that can be read.');
        Array.prototype.slice.call(root.querySelectorAll('*')).forEach(function (el) {
            if (DROP_TAGS.indexOf(el.nodeName.toLowerCase()) >= 0) {
                el.remove();
                return;
            }
            if (el.nodeName.toLowerCase() === 'style') el.textContent = el.textContent.replace(/@import[^;]*;?/gi, '');
        });
        [root].concat(Array.prototype.slice.call(root.querySelectorAll('*'))).forEach(function (el) {
            Array.prototype.slice.call(el.attributes).forEach(function (a) {
                const n = a.name.toLowerCase();
                const isLink = n === 'href' || n === 'xlink:href';
                if (n.indexOf('on') === 0 || (isLink && a.value.trim()[0] !== '#')) el.removeAttribute(a.name);
            });
        });
        const item = paper.project.importSVG(root, { insert: false, expandShapes: true });
        if (!item) throw new Error('Nothing in this SVG could be read.');
        return item;
    }

    // Bake every transform into the geometry, top down, so paths are in the file's units.
    function bake(item) {
        item.applyMatrix = true;
        (item.children || []).forEach(bake);
    }

    function visibleColor(c, item) {
        if (!c) return null;
        let a = c.alpha == null ? 1 : c.alpha;
        for (let p = item; p; p = p.parent) a *= p.opacity == null ? 1 : p.opacity;
        if (a < 0.05) return null;
        const g = c.gray != null ? c.gray : 0.299 * c.red + 0.587 * c.green + 0.114 * c.blue;
        return { paper: g > 0.92 }; // near-white reads as the paper: it hides lines but isn't drawn
    }

    // The shapes worth drawing: paths and compound paths, with their stroke and fill.
    function leaves(item) {
        const out = { shapes: [], text: 0 };
        (function walk(it, hidden) {
            hidden = hidden || it.visible === false;
            if (it.clipMask || hidden) return;
            if (it instanceof paper.PointText) {
                out.text++;
                return;
            }
            if (it instanceof paper.Shape) it = it.toPath(false);
            if (it instanceof paper.Path || it instanceof paper.CompoundPath) {
                const fill = visibleColor(it.fillColor, it);
                const stroke = it.strokeWidth > 0 ? visibleColor(it.strokeColor, it) : null;
                if (fill || stroke) out.shapes.push({ path: it, fill: fill, stroke: stroke });
                return;
            }
            (it.children || []).forEach(function (c) {
                walk(c, hidden);
            });
        })(item, false);
        return out;
    }

    // A path's outline as polylines (one per sub-path), curves flattened.
    function polylines(path, tol) {
        const c = path.clone({ insert: false });
        c.flatten(tol);
        const subs = c instanceof paper.CompoundPath ? c.children : [c];
        return subs
            .map(function (p) {
                const pts = p.segments.map(function (s) {
                    return [s.point.x, s.point.y];
                });
                if (p.closed && pts.length > 2) pts.push(pts[0].slice());
                return pts;
            })
            .filter(function (l) {
                return l.length > 1;
            });
    }

    /**
     * Parallel lines at angle (degrees), spacing s, inside closed rings. evenOdd picks
     * the fill rule; otherwise nonzero winding, so holes in letters stay open.
     */
    function hatch(rings, angle, s, evenOdd) {
        const th = (angle * Math.PI) / 180;
        const c = Math.cos(th);
        const n = Math.sin(th);
        // Turn the shape so the hatch runs along x, then turn the lines back.
        const rot = function (q) {
            return [q[0] * c + q[1] * n, -q[0] * n + q[1] * c];
        };
        const back = function (x, y) {
            return [x * c - y * n, x * n + y * c];
        };
        const edges = [];
        let lo = Infinity;
        let hi = -Infinity;
        rings.forEach(function (r) {
            const R = r.map(rot);
            for (let i = 0; i < R.length; i++) {
                const a = R[i];
                const b = R[(i + 1) % R.length];
                lo = Math.min(lo, a[1]);
                hi = Math.max(hi, a[1]);
                if (a[1] !== b[1]) edges.push([a, b]);
            }
        });
        const out = [];
        let flip = false;
        for (let y = lo + s / 2; y < hi; y += s) {
            const xs = [];
            edges.forEach(function (e) {
                const a = e[0];
                const b = e[1];
                if (y < Math.min(a[1], b[1]) || y >= Math.max(a[1], b[1])) return;
                xs.push([a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]), b[1] > a[1] ? 1 : -1]);
            });
            xs.sort(function (p, q) {
                return p[0] - q[0];
            });
            const row = [];
            let w = 0;
            for (let i = 0; i < xs.length - 1; i++) {
                w += evenOdd ? 1 : xs[i][1];
                const inside = evenOdd ? w % 2 === 1 : w !== 0;
                if (inside && xs[i + 1][0] - xs[i][0] > 0.2) row.push([back(xs[i][0], y), back(xs[i + 1][0], y)]);
            }
            // Go back and forth, so the pen travels less.
            if (flip)
                row.reverse().forEach(function (l) {
                    l.reverse();
                });
            flip = !flip;
            row.forEach(function (l) {
                out.push(l);
            });
        }
        return out;
    }

    /**
     * Place the SVG on the page and turn it into plot lines and a mask.
     * o: {size (% of the drawing area), x, y (% across it), rot, gap (mm), fills
     * ('hatch-outline' | 'hatch' | 'outline'), spacing (mm), angle, hide}; box is the
     * drawing area in mm; penMm the pen width. Returns {lines, mask, text} or null.
     */
    function build(item, o, box, pageW, pageH, penMm) {
        const work = item.clone({ insert: false });
        bake(work);
        const found = leaves(work);
        if (!found.shapes.length) return { lines: [], mask: null, text: found.text };
        let bounds = null;
        found.shapes.forEach(function (sh) {
            const b = sh.path.bounds;
            bounds = bounds ? bounds.unite(b) : b;
        });
        const bw = Math.max(bounds.width, 1e-6);
        const bh = Math.max(bounds.height, 1e-6);
        const f = (o.size / 100) * Math.min(box.w / bw, box.h / bh);
        const m = new paper.Matrix()
            .translate(box.x + (o.x / 100) * box.w, box.y + (o.y / 100) * box.h)
            .rotate(o.rot)
            .scale(f)
            .translate(-bounds.center.x, -bounds.center.y);

        const lines = [];
        const s = Math.max(2, Math.min(8, 2400 / Math.max(pageW, pageH))); // cells per mm
        const W = Math.ceil(pageW * s);
        const H = Math.ceil(pageH * s);
        const cv = document.createElement('canvas');
        cv.width = W;
        cv.height = H;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.setTransform(s, 0, 0, s, 0, 0);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';

        found.shapes.forEach(function (sh) {
            const p = sh.path.clone({ insert: false });
            p.transform(m);
            const rings = polylines(p, 0.05);
            const evenOdd = sh.path.fillRule === 'evenodd';
            const p2d = new Path2D(p.pathData);
            if (sh.fill) {
                ctx.fill(p2d, evenOdd ? 'evenodd' : 'nonzero');
                if (!sh.fill.paper) {
                    if (o.fills !== 'hatch') rings.forEach(function (r) {
                        lines.push(r);
                    });
                    if (o.fills !== 'outline')
                        hatch(rings, o.angle, o.spacing, evenOdd).forEach(function (l) {
                            lines.push(l);
                        });
                }
            }
            if (sh.stroke) {
                ctx.lineWidth = Math.max(penMm, sh.path.strokeWidth * f);
                ctx.stroke(p2d);
                if (!sh.stroke.paper && !(sh.fill && !sh.fill.paper && o.fills !== 'hatch'))
                    rings.forEach(function (r) {
                        lines.push(r);
                    });
            }
        });

        let mask = null;
        if (o.hide) {
            const a = ctx.getImageData(0, 0, W, H).data;
            const g = new Uint8Array(W * H);
            for (let i = 0; i < W * H; i++) g[i] = a[i * 4 + 3];
            mask = Stack._wrap(g, Stack._grow(g, W, H, s, o.gap), W, H, s);
        }
        return { lines: lines, mask: mask, text: found.text };
    }

    return { parse: parse, build: build, hatch: hatch };
})();

/* global module */
if (typeof module !== 'undefined') module.exports = SvgImport;
