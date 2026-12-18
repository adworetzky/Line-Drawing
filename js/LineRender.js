/**
 * LineRender — Processing pipeline for image → contour → line drawing.
 *
 * Pipeline (all modes): extract point arrays → split at the image/margin border →
 * simplify → order for the plotter (nearest neighbour, reversing open paths and
 * rotating closed ones) → build Paper.js paths → smooth.
 *
 * Working on plain point arrays until the very end keeps everything fast and
 * avoids Paper.js boolean operations, which were the source of stray border lines.
 */
const LineRender = (function () {
    'use strict';

    // ── Small geometry helpers ──

    function contentRectOf(options) {
        var c = options.inputCanvas;
        var r = options.contentRect;
        if (r && r.w > 0 && r.h > 0) return r;
        var m = (options.margin || 0) * (options.dpi || 96);
        return { x: m, y: m, w: c.width - 2 * m, h: c.height - 2 * m };
    }

    function dist2(a, b) {
        var dx = a[0] - b[0];
        var dy = a[1] - b[1];
        return dx * dx + dy * dy;
    }

    function polyLength(pts, closed) {
        var len = 0;
        for (var i = 1; i < pts.length; i++) len += Math.sqrt(dist2(pts[i - 1], pts[i]));
        if (closed && pts.length > 2) len += Math.sqrt(dist2(pts[pts.length - 1], pts[0]));
        return len;
    }

    function polyArea(pts) {
        var a = 0;
        for (var i = 0, n = pts.length; i < n; i++) {
            var p = pts[i];
            var q = pts[(i + 1) % n];
            a += p[0] * q[1] - q[0] * p[1];
        }
        return Math.abs(a) / 2;
    }

    /**
     * Split a contour wherever it touches (or leaves) the content rectangle.
     * Threshold contours of a photo always run along the image edge; those
     * segments are an artifact of the frame, not part of the drawing.
     * Returns [{ pts, closed }].
     */
    function splitAtBorder(pts, rect, closed, tol) {
        tol = tol === undefined ? 1.5 : tol;
        var x0 = rect.x + tol;
        var y0 = rect.y + tol;
        var x1 = rect.x + rect.w - tol;
        var y1 = rect.y + rect.h - tol;
        var n = pts.length;
        var inside = new Array(n);
        var firstOut = -1;
        for (var i = 0; i < n; i++) {
            var p = pts[i];
            inside[i] = p[0] > x0 && p[0] < x1 && p[1] > y0 && p[1] < y1;
            if (!inside[i] && firstOut < 0) firstOut = i;
        }
        if (firstOut < 0) return [{ pts: pts, closed: closed }];

        var runs = [];
        var run = [];
        // For closed contours start right after an outside point so runs don't wrap.
        var start = closed ? firstOut : 0;
        for (var k = 0; k < n; k++) {
            var idx = (start + k) % n;
            if (inside[idx]) {
                run.push(pts[idx]);
            } else {
                if (run.length >= 2) runs.push({ pts: run, closed: false });
                run = [];
            }
        }
        if (run.length >= 2) runs.push({ pts: run, closed: false });
        return runs;
    }

    /**
     * Canny edges are one pixel wide, so findContours walks each edge out and
     * back. Collapse those thin loops to a single open stroke so the plotter
     * doesn't draw every edge twice.
     */
    function collapseThinLoop(pts) {
        if (pts.length < 4) return { pts: pts, closed: false };
        var per = polyLength(pts, true);
        var area = polyArea(pts);
        // Average "width" of the loop = 2·area / perimeter. Under ~1.5 px it is a retraced line.
        if (per === 0 || (2 * area) / per > 1.5) return { pts: pts, closed: true };
        var a = 0;
        var best = -1;
        for (var i = 0; i < pts.length; i++) {
            var d = dist2(pts[0], pts[i]);
            if (d > best) {
                best = d;
                a = i;
            }
        }
        var b = a;
        best = -1;
        for (var j = 0; j < pts.length; j++) {
            var d2 = dist2(pts[a], pts[j]);
            if (d2 > best) {
                best = d2;
                b = j;
            }
        }
        var out = [];
        var n = pts.length;
        for (var k = a; ; k = (k + 1) % n) {
            out.push(pts[k]);
            if (k === b) break;
        }
        return { pts: out, closed: false };
    }

    // ── Simplification ──

    function triangleArea(p1, p2, p3) {
        return Math.abs((p2[0] - p1[0]) * (p3[1] - p1[1]) - (p3[0] - p1[0]) * (p2[1] - p1[1])) / 2;
    }

    /** Visvalingam-Whyatt: removes points that contribute the least area. */
    function simplifyVisvalingam(points, tolerance) {
        if (points.length <= 3) return points.slice();
        var minArea = tolerance * tolerance;
        var pts = points.slice();
        // Bounded passes keep this O(n·passes) instead of O(n²) on long contours.
        for (var pass = 0; pass < 12 && pts.length > 3; pass++) {
            var keep = [pts[0]];
            var removed = false;
            for (var i = 1; i < pts.length - 1; i++) {
                if (!removed && triangleArea(keep[keep.length - 1], pts[i], pts[i + 1]) < minArea) {
                    removed = true;
                    continue;
                }
                removed = false;
                keep.push(pts[i]);
            }
            keep.push(pts[pts.length - 1]);
            if (keep.length === pts.length) break;
            pts = keep;
        }
        return pts;
    }

    /** Radial distance: drops points closer than the tolerance to the last kept point. */
    function simplifyRadial(points, tolerance) {
        if (points.length <= 2) return points.slice();
        var sqTol = tolerance * tolerance;
        var result = [points[0]];
        var prev = points[0];
        for (var i = 1; i < points.length; i++) {
            if (dist2(points[i], prev) > sqTol) {
                result.push(points[i]);
                prev = points[i];
            }
        }
        if (result[result.length - 1] !== points[points.length - 1]) {
            result.push(points[points.length - 1]);
        }
        return result;
    }

    function simplifyPoints(points, method, tolerance) {
        if (method === 'none' || !(tolerance > 0) || points.length < 3) return points;
        switch (method) {
            case 'visvalingam':
                return simplifyVisvalingam(points, tolerance);
            case 'radial':
                return simplifyRadial(points, tolerance);
            case 'rdp':
            default:
                return typeof simplify === 'function' ? simplify(points, tolerance, true) : points;
        }
    }

    // ── Plotter ordering ──

    /**
     * Greedy nearest-neighbour ordering. Open strokes may be reversed and closed
     * loops are rotated to start at the vertex nearest the pen, which is where
     * most of the saving comes from. Uses a coarse grid so it stays fast with
     * thousands of strokes.
     */
    function orderStrokes(strokes, startPt) {
        var n = strokes.length;
        if (n < 2) return strokes;
        var minX = Infinity,
            minY = Infinity,
            maxX = -Infinity,
            maxY = -Infinity;
        strokes.forEach(function (s) {
            var a = s.pts[0];
            if (a[0] < minX) minX = a[0];
            if (a[1] < minY) minY = a[1];
            if (a[0] > maxX) maxX = a[0];
            if (a[1] > maxY) maxY = a[1];
        });
        var cell = Math.max(8, Math.sqrt(((maxX - minX + 1) * (maxY - minY + 1)) / n) * 2);
        var gw = Math.ceil((maxX - minX + 1) / cell) + 1;
        var gh = Math.ceil((maxY - minY + 1) / cell) + 1;
        var grid = new Array(gw * gh);
        var cellOf = function (p) {
            var cx = Math.max(0, Math.min(gw - 1, Math.floor((p[0] - minX) / cell)));
            var cy = Math.max(0, Math.min(gh - 1, Math.floor((p[1] - minY) / cell)));
            return [cx, cy];
        };
        // Index every stroke by its candidate entry points (both ends, or a few loop vertices).
        var entries = [];
        strokes.forEach(function (s, si) {
            var cand;
            if (s.closed) {
                var step = Math.max(1, Math.floor(s.pts.length / 8));
                cand = [];
                for (var i = 0; i < s.pts.length; i += step) cand.push(i);
            } else {
                cand = [0, s.pts.length - 1];
            }
            cand.forEach(function (pi) {
                var c = cellOf(s.pts[pi]);
                var key = c[0] + c[1] * gw;
                (grid[key] || (grid[key] = [])).push(entries.length);
                entries.push({ s: si, i: pi });
            });
        });

        var used = new Uint8Array(n);
        var out = [];
        var cur = startPt || [0, 0];
        for (var count = 0; count < n; count++) {
            var c0 = cellOf(cur);
            var best = -1;
            var bestD = Infinity;
            var maxRing = Math.max(gw, gh);
            for (var ring = 0; ring <= maxRing; ring++) {
                for (var gy = c0[1] - ring; gy <= c0[1] + ring; gy++) {
                    if (gy < 0 || gy >= gh) continue;
                    for (var gx = c0[0] - ring; gx <= c0[0] + ring; gx++) {
                        if (gx < 0 || gx >= gw) continue;
                        if (Math.max(Math.abs(gx - c0[0]), Math.abs(gy - c0[1])) !== ring) continue;
                        var list = grid[gx + gy * gw];
                        if (!list) continue;
                        for (var li = list.length - 1; li >= 0; li--) {
                            var e = entries[list[li]];
                            if (used[e.s]) {
                                list[li] = list[list.length - 1];
                                list.pop();
                                continue;
                            }
                            var d = dist2(cur, strokes[e.s].pts[e.i]);
                            if (d < bestD) {
                                bestD = d;
                                best = list[li];
                            }
                        }
                    }
                }
                if (best >= 0 && bestD <= ring * cell * (ring * cell)) break;
            }
            if (best < 0) break;
            var en = entries[best];
            var st = strokes[en.s];
            used[en.s] = 1;
            var pts = st.pts;
            if (st.closed) {
                if (en.i > 0) pts = pts.slice(en.i).concat(pts.slice(0, en.i));
            } else if (en.i !== 0) {
                pts = pts.slice().reverse();
            }
            var placed = { pts: pts, closed: st.closed, w: st.w };
            out.push(placed);
            cur = st.closed ? pts[0] : pts[pts.length - 1];
        }
        return out;
    }

    // ── Paper.js output ──

    /**
     * The tension slider runs -1…1. Paper's catmull-rom and geometric factors
     * are only meaningful in 0…1; negative values make huge overshooting
     * spikes, which is what caused the long stray lines in earlier versions.
     */
    function smoothFactor(tension) {
        var t = typeof tension === 'number' && isFinite(tension) ? tension : 0;
        return Math.max(0, Math.min(1, (t + 1) / 2));
    }

    function buildGroup(name, strokes, style) {
        var group = new paper.Group();
        group.name = name;
        var points = 0;
        strokes.forEach(function (s) {
            if (s.pts.length < 2) return;
            var path = new paper.Path({
                segments: s.pts,
                closed: !!s.closed && s.pts.length > 2,
                insert: false
            });
            if (style.smoothType && style.smoothType !== 'none' && s.pts.length > 2) {
                if (style.smoothType === 'continuous') path.smooth({ type: 'continuous' });
                else path.smooth({ type: style.smoothType, factor: smoothFactor(style.tension) });
            }
            group.addChild(path);
            points += s.pts.length;
        });
        group.strokeColor = style.strokeColor;
        group.strokeWidth = style.strokeWidth;
        group.strokeScaling = true;
        group.strokeCap = 'round';
        group.strokeJoin = 'round';
        group.fillColor = null;
        return { group: group, paths: group.children.length, points: points };
    }

    // ── Contour extraction ──

    function blurKernel(dpi) {
        var k = Math.round(((dpi || 96) / 96) * 3);
        if (k % 2 === 0) k += 1;
        return Math.max(3, Math.min(9, k));
    }

    function prepareGray(inputCanvas, dpi) {
        var src = cv.imread(inputCanvas);
        var gray = new cv.Mat();
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY, 0);
        src.delete();
        // A light blur removes pixel noise that otherwise becomes hundreds of tiny loops.
        var k = blurKernel(dpi);
        cv.GaussianBlur(gray, gray, new cv.Size(k, k), 0, 0, cv.BORDER_REPLICATE);
        return gray;
    }

    function readContours(binary, minLen) {
        var contours = new cv.MatVector();
        var hierarchy = new cv.Mat();
        cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
        var result = [];
        for (var j = 0; j < contours.size(); j++) {
            var ci = contours.get(j);
            var d = ci.data32S;
            var pts = [];
            for (var k = 0; k < d.length; k += 2) pts.push([d[k] + 0.5, d[k + 1] + 0.5]);
            ci.delete();
            if (pts.length >= 2 && polyLength(pts, true) >= minLen) result.push(pts);
        }
        contours.delete();
        hierarchy.delete();
        return result;
    }

    /** Binarize a blurred grayscale Mat and return raw contour point arrays. */
    function extractContoursFromGray(gray, mode, threshValue, threshHigh, minLen) {
        var dst = new cv.Mat();
        if (mode === 'canny') {
            // Low slider sets detail; the upper hysteresis bound follows it (3:1 is the usual Canny ratio).
            var lo = Math.max(1, threshValue);
            cv.Canny(gray, dst, lo, Math.max(lo + 1, Math.min(threshHigh, lo * 3)), 3, false);
        } else if (mode === 'adaptive') {
            var block = Math.max(3, Math.round(Math.min(gray.cols, gray.rows) / 40)) | 1;
            cv.adaptiveThreshold(
                gray,
                dst,
                255,
                cv.ADAPTIVE_THRESH_GAUSSIAN_C,
                cv.THRESH_BINARY,
                block,
                threshValue / 25
            );
        } else {
            cv.threshold(gray, dst, threshValue, 255, cv.THRESH_BINARY);
        }
        var res = readContours(dst, minLen);
        dst.delete();
        return res;
    }

    /** Back-compat helper: contours from an RGBA Mat at one threshold. */
    function extractContours(src, threshValue, minPoints, edgeMethod) {
        var gray = new cv.Mat();
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY, 0);
        var res = extractContoursFromGray(
            gray,
            edgeMethod,
            threshValue,
            threshValue * 2,
            minPoints * 2
        );
        gray.delete();
        return res;
    }

    var _gpuTempCanvas = null;
    function extractContoursGPU(imageData, minPoints) {
        if (!_gpuTempCanvas) _gpuTempCanvas = document.createElement('canvas');
        _gpuTempCanvas.width = imageData.width;
        _gpuTempCanvas.height = imageData.height;
        _gpuTempCanvas.getContext('2d', { willReadFrequently: true }).putImageData(imageData, 0, 0);
        var src = cv.imread(_gpuTempCanvas);
        var gray = new cv.Mat();
        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY, 0);
        src.delete();
        var res = readContours(gray, minPoints * 2);
        gray.delete();
        return res;
    }

    function buildThresholds(low, high, levels) {
        var arr = [];
        if (high < low) {
            var t = low;
            low = high;
            high = t;
        }
        var inc = (high - low) / (levels + 1);
        for (var i = 0; i < levels; i++) arr.push(low + inc * (i + 1));
        if (levels === 1) arr[0] = (low + high) / 2;
        return arr;
    }

    function getGrayData(inputCanvas) {
        var w = inputCanvas.width;
        var h = inputCanvas.height;
        var px = inputCanvas
            .getContext('2d', { willReadFrequently: true })
            .getImageData(0, 0, w, h).data;
        var g = new Uint8Array(w * h);
        for (var i = 0, j = 0; i < px.length; i += 4, j++) {
            g[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
        }
        return { w: w, h: h, g: g };
    }

    // ── Hatching ──

    function generateHatching(gd, rect, opts) {
        var scale = (opts.dpi || 96) / 96;
        var spacing = Math.max(1, (opts.hatchSpacing || 8) * scale);
        var baseAngle = ((opts.hatchAngle || 45) * Math.PI) / 180;
        var type = opts.hatchType || 'cross';
        var maxBright = opts.hatchBrightness || 170;
        var stepSize = Math.max(1, scale);
        var minRun = spacing * 0.5;

        var passes;
        if (type === 'parallel') {
            passes = [{ angle: baseAngle, thresh: maxBright }];
        } else if (type === 'cross') {
            passes = [
                { angle: baseAngle, thresh: maxBright },
                { angle: baseAngle + Math.PI / 2, thresh: maxBright * 0.6 }
            ];
        } else {
            passes = [
                { angle: baseAngle, thresh: maxBright },
                { angle: baseAngle + Math.PI / 3, thresh: maxBright * 0.55 },
                { angle: baseAngle + (2 * Math.PI) / 3, thresh: maxBright * 0.3 }
            ];
        }

        if (opts.hatchFollow) return formHatching(gd, rect, passes, spacing, baseAngle, scale);

        var x0 = rect.x + 1,
            y0 = rect.y + 1,
            x1 = rect.x + rect.w - 1,
            y1 = rect.y + rect.h - 1;
        var cx = rect.x + rect.w / 2;
        var cy = rect.y + rect.h / 2;
        var R = Math.sqrt(rect.w * rect.w + rect.h * rect.h) / 2;
        var strokes = [];

        passes.forEach(function (pass) {
            var ux = Math.cos(pass.angle);
            var uy = Math.sin(pass.angle);
            for (var off = -R; off <= R; off += spacing) {
                var start = null;
                var end = null;
                for (var t = -R; t <= R; t += stepSize) {
                    var px = cx - uy * off + ux * t;
                    var py = cy + ux * off + uy * t;
                    var ok =
                        px > x0 &&
                        px < x1 &&
                        py > y0 &&
                        py < y1 &&
                        gd.g[(py | 0) * gd.w + (px | 0)] < pass.thresh;
                    if (ok) {
                        if (!start) start = [px, py];
                        end = [px, py];
                    } else if (start) {
                        if (Math.sqrt(dist2(start, end)) >= minRun)
                            strokes.push({ pts: [start, end], closed: false });
                        start = end = null;
                    }
                }
                if (start && Math.sqrt(dist2(start, end)) >= minRun)
                    strokes.push({ pts: [start, end], closed: false });
            }
        });
        return strokes;
    }

    // 3-pass box blur (close to a Gaussian) of a w*h float grid; sigma in cells.
    function blurGrid(a, w, h, sigma) {
        var r = Math.max(1, Math.round(sigma));
        var tmp = new Float32Array(a.length);
        var inv = 1 / (2 * r + 1);
        for (var k = 0; k < 3; k++) {
            for (var y = 0; y < h; y++) {
                for (var x = 0; x < w; x++) {
                    var acc = 0;
                    for (var i = -r; i <= r; i++)
                        acc += a[y * w + Math.min(w - 1, Math.max(0, x + i))];
                    tmp[y * w + x] = acc * inv;
                }
            }
            for (var y2 = 0; y2 < h; y2++) {
                for (var x2 = 0; x2 < w; x2++) {
                    var acc2 = 0;
                    for (var j = -r; j <= r; j++)
                        acc2 += tmp[Math.min(h - 1, Math.max(0, y2 + j)) * w + x2];
                    a[y2 * w + x2] = acc2 * inv;
                }
            }
        }
        return a;
    }

    /**
     * Hatching that follows the form: each pass draws evenly spaced streamlines
     * along the photo's smoothed edge direction (a structure tensor), turned by the
     * pass's offset, so lines curve around a face instead of running straight.
     * The Angle slider sets the direction where the photo is flat.
     */
    function formHatching(gd, rect, passes, spacing, baseAngle, scale) {
        // Coarse grid of tone, about three cells per line gap.
        var cell = Math.max(2, Math.round(spacing / 3));
        var GW = Math.ceil(rect.w / cell),
            GH = Math.ceil(rect.h / cell);
        var tone = new Float32Array(GW * GH);
        var cnt = new Float32Array(GW * GH);
        var rx1 = Math.min(gd.w, rect.x + rect.w),
            ry1 = Math.min(gd.h, rect.y + rect.h);
        // The box can start on a fraction of a pixel (margins are in mm), so step whole pixels.
        for (var y = Math.max(0, Math.ceil(rect.y)); y < ry1; y++) {
            var gy = ((y - rect.y) / cell) | 0;
            for (var x = Math.max(0, Math.ceil(rect.x)); x < rx1; x++) {
                var k = gy * GW + (((x - rect.x) / cell) | 0);
                tone[k] += gd.g[y * gd.w + x];
                cnt[k]++;
            }
        }
        for (var i = 0; i < tone.length; i++) tone[i] = cnt[i] ? tone[i] / cnt[i] : 255;
        blurGrid(tone, GW, GH, 1);

        // Structure tensor, plus a small pull toward the Angle slider for flat areas.
        var Jxx = new Float32Array(GW * GH),
            Jxy = new Float32Array(GW * GH),
            Jyy = new Float32Array(GW * GH);
        var sum = 0;
        for (var y3 = 0; y3 < GH; y3++) {
            for (var x3 = 0; x3 < GW; x3++) {
                var k3 = y3 * GW + x3;
                var ax =
                    tone[y3 * GW + Math.min(GW - 1, x3 + 1)] - tone[y3 * GW + Math.max(0, x3 - 1)];
                var ay =
                    tone[Math.min(GH - 1, y3 + 1) * GW + x3] - tone[Math.max(0, y3 - 1) * GW + x3];
                Jxx[k3] = ax * ax;
                Jxy[k3] = ax * ay;
                Jyy[k3] = ay * ay;
                sum += ax * ax + ay * ay;
            }
        }
        // The flat-area pull is a gradient at right angles to the slider's direction.
        var reg = (0.05 * sum) / (GW * GH) + 1e-6;
        var nx0 = -Math.sin(baseAngle),
            ny0 = Math.cos(baseAngle);
        for (var q = 0; q < Jxx.length; q++) {
            Jxx[q] += reg * nx0 * nx0;
            Jxy[q] += reg * nx0 * ny0;
            Jyy[q] += reg * ny0 * ny0;
        }
        var sig = (spacing * 2.5) / cell;
        blurGrid(Jxx, GW, GH, sig);
        blurGrid(Jxy, GW, GH, sig);
        blurGrid(Jyy, GW, GH, sig);

        // Angle of the edge direction (across the gradient) at a pixel.
        function edgeAngle(px, py) {
            var u = Math.min(GW - 1.001, Math.max(0, (px - rect.x) / cell - 0.5));
            var v = Math.min(GH - 1.001, Math.max(0, (py - rect.y) / cell - 0.5));
            var i0 = u | 0,
                j0 = v | 0,
                fu = u - i0,
                fv = v - j0,
                kk = j0 * GW + i0;
            function bil(A) {
                return (
                    (A[kk] * (1 - fu) + A[kk + 1] * fu) * (1 - fv) +
                    (A[kk + GW] * (1 - fu) + A[kk + GW + 1] * fu) * fv
                );
            }
            return 0.5 * Math.atan2(2 * bil(Jxy), bil(Jxx) - bil(Jyy)) + Math.PI / 2;
        }

        var x0 = rect.x + 1,
            y0 = rect.y + 1,
            x1 = rect.x + rect.w - 1,
            y1 = rect.y + rect.h - 1;
        var step = Math.max(1, spacing * 0.3);
        var minLen = spacing * 1.5;
        var turnCos = Math.cos(Math.PI / 4);
        var maxSteps = Math.ceil((rect.w + rect.h) / step);
        var strokes = [];

        passes.forEach(function (pass) {
            var off = pass.angle - baseAngle;
            // Points already drawn in this pass, bucketed by one line gap.
            var BW = Math.ceil(rect.w / spacing) + 1,
                BH = Math.ceil(rect.h / spacing) + 1;
            var buckets = new Array(BW * BH);
            function near(px, py, d) {
                var bx = ((px - rect.x) / spacing) | 0,
                    by = ((py - rect.y) / spacing) | 0,
                    d2 = d * d;
                for (var j = by - 1; j <= by + 1; j++) {
                    if (j < 0 || j >= BH) continue;
                    for (var ii = bx - 1; ii <= bx + 1; ii++) {
                        if (ii < 0 || ii >= BW) continue;
                        var b = buckets[j * BW + ii];
                        if (!b) continue;
                        for (var m = 0; m < b.length; m += 2) {
                            var dx = b[m] - px,
                                dy = b[m + 1] - py;
                            if (dx * dx + dy * dy < d2) return true;
                        }
                    }
                }
                return false;
            }
            function dark(px, py) {
                return (
                    px > x0 &&
                    px < x1 &&
                    py > y0 &&
                    py < y1 &&
                    gd.g[(py | 0) * gd.w + (px | 0)] < pass.thresh
                );
            }
            function trace(px, py, dx, dy) {
                var pts = [];
                for (var s = 0; s < maxSteps; s++) {
                    var a = edgeAngle(px, py) + off;
                    var tx = Math.cos(a),
                        ty = Math.sin(a);
                    var dot = tx * dx + ty * dy;
                    if (dot < 0) {
                        tx = -tx;
                        ty = -ty;
                        dot = -dot;
                    }
                    // Lift the pen at a sharp turn (a knot in the field).
                    if (s > 0 && dot < turnCos) break;
                    px += tx * step;
                    py += ty * step;
                    if (!dark(px, py) || near(px, py, spacing * 0.5)) break;
                    pts.push([px, py]);
                    dx = tx;
                    dy = ty;
                }
                return pts;
            }

            // Seeds on a half-gap grid, darkest first, so the darks get the long lines.
            var seeds = [];
            var half = spacing / 2;
            for (var sy = y0 + half / 2; sy < y1; sy += half) {
                for (var sx = x0 + half / 2; sx < x1; sx += half) {
                    if (dark(sx, sy)) seeds.push([gd.g[(sy | 0) * gd.w + (sx | 0)], sx, sy]);
                }
            }
            seeds.sort(function (a, b) {
                return a[0] - b[0];
            });
            seeds.forEach(function (sd) {
                if (near(sd[1], sd[2], spacing)) return;
                var a = edgeAngle(sd[1], sd[2]) + off;
                var fwd = trace(sd[1], sd[2], Math.cos(a), Math.sin(a));
                var back = trace(sd[1], sd[2], -Math.cos(a), -Math.sin(a));
                var pts = back.reverse().concat([[sd[1], sd[2]]], fwd);
                if (polyLength(pts, false) < minLen) return;
                pts.forEach(function (p) {
                    var bi =
                        (((p[1] - rect.y) / spacing) | 0) * BW + (((p[0] - rect.x) / spacing) | 0);
                    (buckets[bi] || (buckets[bi] = [])).push(p[0], p[1]);
                });
                strokes.push({ pts: simplifyPoints(pts, 'rdp', 0.3 * scale), closed: false });
            });
        });
        return strokes;
    }

    // ── Main line renderer ──

    /**
     * Renders contour levels (one Paper group per level) plus optional hatching.
     * Resolves { groups[], totalPaths, totalPoints, renderTimeMs }. Any error
     * rejects the promise so the UI can recover instead of locking up.
     */
    function render(options) {
        return new Promise(function (resolve, reject) {
            var t0 = performance.now();
            var inputCanvas = options.inputCanvas;
            var rect = contentRectOf(options);
            var dpi = options.dpi || 96;
            var method = options.edgeMethod || 'threshold';
            var minLen = Math.max(2, options.minPoints || 3) * 2 * (dpi / 96);
            var style = {
                strokeColor: options.strokeColor || '#000000',
                strokeWidth: options.strokeWidth || 1,
                smoothType: options.smoothType,
                tension: options.tension
            };
            var onProgress = options.onProgress || function () {};

            var levels;
            if (method === 'threshold') {
                levels = buildThresholds(
                    options.threshLow,
                    options.threshHigh,
                    Math.max(1, options.levels | 0)
                );
            } else {
                // Canny and adaptive produce one edge map; stacking levels only drew the same edges repeatedly.
                levels = [Math.min(options.threshLow, options.threshHigh)];
            }

            var useGPU = !!options.useGPU && method === 'threshold' && GPUProcessor.available;
            var gray = null;
            var gpuTex = null;
            var allGroups = [];
            var totalPaths = 0;
            var totalPoints = 0;
            var pen = [rect.x, rect.y];

            function cleanup() {
                if (gray) {
                    gray.delete();
                    gray = null;
                }
                if (gpuTex) {
                    GPUProcessor.deleteTexture(gpuTex);
                    gpuTex = null;
                }
            }

            function fail(err) {
                cleanup();
                reject(err);
            }

            try {
                paper.project.activeLayer.removeChildren();
                if (useGPU) gpuTex = GPUProcessor.uploadSourceTexture(inputCanvas);
                if (!useGPU || !gpuTex) {
                    useGPU = false;
                    gray = prepareGray(inputCanvas, dpi);
                }
            } catch (e) {
                fail(e);
                return;
            }

            function processLevel(idx) {
                try {
                    if (idx >= levels.length) {
                        finalize();
                        return;
                    }
                    onProgress(Math.round(((idx + 1) / levels.length) * 80));
                    var tv = levels[idx];
                    var raw;
                    if (useGPU) {
                        var id = GPUProcessor.thresholdCached(
                            gpuTex,
                            tv,
                            inputCanvas.width,
                            inputCanvas.height
                        );
                        raw = extractContoursGPU(id, minLen / 2);
                    } else {
                        raw = extractContoursFromGray(
                            gray,
                            method,
                            tv,
                            Math.max(options.threshLow, options.threshHigh),
                            minLen
                        );
                    }

                    var strokes = [];
                    raw.forEach(function (pts) {
                        var base =
                            method === 'canny' ? collapseThinLoop(pts) : { pts: pts, closed: true };
                        splitAtBorder(base.pts, rect, base.closed).forEach(function (s) {
                            var sp = simplifyPoints(
                                s.pts,
                                options.simplifyMethod,
                                options.tolerance
                            );
                            if (sp.length >= 2 && polyLength(sp, s.closed) >= minLen * 0.5) {
                                strokes.push({ pts: sp, closed: s.closed && sp.length > 2 });
                            }
                        });
                    });

                    strokes = orderStrokes(strokes, pen);
                    if (strokes.length) {
                        var last = strokes[strokes.length - 1];
                        pen = last.closed ? last.pts[0] : last.pts[last.pts.length - 1];
                    }
                    var name =
                        method === 'threshold'
                            ? 'Level ' + (idx + 1) + ' (T:' + Math.round(tv) + ')'
                            : method === 'canny'
                              ? 'Edges (Canny)'
                              : 'Edges (Adaptive)';
                    var built = buildGroup(name, strokes, style);
                    paper.project.activeLayer.addChild(built.group);
                    allGroups.push(built.group);
                    totalPaths += built.paths;
                    totalPoints += built.points;

                    requestAnimationFrame(function () {
                        processLevel(idx + 1);
                    });
                } catch (e) {
                    fail(e);
                }
            }

            function finalize() {
                cleanup();
                if (options.hatchEnabled) {
                    onProgress(88);
                    var gd = getGrayData(inputCanvas);
                    var hatch = generateHatching(gd, rect, {
                        dpi: dpi,
                        hatchType: options.hatchType,
                        hatchSpacing: options.hatchSpacing,
                        hatchAngle: options.hatchAngle,
                        hatchBrightness: options.hatchBrightness,
                        hatchFollow: options.hatchDirection === 'form'
                    });
                    hatch = orderStrokes(hatch, pen);
                    var built = buildGroup(
                        'Hatching (' +
                            (options.hatchType || 'cross') +
                            (options.hatchDirection === 'form' ? ', follows form' : '') +
                            ')',
                        hatch,
                        {
                            strokeColor: style.strokeColor,
                            strokeWidth: style.strokeWidth,
                            smoothType: 'none'
                        }
                    );
                    paper.project.activeLayer.addChild(built.group);
                    allGroups.push(built.group);
                    totalPaths += built.paths;
                    totalPoints += built.points;
                }
                paper.view.draw();
                onProgress(100);
                resolve({
                    groups: allGroups,
                    totalPaths: totalPaths,
                    totalPoints: totalPoints,
                    renderTimeMs: Math.round(performance.now() - t0)
                });
            }

            processLevel(0);
        });
    }

    // ── Blind contour (one continuous line) ──

    function renderBlindContour(options) {
        return new Promise(function (resolve, reject) {
            try {
                var t0 = performance.now();
                var rect = contentRectOf(options);
                var dpi = options.dpi || 96;
                var onProgress = options.onProgress || function () {};
                var method = options.edgeMethod || 'threshold';
                var minLen = Math.max(2, options.minPoints || 3) * 4 * (dpi / 96);
                paper.project.activeLayer.removeChildren();
                onProgress(15);

                var gray = prepareGray(options.inputCanvas, dpi);
                var tv = (options.threshLow + options.threshHigh) / 2;
                var raw = extractContoursFromGray(
                    gray,
                    method,
                    method === 'threshold' ? tv : Math.min(options.threshLow, options.threshHigh),
                    Math.max(options.threshLow, options.threshHigh),
                    minLen
                );
                gray.delete();
                onProgress(50);

                var strokes = [];
                raw.forEach(function (pts) {
                    var base =
                        method === 'canny' ? collapseThinLoop(pts) : { pts: pts, closed: true };
                    splitAtBorder(base.pts, rect, base.closed).forEach(function (s) {
                        var sp = simplifyPoints(s.pts, options.simplifyMethod, options.tolerance);
                        if (sp.length >= 2)
                            strokes.push({ pts: sp, closed: s.closed && sp.length > 2 });
                    });
                });
                onProgress(70);

                if (!strokes.length) {
                    paper.view.draw();
                    resolve({
                        groups: [],
                        totalPaths: 0,
                        totalPoints: 0,
                        renderTimeMs: Math.round(performance.now() - t0)
                    });
                    return;
                }

                // Start with the largest shape, then chain to nearest neighbours.
                strokes.sort(function (a, b) {
                    return polyLength(b.pts, b.closed) - polyLength(a.pts, a.closed);
                });
                var first = strokes.shift();
                var ordered = [first].concat(
                    orderStrokes(
                        strokes,
                        first.closed ? first.pts[0] : first.pts[first.pts.length - 1]
                    )
                );
                var line = [];
                ordered.forEach(function (s) {
                    var pts = s.closed ? s.pts.concat([s.pts[0]]) : s.pts;
                    for (var i = 0; i < pts.length; i++) line.push(pts[i]);
                });
                onProgress(85);

                var built = buildGroup(
                    'Blind Contour (Single Line)',
                    [{ pts: line, closed: false }],
                    {
                        strokeColor: options.strokeColor || '#000000',
                        strokeWidth: options.strokeWidth || 1,
                        smoothType: 'catmull-rom',
                        tension: 0
                    }
                );
                paper.project.activeLayer.addChild(built.group);
                paper.view.draw();
                onProgress(100);
                resolve({
                    groups: [built.group],
                    totalPaths: 1,
                    totalPoints: built.points,
                    renderTimeMs: Math.round(performance.now() - t0)
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    // ── Stippling ──

    /**
     * Weighted stippling via inverse-CDF sampling over darkness, so dot density
     * genuinely follows tone. Dots are drawn as small stroked circles, or as
     * tight spirals for large dots, because pen plotters ignore SVG fills.
     */
    function renderStippling(options) {
        return new Promise(function (resolve, reject) {
            try {
                var t0 = performance.now();
                var rect = contentRectOf(options);
                var onProgress = options.onProgress || function () {};
                var count = Math.max(1, options.dotDensity || 5000);
                // Dot sizes are set in screen pixels (96 DPI); scale so they print the same at any DPI.
                var k = (options.dpi || 96) / 96;
                var minR = (options.minDotSize || 0.5) * k;
                var maxR = Math.max(minR, (options.maxDotSize || 3) * k);
                var weighted = (options.distribution || 'weighted') === 'weighted';
                var sw = (options.strokeWidth || 0.8) * k;
                paper.project.activeLayer.removeChildren();
                onProgress(15);

                var gd = getGrayData(options.inputCanvas);
                var rx0 = Math.max(0, Math.floor(rect.x));
                var ry0 = Math.max(0, Math.floor(rect.y));
                var rx1 = Math.min(gd.w, Math.ceil(rect.x + rect.w));
                var ry1 = Math.min(gd.h, Math.ceil(rect.y + rect.h));
                var rw = rx1 - rx0;
                var rh = ry1 - ry0;
                var cdf = new Float64Array(rw * rh);
                var acc = 0;
                for (var y = 0; y < rh; y++) {
                    for (var x = 0; x < rw; x++) {
                        var dark = 1 - gd.g[(y + ry0) * gd.w + (x + rx0)] / 255;
                        acc += weighted ? dark * dark : 1;
                        cdf[y * rw + x] = acc;
                    }
                }
                if (acc <= 0) {
                    resolve({ groups: [], totalPaths: 0, totalPoints: 0, renderTimeMs: 0 });
                    return;
                }
                onProgress(40);

                var dots = [];
                for (var n = 0; n < count; n++) {
                    var target = Math.random() * acc;
                    var lo = 0,
                        hi = cdf.length - 1;
                    while (lo < hi) {
                        var mid = (lo + hi) >> 1;
                        if (cdf[mid] < target) lo = mid + 1;
                        else hi = mid;
                    }
                    var dx = (lo % rw) + rx0 + Math.random();
                    var dy = Math.floor(lo / rw) + ry0 + Math.random();
                    var dk = 1 - gd.g[(dy | 0) * gd.w + (dx | 0)] / 255;
                    var r = minR + dk * (maxR - minR);
                    var pts = [];
                    if (r <= sw * 1.2) {
                        var rr = Math.max(r, 0.35);
                        for (var k = 0; k <= 8; k++) {
                            var a = (k / 8) * Math.PI * 2;
                            pts.push([dx + Math.cos(a) * rr, dy + Math.sin(a) * rr]);
                        }
                    } else {
                        // Spiral inward so a plotter fills the dot.
                        var turns = Math.max(1, r / (sw * 0.85));
                        var steps = Math.ceil(turns * 12);
                        for (var s = 0; s <= steps; s++) {
                            var f = s / steps;
                            var ang = f * turns * Math.PI * 2;
                            var rad = r * (1 - f);
                            pts.push([dx + Math.cos(ang) * rad, dy + Math.sin(ang) * rad]);
                        }
                    }
                    dots.push({ pts: pts, closed: false });
                }
                onProgress(70);

                dots = orderStrokes(dots, [rect.x, rect.y]);
                var built = buildGroup('Stippling (' + dots.length + ' dots)', dots, {
                    strokeColor: options.strokeColor || '#000000',
                    strokeWidth: options.strokeWidth || 0.8,
                    smoothType: 'none'
                });
                paper.project.activeLayer.addChild(built.group);
                paper.view.draw();
                onProgress(100);
                resolve({
                    groups: [built.group],
                    totalPaths: built.paths,
                    totalPoints: built.points,
                    renderTimeMs: Math.round(performance.now() - t0)
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    // ── Plot time ──

    function estimatePlotTime(groups, dpi) {
        var drawSpeedMmS = 40;
        var travelSpeedMmS = 150;
        var penLiftTimeSec = 0.2;
        var mmPerPx = 25.4 / dpi;
        var drawPx = 0;
        var travelPx = 0;
        var penLifts = 0;
        var lastPt = null;

        groups.forEach(function (group) {
            if (!group || group.visible === false || !group.children) return;
            group.children.forEach(function (path) {
                if (!path.segments || path.segments.length < 2) return;
                var first = path.firstSegment.point;
                if (lastPt) travelPx += lastPt.getDistance(first);
                penLifts++;
                drawPx += path.length;
                lastPt = path.closed ? first : path.lastSegment.point;
            });
        });

        var drawMm = drawPx * mmPerPx;
        var travelMm = travelPx * mmPerPx;
        var totalSec =
            drawMm / drawSpeedMmS + travelMm / travelSpeedMmS + penLifts * penLiftTimeSec;
        return {
            drawDistM: Math.round(drawMm / 100) / 10,
            travelDistM: Math.round(travelMm / 100) / 10,
            penLifts: penLifts,
            totalSeconds: Math.round(totalSec),
            formatted: formatPlotTime(Math.round(totalSec))
        };
    }

    function formatPlotTime(sec) {
        if (sec < 60) return sec + 's';
        var m = Math.floor(sec / 60);
        var s = sec % 60;
        if (m < 60) return m + 'm' + (s > 0 ? ' ' + s + 's' : '');
        var h = Math.floor(m / 60);
        m = m % 60;
        return h + 'h' + (m > 0 ? ' ' + m + 'm' : '');
    }

    return {
        render: render,
        renderStippling: renderStippling,
        renderBlindContour: renderBlindContour,
        formHatching: formHatching,
        estimatePlotTime: estimatePlotTime,
        formatPlotTime: formatPlotTime,
        simplifyPoints: simplifyPoints,
        buildThresholds: buildThresholds,
        extractContours: extractContours,
        extractContoursGPU: extractContoursGPU
    };
})();
