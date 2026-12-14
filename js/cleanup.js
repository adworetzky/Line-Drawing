/**
 * Cleanup — gets a finished drawing ready for the plotter without changing how it looks.
 *
 * Works on the Paper.js groups on the canvas (one group per pen or layer), in place:
 *   1. drop specks: strokes shorter than a set length, and strokes with a single point
 *   2. join: chain open strokes whose ends are within a small gap (either way round),
 *      only between strokes of the same layer, width and colour
 *   3. order: greedy nearest-next, then 2-opt passes that reverse runs of strokes,
 *      so pen-up travel drops. Open strokes may be drawn backwards; closed loops
 *      start at the vertex nearest the pen.
 * Groups keep their order, so multi-pen SVG layers stay separate.
 */
const Cleanup = (function () {
    'use strict';

    function d2(ax, ay, bx, by) {
        var dx = ax - bx,
            dy = ay - by;
        return dx * dx + dy * dy;
    }

    function dist(ax, ay, bx, by) {
        return Math.sqrt(d2(ax, ay, bx, by));
    }

    // Strokes only join others that plot the same: same layer, pen, width and colour.
    function keyOf(p) {
        var d = p.data || {};
        var c = p.strokeColor;
        return [
            d.layer,
            d.fixedPen,
            d.decor ? 1 : 0,
            Math.round((p.strokeWidth || 0) * 1000),
            c ? c.toCSS(true) : ''
        ].join('|');
    }

    function isPath(p) {
        return p && p.segments && p.className === 'Path';
    }

    // ── Spatial grid of points ──
    // pts: [[x, y], ...] used only to size the grid; points outside it go to the edge cells.
    function makeGrid(pts, cell) {
        var minX = Infinity,
            minY = Infinity,
            maxX = -Infinity,
            maxY = -Infinity;
        pts.forEach(function (q) {
            if (q[0] < minX) minX = q[0];
            if (q[1] < minY) minY = q[1];
            if (q[0] > maxX) maxX = q[0];
            if (q[1] > maxY) maxY = q[1];
        });
        if (!isFinite(minX)) minX = minY = maxX = maxY = 0;
        var gw = Math.floor((maxX - minX) / cell) + 1;
        var gh = Math.floor((maxY - minY) / cell) + 1;
        var cells = new Array(gw * gh);
        function cx(x) {
            return Math.max(0, Math.min(gw - 1, Math.floor((x - minX) / cell)));
        }
        function cy(y) {
            return Math.max(0, Math.min(gh - 1, Math.floor((y - minY) / cell)));
        }
        return {
            gw: gw,
            gh: gh,
            cx: cx,
            cy: cy,
            cells: cells,
            add: function (x, y, v) {
                var k = cx(x) + cy(y) * gw;
                (cells[k] || (cells[k] = [])).push(v);
            },
            near: function (x, y, rings, fn) {
                var X = cx(x),
                    Y = cy(y);
                for (var gy = Math.max(0, Y - rings); gy <= Math.min(gh - 1, Y + rings); gy++) {
                    for (var gx = Math.max(0, X - rings); gx <= Math.min(gw - 1, X + rings); gx++) {
                        var l = cells[gx + gy * gw];
                        if (l) for (var i = 0; i < l.length; i++) fn(l[i]);
                    }
                }
            }
        };
    }

    // ── 1. Specks ──
    function dropSpecks(group, minPx) {
        var dropped = 0;
        group.children.slice().forEach(function (p) {
            if (!isPath(p)) return;
            if (p.segments.length < 2 || (minPx > 0 && p.length < minPx)) {
                p.remove();
                dropped++;
            }
        });
        return dropped;
    }

    // ── 2. Join ──
    // Appends b to the end of a; a's last point must sit near b's first point.
    function append(a, b) {
        var segs = b.removeSegments();
        var last = a.lastSegment;
        if (segs.length && last.point.getDistance(segs[0].point) < 1e-3) {
            last.handleOut = segs[0].handleOut;
            segs.shift();
        }
        a.addSegments(segs);
        b.remove();
    }

    function joinGroup(group, tolPx) {
        if (!(tolPx > 0)) return 0;
        var paths = group.children.filter(function (p) {
            return isPath(p) && !p.closed && p.segments.length >= 2;
        });
        if (paths.length < 2) return 0;
        var ends = [];
        paths.forEach(function (p) {
            ends.push([p.firstSegment.point.x, p.firstSegment.point.y]);
            ends.push([p.lastSegment.point.x, p.lastSegment.point.y]);
        });
        var grid = makeGrid(ends, Math.max(tolPx, 4));
        var keys = paths.map(keyOf);
        var used = new Uint8Array(paths.length);
        var tol2 = tolPx * tolPx;
        paths.forEach(function (p, i) {
            var a = p.firstSegment.point,
                b = p.lastSegment.point;
            grid.add(a.x, a.y, { i: i, end: 0 });
            grid.add(b.x, b.y, { i: i, end: 1 });
        });
        // Nearest unused compatible stroke end within the gap from point (x, y).
        function find(x, y, self) {
            var best = null,
                bd = tol2;
            grid.near(x, y, 1, function (e) {
                if (used[e.i] || e.i === self || keys[e.i] !== keys[self]) return;
                var q = paths[e.i];
                var pt = e.end ? q.lastSegment.point : q.firstSegment.point;
                var dd = d2(x, y, pt.x, pt.y);
                if (dd <= bd) {
                    bd = dd;
                    best = e;
                }
            });
            return best;
        }
        var joins = 0;
        for (var i = 0; i < paths.length; i++) {
            if (used[i]) continue;
            used[i] = 1;
            var chain = paths[i];
            // Grow the end, then turn the chain round and grow the other end.
            for (var side = 0; side < 2; side++) {
                for (;;) {
                    var end = chain.lastSegment.point;
                    var hit = find(end.x, end.y, i);
                    if (!hit) break;
                    var q = paths[hit.i];
                    used[hit.i] = 1;
                    if (hit.end === 1) q.reverse();
                    append(chain, q);
                    joins++;
                }
                if (side === 0) chain.reverse();
            }
        }
        return joins;
    }

    // ── 3. Order ──
    // Entry and exit points of each stroke for ordering. Closed loops can start at a
    // few of their vertices; open strokes at either end.
    function strokeInfo(p) {
        var segs = p.segments;
        if (p.closed) {
            var step = Math.max(1, Math.floor(segs.length / 8));
            var starts = [];
            for (var i = 0; i < segs.length; i += step) starts.push(i);
            return { p: p, closed: true, starts: starts };
        }
        return { p: p, closed: false };
    }

    function point(p, idx) {
        return p.segments[idx].point;
    }

    /**
     * Greedy nearest-next order from (sx, sy). Returns positions:
     * [{ s: stroke index, rev: bool, rot: start vertex, ex, ey (entry), xx, xy (exit) }].
     */
    function greedy(strokes, sx, sy, cell) {
        var n = strokes.length;
        var entries = [];
        strokes.forEach(function (st, si) {
            var p = st.p;
            if (st.closed) {
                st.starts.forEach(function (vi) {
                    var q = point(p, vi);
                    entries.push({ s: si, v: vi, x: q.x, y: q.y });
                });
            } else {
                var a = p.firstSegment.point,
                    b = p.lastSegment.point;
                entries.push({ s: si, v: 0, x: a.x, y: a.y });
                entries.push({ s: si, v: -1, x: b.x, y: b.y });
            }
        });
        var grid = makeGrid(
            entries.map(function (e) {
                return [e.x, e.y];
            }),
            cell
        );
        entries.forEach(function (e, ei) {
            grid.add(e.x, e.y, ei);
        });
        var gw = grid.gw,
            gh = grid.gh,
            cells = grid.cells;
        var used = new Uint8Array(n);
        var out = [];
        var cx = sx,
            cy = sy;
        for (var count = 0; count < n; count++) {
            var X = grid.cx(cx),
                Y = grid.cy(cy);
            var best = -1,
                bd = Infinity;
            var maxRing = Math.max(gw, gh);
            for (var ring = 0; ring <= maxRing; ring++) {
                for (var gy = Y - ring; gy <= Y + ring; gy++) {
                    if (gy < 0 || gy >= gh) continue;
                    var edge = gy === Y - ring || gy === Y + ring;
                    for (
                        var gx = X - ring;
                        gx <= X + ring;
                        gx += edge || ring === 0 ? 1 : 2 * ring
                    ) {
                        if (gx < 0 || gx >= gw) continue;
                        var list = cells[gx + gy * gw];
                        if (!list) continue;
                        for (var li = list.length - 1; li >= 0; li--) {
                            var e = entries[list[li]];
                            if (used[e.s]) {
                                // Prune strokes already placed so empty cells stay cheap.
                                list[li] = list[list.length - 1];
                                list.pop();
                                continue;
                            }
                            var dd = d2(cx, cy, e.x, e.y);
                            if (dd < bd) {
                                bd = dd;
                                best = list[li];
                            }
                        }
                    }
                }
                // Anything beyond this ring is at least ring cells away.
                if (best >= 0 && bd <= ring * cell * (ring * cell)) break;
            }
            if (best < 0) break;
            var en = entries[best];
            var st = strokes[en.s];
            used[en.s] = 1;
            var pos;
            if (st.closed) {
                pos = { s: en.s, rev: false, rot: en.v, ex: en.x, ey: en.y, xx: en.x, xy: en.y };
            } else {
                var a = st.p.firstSegment.point,
                    b = st.p.lastSegment.point;
                pos =
                    en.v === 0
                        ? { s: en.s, rev: false, rot: 0, ex: a.x, ey: a.y, xx: b.x, xy: b.y }
                        : { s: en.s, rev: true, rot: 0, ex: b.x, ey: b.y, xx: a.x, xy: a.y };
            }
            out.push(pos);
            cx = pos.xx;
            cy = pos.xy;
        }
        return out;
    }

    /**
     * 2-opt: reversing a run of strokes (and the direction of each) swaps two
     * pen-up moves for two others. Tries runs that bring a stroke's exit next to a
     * nearby stroke, and keeps any swap that shortens travel, until no swap helps or
     * time runs out.
     */
    function twoOpt(seq, strokes, sx, sy, cell, deadline) {
        var n = seq.length;
        if (n < 3) return;
        var posOf = new Int32Array(strokes.length);
        var pts = [];
        seq.forEach(function (q) {
            pts.push([q.ex, q.ey], [q.xx, q.xy]);
        });
        var grid = makeGrid(pts, cell);
        seq.forEach(function (q, i) {
            posOf[q.s] = i;
            grid.add(q.ex, q.ey, q.s);
            if (q.xx !== q.ex || q.xy !== q.ey) grid.add(q.xx, q.xy, q.s);
        });
        function exitX(i) {
            return i < 0 ? sx : seq[i].xx;
        }
        function exitY(i) {
            return i < 0 ? sy : seq[i].xy;
        }
        // Gap between the exit of position i and the entry of i + 1 (0 past the end).
        function gap(i) {
            if (i + 1 >= n) return 0;
            return dist(exitX(i), exitY(i), seq[i + 1].ex, seq[i + 1].ey);
        }
        // Reverse positions a..b (a <= b).
        function reverse(a, b) {
            while (a < b) {
                var t = seq[a];
                seq[a] = seq[b];
                seq[b] = t;
                a++;
                b--;
            }
        }
        function flipRun(a, b) {
            reverse(a, b);
            for (var i = a; i <= b; i++) {
                var q = seq[i];
                if (!strokes[q.s].closed) {
                    var tx = q.ex,
                        ty = q.ey;
                    q.ex = q.xx;
                    q.ey = q.xy;
                    q.xx = tx;
                    q.xy = ty;
                    q.rev = !q.rev;
                }
                posOf[q.s] = i;
            }
        }
        // Gain from reversing a..b: drop gaps (a-1 → a) and (b → b+1),
        // add (exit a-1 → exit b) and (entry a → entry b+1).
        function gain(a, b) {
            var before = gap(a - 1) + gap(b);
            var after = dist(exitX(a - 1), exitY(a - 1), seq[b].xx, seq[b].xy);
            if (b + 1 < n) after += dist(seq[a].ex, seq[a].ey, seq[b + 1].ex, seq[b + 1].ey);
            return before - after;
        }
        var improved = true;
        var rounds = 0;
        while (improved && rounds < 50) {
            improved = false;
            rounds++;
            for (var i = -1; i < n - 1; i++) {
                if ((i & 63) === 0 && performance.now() > deadline) return;
                // Candidate new edge from the exit of i to the exit of a nearby stroke j.
                var px = exitX(i),
                    py = exitY(i);
                var bestG = 1e-6,
                    bestA = -1,
                    bestB = -1;
                grid.near(px, py, 1, function (s) {
                    var j = posOf[s];
                    if (j > i) {
                        var g = gain(i + 1, j);
                        if (g > bestG) {
                            bestG = g;
                            bestA = i + 1;
                            bestB = j;
                        }
                    }
                });
                // Or a new edge from the entry of i + 1 to the entry of a nearby later stroke.
                if (i + 1 < n) {
                    var ex = seq[i + 1].ex,
                        ey = seq[i + 1].ey;
                    grid.near(ex, ey, 1, function (s) {
                        var j = posOf[s];
                        if (j > i + 1) {
                            var g = gain(i + 1, j - 1);
                            if (g > bestG) {
                                bestG = g;
                                bestA = i + 1;
                                bestB = j - 1;
                            }
                        }
                    });
                }
                if (bestA >= 0) {
                    flipRun(bestA, bestB);
                    improved = true;
                }
            }
        }
    }

    function rotateClosed(p, k) {
        if (!k) return;
        var segs = p.removeSegments();
        p.addSegments(segs.slice(k).concat(segs.slice(0, k)));
        p.closed = true;
    }

    // Orders one group's strokes from (sx, sy). Returns the pen's last position.
    function orderGroup(group, sx, sy, deadline) {
        var paths = group.children.filter(isPath);
        if (paths.length < 2) {
            if (paths.length === 1) {
                var only = paths[0];
                var e = only.closed ? only.firstSegment.point : only.lastSegment.point;
                return [e.x, e.y];
            }
            return [sx, sy];
        }
        var strokes = paths.map(strokeInfo);
        var b = group.bounds;
        var cell = Math.max(4, Math.sqrt((b.width * b.height) / paths.length) * 1.5);
        var seq = greedy(strokes, sx, sy, cell);
        twoOpt(seq, strokes, sx, sy, cell, deadline);
        var ordered = seq.map(function (q) {
            var st = strokes[q.s];
            if (st.closed) rotateClosed(st.p, q.rot);
            else if (q.rev) st.p.reverse();
            return st.p;
        });
        group.addChildren(ordered);
        var last = seq[seq.length - 1];
        return [last.xx, last.xy];
    }

    /**
     * Clean the groups in place. opts: { pxPerMm, joinMm, speckMm, dropSpecks, timeMs }.
     * Returns { dropped, joined }.
     */
    function run(groups, opts) {
        opts = opts || {};
        var k = opts.pxPerMm || 1;
        var t0 = performance.now();
        var budget = opts.timeMs == null ? 600 : opts.timeMs;
        var total = 0;
        groups.forEach(function (g) {
            total += g.children.length;
        });
        var dropped = 0,
            joined = 0;
        var pen = [0, 0];
        groups.forEach(function (g) {
            if (!g.children) return;
            dropped += dropSpecks(g, opts.dropSpecks === false ? 0 : (opts.speckMm || 0) * k);
            joined += joinGroup(g, (opts.joinMm || 0) * k);
            // Share the ordering time between groups by size.
            var share = total ? (budget * g.children.length) / total : budget;
            pen = orderGroup(g, pen[0], pen[1], performance.now() + Math.max(20, share));
        });
        return { dropped: dropped, joined: joined, ms: Math.round(performance.now() - t0) };
    }

    return { run: run };
})();
