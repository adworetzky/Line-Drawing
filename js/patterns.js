/**
 * Patterns: generative line art for pen plotters (flow fields, ridgelines, moire rings,
 * harmonograph, Truchet tiles, single-stroke lettering) plus the photo-driven squiggle
 * and spiral. Brought over from Plotter studio.
 *
 * Everything here works in millimetres. Generators return polylines: arrays of [x, y]
 * points. A line may carry a .pen number, and the list may carry a .note for the user.
 */
const Patterns = (function () {
    'use strict';

    const TAU = Math.PI * 2;
    function rng(seed) {
        let a = seed >>> 0;
        return () => {
            a = (a + 0x6d2b79f5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }
    function makeNoise(r) {
        const p = new Uint8Array(512),
            q = [...Array(256).keys()];
        for (let i = 255; i > 0; i--) {
            const j = Math.floor(r() * (i + 1));
            [q[i], q[j]] = [q[j], q[i]];
        }
        for (let i = 0; i < 512; i++) p[i] = q[i & 255];
        const f = (t) => t * t * t * (t * (t * 6 - 15) + 10),
            l = (a, b, t) => a + t * (b - a),
            g = (h, x, y, z) => {
                h &= 15;
                const u = h < 8 ? x : y,
                    v = h < 4 ? y : h === 12 || h === 14 ? x : z;
                return (h & 1 ? -u : u) + (h & 2 ? -v : v);
            };
        return (x, y, z = 0) => {
            const fx = Math.floor(x),
                fy = Math.floor(y),
                fz = Math.floor(z),
                X = fx & 255,
                Y = fy & 255,
                Z = fz & 255;
            x -= fx;
            y -= fy;
            z -= fz;
            const u = f(x),
                v = f(y),
                w = f(z),
                A = p[X] + Y,
                AA = p[A] + Z,
                AB = p[A + 1] + Z,
                B = p[X + 1] + Y,
                BA = p[B] + Z,
                BB = p[B + 1] + Z;
            return l(
                l(
                    l(g(p[AA], x, y, z), g(p[BA], x - 1, y, z), u),
                    l(g(p[AB], x, y - 1, z), g(p[BB], x - 1, y - 1, z), u),
                    v
                ),
                l(
                    l(g(p[AA + 1], x, y, z - 1), g(p[BA + 1], x - 1, y, z - 1), u),
                    l(g(p[AB + 1], x, y - 1, z - 1), g(p[BB + 1], x - 1, y - 1, z - 1), u),
                    v
                ),
                w
            );
        };
    }
    function fbm(N, x, y, o) {
        let s = 0,
            a = 1,
            f = 1,
            n = 0;
        for (let i = 0; i < o; i++) {
            s += N(x * f, y * f, i * 7.31) * a;
            n += a;
            a *= 0.5;
            f *= 2;
        }
        return s / n;
    }

    function flow(P, b, r, N) {
        const L = [],
            cs = Math.max(P.sep, 0.3),
            gw = Math.ceil(b.w / cs) + 1,
            gh = Math.ceil(b.h / cs) + 1,
            grid = P.sep > 0 ? new Int32Array(gw * gh).fill(-1) : null;
        const ang = (x, y) => fbm(N, x * P.scale, y * P.scale, P.oct) * TAU * P.turb;
        const inside = (x, y) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
        const free = (x, y, id) => {
            if (!grid) return true;
            const cx = Math.floor((x - b.x) / cs),
                cy = Math.floor((y - b.y) / cs);
            for (let j = -1; j <= 1; j++)
                for (let i = -1; i <= 1; i++) {
                    const X = cx + i,
                        Y = cy + j;
                    if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
                    const v = grid[X + Y * gw];
                    if (v >= 0 && v !== id) return false;
                }
            return true;
        };
        const trace = (x, y, d, id) => {
            const pts = [[x, y]];
            for (let s = 0; s < P.steps; s++) {
                const a = ang(x, y);
                x += Math.cos(a) * P.step * d;
                y += Math.sin(a) * P.step * d;
                if (!inside(x, y) || !free(x, y, id)) break;
                pts.push([x, y]);
            }
            return pts;
        };
        for (let k = 0; k < P.count; k++) {
            const x = b.x + r() * b.w,
                y = b.y + r() * b.h;
            if (!free(x, y, k)) continue;
            const bk = trace(x, y, -1, k).reverse(),
                fw = trace(x, y, 1, k),
                pts = bk.concat(fw.slice(1));
            if (pts.length < 5) continue;
            if (grid)
                for (const p of pts) {
                    const c = Math.floor((p[0] - b.x) / cs) + Math.floor((p[1] - b.y) / cs) * gw;
                    if (c >= 0 && c < grid.length) grid[c] = k;
                }
            L.push(pts);
        }
        return L;
    }

    function ridges(P, b, r, N) {
        const L = [],
            res = P.res | 0,
            top = b.y + Math.min(P.amp, b.h * 0.5),
            span = b.y + b.h - top,
            hor = new Float64Array(res + 1).fill(Infinity),
            cx = b.x + b.w / 2,
            sw = Math.max((P.spread * b.w) / 2, 1);
        // hidden-line removal, front row first; each visible stretch starts and ends exactly on the line in front of it
        for (let i = P.rows - 1; i >= 0; i--) {
            const by = top + span * (P.rows > 1 ? i / (P.rows - 1) : 1);
            let seg = [],
                px = 0,
                py = 0,
                ph = Infinity,
                pv = false;
            for (let j = 0; j <= res; j++) {
                const x = b.x + (b.w * j) / res,
                    gs = Math.exp(-(((x - cx) / sw) ** 2)),
                    env = P.base + (1 - P.base) * gs,
                    n = Math.max(0, fbm(N, x * P.scale, by * P.scale, P.oct) * 1.6 + 0.35),
                    y = by - P.amp * env * n,
                    h = hor[j],
                    vis = y <= h;
                if (j > 0 && vis !== pv && isFinite(h) && isFinite(ph)) {
                    const t = (ph - py) / (y - py - (h - ph)),
                        q = [px + (x - px) * t, py + (y - py) * t];
                    if (vis) seg = [q];
                    else {
                        seg.push(q);
                        if (seg.length > 1) L.push(seg);
                        seg = [];
                    }
                } else if (!vis && pv) {
                    if (seg.length > 1) L.push(seg);
                    seg = [];
                }
                if (vis) {
                    seg.push([x, y]);
                    hor[j] = y;
                }
                px = x;
                py = y;
                ph = h;
                pv = vis;
            }
            if (seg.length > 1) L.push(seg);
        }
        return L;
    }

    function rings(P, b, r, N) {
        const L = [],
            cx = b.x + b.w / 2,
            cy = b.y + b.h / 2,
            R = (P.reach * Math.hypot(b.w, b.h)) / 2,
            dir = r() * Math.PI,
            C = P.centers | 0;
        for (let k = 0; k < C; k++) {
            const o = (k - (C - 1) / 2) * P.offset,
                ox = cx + Math.cos(dir) * o,
                oy = cy + Math.sin(dir) * o;
            for (let i = 1; i <= P.count; i++) {
                const rad = (R * i) / P.count,
                    pts = [];
                for (let s = 0; s <= P.res; s++) {
                    const a = (TAU * s) / P.res,
                        rr =
                            rad +
                            P.wob *
                                N(
                                    Math.cos(a) * P.freq + k * 31.7,
                                    Math.sin(a) * P.freq,
                                    rad * 0.05
                                );
                    pts.push([ox + Math.cos(a) * rr, oy + Math.sin(a) * rr]);
                }
                L.push(pts);
            }
        }
        return L;
    }

    function harmono(P, b, r) {
        const ph = [r(), r(), r(), r()].map((v) => v * TAU),
            n = Math.round(P.dur * 60),
            raw = [];
        let x0 = Infinity,
            y0 = Infinity,
            x1 = -Infinity,
            y1 = -Infinity;
        for (let i = 0; i <= n; i++) {
            const t = (P.dur * i) / n,
                e = Math.exp(-P.damp * t),
                x = e * (Math.sin(P.f1 * t + ph[0]) + Math.sin(P.f2 * t + ph[1])),
                y = e * (Math.sin(P.f3 * t + ph[2]) + Math.sin(P.f4 * t + ph[3]));
            raw.push([x, y]);
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x);
            y0 = Math.min(y0, y);
            y1 = Math.max(y1, y);
        }
        // centre the figure on the sheet and scale it to fill the drawing area
        const f = 0.995 * Math.min(b.w / Math.max(1e-6, x1 - x0), b.h / Math.max(1e-6, y1 - y0)),
            ox = b.x + b.w / 2 - (f * (x0 + x1)) / 2,
            oy = b.y + b.h / 2 - (f * (y0 + y1)) / 2,
            pts = raw.map(([x, y]) => [ox + f * x, oy + f * y]);
        const L = [],
            k = P.seg | 0,
            m = Math.ceil(pts.length / k);
        for (let i = 0; i < k; i++) {
            const c = pts.slice(i * m, (i + 1) * m + 1);
            if (c.length > 1) L.push(c);
        }
        return L;
    }

    function truchet(P, b, r) {
        const L = [],
            cols = Math.max(1, Math.round(b.w / P.cell)),
            c = b.w / cols,
            rows = Math.max(1, Math.floor(b.h / c + 1e-9)),
            x0 = b.x + (b.w - cols * c) / 2,
            y0 = b.y + (b.h - rows * c) / 2,
            B = P.bands | 0,
            rs = [...Array(B)].map((_, k) => c * (B > 1 ? 0.3 + (0.4 * k) / (B - 1) : 0.5)),
            n = P.res | 0;
        const arc = (cx, cy, a0, r0) => {
            const p = [];
            for (let k = 0; k <= n; k++) {
                const a = a0 + ((Math.PI / 2) * k) / n;
                p.push([cx + r0 * Math.cos(a), cy + r0 * Math.sin(a)]);
            }
            return p;
        };
        for (let gy = 0; gy < rows; gy++)
            for (let gx = 0; gx < cols; gx++) {
                const ax = x0 + gx * c,
                    ay = y0 + gy * c,
                    bx = ax + c,
                    by = ay + c,
                    flip = r() < 0.5,
                    chord = r() * 100 < P.diag;
                const corners = flip
                    ? [
                          [ax, ay, 0, 1, 1],
                          [bx, by, Math.PI, -1, -1]
                      ]
                    : [
                          [bx, ay, Math.PI / 2, -1, 1],
                          [ax, by, Math.PI * 1.5, 1, -1]
                      ];
                for (const [cx, cy, a0, sx, sy] of corners)
                    for (const rr of rs)
                        L.push(
                            chord
                                ? [
                                      [cx + sx * rr, cy],
                                      [cx, cy + sy * rr]
                                  ]
                                : arc(cx, cy, a0, rr)
                        );
            }
        return L;
    }

    function squiggle(P, b, r, N, D) {
        const L = [],
            rows = P.rows | 0,
            rh = b.h / rows,
            one = [],
            n = Math.ceil(b.w / P.step),
            dx = b.w / n;
        let ph = 0;
        for (let i = 0; i < rows; i++) {
            const yc = b.y + rh * (i + 0.5),
                rv = i % 2 === 1,
                pts = [];
            for (let j = 0; j <= n; j++) {
                const x = rv ? b.x + b.w - dx * j : b.x + dx * j;
                let d = D(x, yc);
                if (d < P.min) d = 0;
                ph += TAU * P.freq * dx * (0.25 + d);
                pts.push([x, yc + ((Math.sin(ph) * P.amp * rh) / 2) * d]);
            }
            if (P.join) for (const p of pts) one.push(p);
            else L.push(pts);
        }
        if (P.join) L.push(one);
        return L;
    }

    function spiral(P, b, r, N, D) {
        const R = Math.min(b.w, b.h) / 2,
            cx = b.x + b.w / 2,
            cy = b.y + b.h / 2,
            dd = R / P.turns,
            pts = [];
        let th = TAU,
            ph = 0;
        for (let guard = 0; guard < 400000; guard++) {
            const rr = (dd * th) / TAU;
            if (rr > R) break;
            let d = D(cx + Math.cos(th) * rr, cy + Math.sin(th) * rr);
            if (d < P.min) d = 0;
            ph += TAU * P.freq * P.step * (0.25 + d);
            const o = ((Math.sin(ph) * P.amp * dd) / 2) * d;
            pts.push([cx + Math.cos(th) * (rr + o), cy + Math.sin(th) * (rr + o)]);
            th += P.step / Math.max(rr, P.step);
        }
        return [pts];
    }

    const FONT = (() => {
        const O = [
                [1, 0],
                [3, 0],
                [4, 1],
                [4, 5],
                [3, 6],
                [1, 6],
                [0, 5],
                [0, 1],
                [1, 0]
            ],
            P = [
                [0, 6],
                [0, 0],
                [3, 0],
                [4, 1],
                [4, 2],
                [3, 3],
                [0, 3]
            ];
        return {
            A: [
                [
                    [0, 6],
                    [2, 0],
                    [4, 6]
                ],
                [
                    [0.7, 4],
                    [3.3, 4]
                ]
            ],
            B: [
                [
                    [0, 6],
                    [0, 0],
                    [3, 0],
                    [4, 1],
                    [4, 2],
                    [3, 3],
                    [0, 3]
                ],
                [
                    [3, 3],
                    [4, 4],
                    [4, 5],
                    [3, 6],
                    [0, 6]
                ]
            ],
            C: [
                [
                    [4, 1],
                    [3, 0],
                    [1, 0],
                    [0, 1],
                    [0, 5],
                    [1, 6],
                    [3, 6],
                    [4, 5]
                ]
            ],
            D: [
                [
                    [0, 0],
                    [0, 6],
                    [2.5, 6],
                    [4, 4.5],
                    [4, 1.5],
                    [2.5, 0],
                    [0, 0]
                ]
            ],
            E: [
                [
                    [4, 0],
                    [0, 0],
                    [0, 6],
                    [4, 6]
                ],
                [
                    [0, 3],
                    [3, 3]
                ]
            ],
            F: [
                [
                    [4, 0],
                    [0, 0],
                    [0, 6]
                ],
                [
                    [0, 3],
                    [3, 3]
                ]
            ],
            G: [
                [
                    [4, 1],
                    [3, 0],
                    [1, 0],
                    [0, 1],
                    [0, 5],
                    [1, 6],
                    [3, 6],
                    [4, 5],
                    [4, 3.5],
                    [2.5, 3.5]
                ]
            ],
            H: [
                [
                    [0, 0],
                    [0, 6]
                ],
                [
                    [4, 0],
                    [4, 6]
                ],
                [
                    [0, 3],
                    [4, 3]
                ]
            ],
            I: [
                [
                    [1, 0],
                    [3, 0]
                ],
                [
                    [2, 0],
                    [2, 6]
                ],
                [
                    [1, 6],
                    [3, 6]
                ]
            ],
            J: [
                [
                    [4, 0],
                    [4, 5],
                    [3, 6],
                    [1, 6],
                    [0, 5]
                ]
            ],
            K: [
                [
                    [0, 0],
                    [0, 6]
                ],
                [
                    [4, 0],
                    [0, 4]
                ],
                [
                    [1.5, 2.5],
                    [4, 6]
                ]
            ],
            L: [
                [
                    [0, 0],
                    [0, 6],
                    [4, 6]
                ]
            ],
            M: [
                [
                    [0, 6],
                    [0, 0],
                    [2, 3],
                    [4, 0],
                    [4, 6]
                ]
            ],
            N: [
                [
                    [0, 6],
                    [0, 0],
                    [4, 6],
                    [4, 0]
                ]
            ],
            O: [O],
            P: [P],
            Q: [
                O,
                [
                    [2.5, 4.5],
                    [4, 6]
                ]
            ],
            R: [
                P,
                [
                    [2, 3],
                    [4, 6]
                ]
            ],
            S: [
                [
                    [4, 1],
                    [3, 0],
                    [1, 0],
                    [0, 1],
                    [0, 2],
                    [1, 3],
                    [3, 3],
                    [4, 4],
                    [4, 5],
                    [3, 6],
                    [1, 6],
                    [0, 5]
                ]
            ],
            T: [
                [
                    [0, 0],
                    [4, 0]
                ],
                [
                    [2, 0],
                    [2, 6]
                ]
            ],
            U: [
                [
                    [0, 0],
                    [0, 5],
                    [1, 6],
                    [3, 6],
                    [4, 5],
                    [4, 0]
                ]
            ],
            V: [
                [
                    [0, 0],
                    [2, 6],
                    [4, 0]
                ]
            ],
            W: [
                [
                    [0, 0],
                    [1, 6],
                    [2, 2],
                    [3, 6],
                    [4, 0]
                ]
            ],
            X: [
                [
                    [0, 0],
                    [4, 6]
                ],
                [
                    [4, 0],
                    [0, 6]
                ]
            ],
            Y: [
                [
                    [0, 0],
                    [2, 3],
                    [4, 0]
                ],
                [
                    [2, 3],
                    [2, 6]
                ]
            ],
            Z: [
                [
                    [0, 0],
                    [4, 0],
                    [0, 6],
                    [4, 6]
                ]
            ],
            0: [
                O,
                [
                    [3.5, 0.8],
                    [0.5, 5.2]
                ]
            ],
            1: [
                [
                    [1, 1],
                    [2, 0],
                    [2, 6]
                ],
                [
                    [1, 6],
                    [3, 6]
                ]
            ],
            2: [
                [
                    [0, 1],
                    [1, 0],
                    [3, 0],
                    [4, 1],
                    [4, 2],
                    [0, 6],
                    [4, 6]
                ]
            ],
            3: [
                [
                    [0, 1],
                    [1, 0],
                    [3, 0],
                    [4, 1],
                    [4, 2],
                    [3, 3],
                    [1.5, 3]
                ],
                [
                    [3, 3],
                    [4, 4],
                    [4, 5],
                    [3, 6],
                    [1, 6],
                    [0, 5]
                ]
            ],
            4: [
                [
                    [3, 6],
                    [3, 0],
                    [0, 4],
                    [4, 4]
                ]
            ],
            5: [
                [
                    [4, 0],
                    [0, 0],
                    [0, 3],
                    [3, 3],
                    [4, 4],
                    [4, 5],
                    [3, 6],
                    [1, 6],
                    [0, 5]
                ]
            ],
            6: [
                [
                    [3, 0],
                    [1, 0],
                    [0, 1],
                    [0, 5],
                    [1, 6],
                    [3, 6],
                    [4, 5],
                    [4, 4],
                    [3, 3],
                    [0, 3]
                ]
            ],
            7: [
                [
                    [0, 0],
                    [4, 0],
                    [1.5, 6]
                ]
            ],
            8: [
                [
                    [1, 3],
                    [0, 2],
                    [0, 1],
                    [1, 0],
                    [3, 0],
                    [4, 1],
                    [4, 2],
                    [3, 3],
                    [1, 3],
                    [0, 4],
                    [0, 5],
                    [1, 6],
                    [3, 6],
                    [4, 5],
                    [4, 4],
                    [3, 3]
                ]
            ],
            9: [
                [
                    [4, 3],
                    [1, 3],
                    [0, 2],
                    [0, 1],
                    [1, 0],
                    [3, 0],
                    [4, 1],
                    [4, 5],
                    [3, 6],
                    [1, 6]
                ]
            ],
            '.': [
                [
                    [2, 5.6],
                    [2, 6]
                ]
            ],
            ',': [
                [
                    [2, 5.5],
                    [1.5, 7]
                ]
            ],
            '!': [
                [
                    [2, 0],
                    [2, 4.2]
                ],
                [
                    [2, 5.6],
                    [2, 6]
                ]
            ],
            '?': [
                [
                    [0, 1],
                    [1, 0],
                    [3, 0],
                    [4, 1],
                    [4, 2],
                    [2, 3.5],
                    [2, 4.3]
                ],
                [
                    [2, 5.6],
                    [2, 6]
                ]
            ],
            '-': [
                [
                    [1, 3],
                    [3, 3]
                ]
            ],
            "'": [
                [
                    [2, 0],
                    [2, 1.5]
                ]
            ],
            ':': [
                [
                    [2, 1.8],
                    [2, 2.2]
                ],
                [
                    [2, 4.8],
                    [2, 5.2]
                ]
            ],
            '/': [
                [
                    [0, 6],
                    [4, 0]
                ]
            ],
            '&': [
                [
                    [4, 6],
                    [1, 2],
                    [1, 1],
                    [2, 0],
                    [3, 1],
                    [3, 2],
                    [0, 4.5],
                    [0, 5],
                    [1, 6],
                    [2.5, 6],
                    [4, 4]
                ]
            ],
            '+': [
                [
                    [2, 1.5],
                    [2, 4.5]
                ],
                [
                    [0.5, 3],
                    [3.5, 3]
                ]
            ],
            '#': [
                [
                    [1.3, 0.5],
                    [1, 5.5]
                ],
                [
                    [3, 0.5],
                    [2.7, 5.5]
                ],
                [
                    [0, 2],
                    [4, 2]
                ],
                [
                    [0, 4],
                    [4, 4]
                ]
            ],
            '@': [
                [
                    [3, 4],
                    [3, 2],
                    [2, 1.8],
                    [1.3, 2.5],
                    [1.3, 3.5],
                    [2, 4.2],
                    [3, 4],
                    [3.4, 4.6],
                    [4, 4.2],
                    [4, 1.5],
                    [3, 0],
                    [1, 0],
                    [0, 1.2],
                    [0, 4.8],
                    [1, 6],
                    [3.5, 6]
                ]
            ],
            '(': [
                [
                    [3, 0],
                    [2, 1],
                    [1.6, 3],
                    [2, 5],
                    [3, 6]
                ]
            ],
            ')': [
                [
                    [1, 0],
                    [2, 1],
                    [2.4, 3],
                    [2, 5],
                    [1, 6]
                ]
            ],
            '[': [
                [
                    [3, 0],
                    [1.5, 0],
                    [1.5, 6],
                    [3, 6]
                ]
            ],
            ']': [
                [
                    [1, 0],
                    [2.5, 0],
                    [2.5, 6],
                    [1, 6]
                ]
            ],
            '"': [
                [
                    [1.4, 0],
                    [1.4, 1.5]
                ],
                [
                    [2.6, 0],
                    [2.6, 1.5]
                ]
            ],
            ';': [
                [
                    [2, 1.8],
                    [2, 2.2]
                ],
                [
                    [2, 5],
                    [1.5, 6.5]
                ]
            ],
            '=': [
                [
                    [0.5, 2.2],
                    [3.5, 2.2]
                ],
                [
                    [0.5, 3.8],
                    [3.5, 3.8]
                ]
            ],
            '*': [
                [
                    [2, 1],
                    [2, 5]
                ],
                [
                    [0.3, 2],
                    [3.7, 4]
                ],
                [
                    [0.3, 4],
                    [3.7, 2]
                ]
            ],
            _: [
                [
                    [0, 6.6],
                    [4, 6.6]
                ]
            ],
            '<': [
                [
                    [3.5, 1],
                    [0.5, 3],
                    [3.5, 5]
                ]
            ],
            '>': [
                [
                    [0.5, 1],
                    [3.5, 3],
                    [0.5, 5]
                ]
            ],
            $: [
                [
                    [4, 1],
                    [3, 0.3],
                    [1, 0.3],
                    [0, 1.2],
                    [0, 2],
                    [1, 3],
                    [3, 3],
                    [4, 4],
                    [4, 4.8],
                    [3, 5.7],
                    [1, 5.7],
                    [0, 5]
                ],
                [
                    [2, -0.5],
                    [2, 6.5]
                ]
            ],
            '%': [
                [
                    [0, 6],
                    [4, 0]
                ],
                [
                    [0.4, 0.4],
                    [1.4, 0.4],
                    [1.4, 1.6],
                    [0.4, 1.6],
                    [0.4, 0.4]
                ],
                [
                    [2.6, 4.4],
                    [3.6, 4.4],
                    [3.6, 5.6],
                    [2.6, 5.6],
                    [2.6, 4.4]
                ]
            ],
            '\u2019': [
                [
                    [2, 0],
                    [2, 1.5]
                ]
            ],
            '\u2018': [
                [
                    [2, 0],
                    [2, 1.5]
                ]
            ],
            '\u201C': [
                [
                    [1.4, 0],
                    [1.4, 1.5]
                ],
                [
                    [2.6, 0],
                    [2.6, 1.5]
                ]
            ],
            '\u201D': [
                [
                    [1.4, 0],
                    [1.4, 1.5]
                ],
                [
                    [2.6, 0],
                    [2.6, 1.5]
                ]
            ],
            '\u2013': [
                [
                    [0.5, 3],
                    [3.5, 3]
                ]
            ],
            '\u2014': [
                [
                    [0, 3],
                    [4, 3]
                ]
            ]
        };
    })();
    // Accent marks drawn above (or under) a base letter, so letters like É, Ü, Ñ and Ç can be plotted.
    const MARKS = {
        '\u0301': [
            [
                [1.6, -0.6],
                [2.8, -1.8]
            ]
        ],
        '\u0300': [
            [
                [1.2, -1.8],
                [2.4, -0.6]
            ]
        ],
        '\u0302': [
            [
                [1, -0.6],
                [2, -1.6],
                [3, -0.6]
            ]
        ],
        '\u030C': [
            [
                [1, -1.6],
                [2, -0.6],
                [3, -1.6]
            ]
        ],
        '\u0308': [
            [
                [1.2, -1.4],
                [1.2, -0.8]
            ],
            [
                [2.8, -1.4],
                [2.8, -0.8]
            ]
        ],
        '\u0303': [
            [
                [0.8, -0.8],
                [1.5, -1.4],
                [2.5, -0.9],
                [3.2, -1.5]
            ]
        ],
        '\u030A': [
            [
                [2, -0.5],
                [2.5, -0.9],
                [2, -1.5],
                [1.5, -0.9],
                [2, -0.5]
            ]
        ],
        '\u0327': [
            [
                [2, 6],
                [2.6, 6.6],
                [1.6, 7.3]
            ]
        ],
        '\u0304': [
            [
                [1, -1],
                [3, -1]
            ]
        ]
    };
    function glyph(ch) {
        if (FONT[ch]) return FONT[ch];
        const d = ch.normalize('NFD'),
            base = FONT[d[0]];
        if (!base || d.length < 2) return null;
        const out = [...base];
        for (const m of d.slice(1)) {
            if (!MARKS[m]) return null;
            out.push(...MARKS[m]);
        }
        return out;
    }
    function chaikin(p, n) {
        for (let k = 0; k < n; k++) {
            if (p.length < 3) return p;
            const q = [p[0]];
            for (let i = 0; i < p.length - 1; i++) {
                const a = p[i],
                    c = p[i + 1];
                q.push(
                    [a[0] * 0.75 + c[0] * 0.25, a[1] * 0.75 + c[1] * 0.25],
                    [a[0] * 0.25 + c[0] * 0.75, a[1] * 0.25 + c[1] * 0.75]
                );
            }
            q.push(p[p.length - 1]);
            p = q;
        }
        return p;
    }
    // Single-stroke lettering. Lines wrap at spaces to fit the drawing area, and the text shrinks if it still doesn't fit.
    function lettering(P, b) {
        let s = P.size / 6;
        const sl = Math.abs(P.slant) * 6,
            adv = () => (4 + P.track) * s,
            wid = (t) => (t.length ? t.length * adv() - P.track * s + sl * s : 0),
            miss = new Set();
        const src = String(P.txt || '')
            .toUpperCase()
            .split('\n')
            .map((l) =>
                [...l]
                    .filter((c) => {
                        if (c === ' ' || glyph(c)) return true;
                        miss.add(c);
                        return false;
                    })
                    .join('')
            );
        const wrap = () => {
            const out = [];
            for (const ln of src) {
                const words = ln.split(/ +/).filter(Boolean);
                if (!words.length) {
                    out.push('');
                    continue;
                }
                let cur = '';
                for (const w of words) {
                    const t = cur ? cur + ' ' + w : w;
                    if (cur && wid(t) > b.w + 1e-6) {
                        out.push(cur);
                        cur = w;
                    } else cur = t;
                }
                out.push(cur);
            }
            return out;
        };
        let lines = wrap(),
            lh = () => 6 * s * P.lead,
            H = () => lines.length * lh() - (lh() - 6 * s),
            k = Math.min(1, b.w / Math.max(1e-6, ...lines.map(wid)), b.h / Math.max(1e-6, H()));
        if (k < 1) {
            s *= k * 0.999;
            lines = wrap();
        }
        const L = [],
            A = adv();
        lines.forEach((ln, li) => {
            const x0 = b.x + (b.w - wid(ln)) / 2 + (P.slant < 0 ? sl * s : 0),
                y0 = b.y + (b.h - H()) / 2 + li * lh();
            [...ln].forEach((ch, ci) => {
                const g = glyph(ch);
                if (!g) return;
                for (const st of g) {
                    const pts = chaikin(
                        st.map(([gx, gy]) => [
                            x0 + ci * A + (gx + (6 - gy) * P.slant) * s,
                            y0 + gy * s
                        ]),
                        P.round | 0
                    );
                    for (let q = 0; q < P.pass; q++) {
                        const o = (q - (P.pass - 1) / 2) * P.bold;
                        L.push(pts.map(([x, y]) => [x + o, y + o * 0.5]));
                    }
                }
            });
        });
        const notes = [];
        if (miss.size)
            notes.push('Left out characters this font doesn’t have: ' + [...miss].join(' '));
        if (k < 1) notes.push('Text made smaller to fit the paper.');
        L.note = notes.join(' ');
        return L;
    }

    function clip(pts, b) {
        const out = [];
        let cur = [];
        const x0 = b.x,
            y0 = b.y,
            x1 = b.x + b.w,
            y1 = b.y + b.h;
        for (let i = 1; i < pts.length; i++) {
            const [ax, ay] = pts[i - 1],
                [bx, by] = pts[i],
                dx = bx - ax,
                dy = by - ay;
            let t0 = 0,
                t1 = 1,
                ok = true;
            for (const [p, q] of [
                [-dx, ax - x0],
                [dx, x1 - ax],
                [-dy, ay - y0],
                [dy, y1 - ay]
            ]) {
                if (p === 0) {
                    if (q < 0) {
                        ok = false;
                        break;
                    }
                } else {
                    const t = q / p;
                    if (p < 0) {
                        if (t > t1) {
                            ok = false;
                            break;
                        }
                        if (t > t0) t0 = t;
                    } else {
                        if (t < t0) {
                            ok = false;
                            break;
                        }
                        if (t < t1) t1 = t;
                    }
                }
            }
            if (!ok) {
                if (cur.length > 1) out.push(cur);
                cur = [];
                continue;
            }
            if (t0 > 0 || !cur.length) {
                if (cur.length > 1) out.push(cur);
                cur = [[ax + dx * t0, ay + dy * t0]];
            }
            cur.push([ax + dx * t1, ay + dy * t1]);
            if (t1 < 1) {
                out.push(cur);
                cur = [];
            }
        }
        if (cur.length > 1) out.push(cur);
        return out;
    }

    function rdp(p, eps) {
        if (eps <= 0 || p.length < 3) return p;
        const keep = new Uint8Array(p.length),
            st = [[0, p.length - 1]];
        keep[0] = keep[p.length - 1] = 1;
        while (st.length) {
            const [a, z] = st.pop(),
                [ax, ay] = p[a],
                [bx, by] = p[z],
                dx = bx - ax,
                dy = by - ay,
                l = Math.hypot(dx, dy);
            let m = -1,
                mi = 0;
            for (let i = a + 1; i < z; i++) {
                const d =
                    l < 1e-6
                        ? Math.hypot(p[i][0] - ax, p[i][1] - ay)
                        : Math.abs(dy * (p[i][0] - ax) - dx * (p[i][1] - ay)) / l;
                if (d > m) {
                    m = d;
                    mi = i;
                }
            }
            if (m > eps) {
                keep[mi] = 1;
                st.push([a, mi], [mi, z]);
            }
        }
        return p.filter((_, i) => keep[i]);
    }

    function order(lines) {
        const n = lines.length;
        if (n < 2) return lines.slice();
        const ends = [];
        for (const l of lines) {
            ends.push(l[0], l[l.length - 1]);
        }
        let minx = Infinity,
            miny = Infinity,
            maxx = -Infinity,
            maxy = -Infinity;
        for (const [x, y] of ends) {
            if (x < minx) minx = x;
            if (y < miny) miny = y;
            if (x > maxx) maxx = x;
            if (y > maxy) maxy = y;
        }
        const cs = Math.max(0.5, Math.sqrt(Math.max(1, (maxx - minx) * (maxy - miny)) / n)),
            gw = Math.floor((maxx - minx) / cs) + 1,
            gh = Math.floor((maxy - miny) / cs) + 1,
            cells = Array.from({ length: gw * gh }, () => []),
            cx = (x) => Math.max(0, Math.min(gw - 1, Math.floor((x - minx) / cs))),
            cy = (y) => Math.max(0, Math.min(gh - 1, Math.floor((y - miny) / cs)));
        ends.forEach((p, i) => cells[cx(p[0]) + cy(p[1]) * gw].push(i));
        const used = new Uint8Array(n),
            out = [];
        let px = 0,
            py = 0;
        for (let s = 0; s < n; s++) {
            const X = cx(px),
                Y = cy(py);
            let best = -1,
                bd = Infinity;
            for (let ring = 0; ring <= gw + gh; ring++) {
                for (let j = Y - ring; j <= Y + ring; j++) {
                    if (j < 0 || j >= gh) continue;
                    const edge = j === Y - ring || j === Y + ring;
                    for (let i = X - ring; i <= X + ring; i += edge || !ring ? 1 : 2 * ring) {
                        if (i < 0 || i >= gw) continue;
                        const c = cells[i + j * gw];
                        for (let k = c.length - 1; k >= 0; k--) {
                            const e = c[k];
                            if (used[e >> 1]) {
                                c[k] = c[c.length - 1];
                                c.pop();
                                continue;
                            }
                            const d = (ends[e][0] - px) ** 2 + (ends[e][1] - py) ** 2;
                            if (d < bd) {
                                bd = d;
                                best = e;
                            }
                        }
                    }
                }
                if (best >= 0 && bd <= (ring * cs) ** 2) break;
            }
            const li = best >> 1;
            used[li] = 1;
            let l = lines[li];
            const rev = (best & 1) === 1;
            l = rev ? l.slice().reverse() : l.slice();
            l.pen = lines[li].pen;
            const lt = out[out.length - 1];
            if (lt && bd < 0.01) {
                for (let k = 1; k < l.length; k++) lt.push(l[k]);
            } else out.push(l);
            const t = l[l.length - 1];
            px = t[0];
            py = t[1];
        }
        return out;
    }

    // Generators. Params are [key, label, min, max, step, default]; a min of 'text' means a text box.
    const GENERATORS = {
        flow: {
            name: 'Flow field',
            f: flow,
            p: [
                ['count', 'Lines', 50, 3000, 10, 900],
                ['scale', 'Noise scale', 0.002, 0.05, 0.001, 0.012],
                ['turb', 'Turbulence', 0.5, 4, 0.1, 1.6],
                ['oct', 'Octaves', 1, 4, 1, 2],
                ['steps', 'Max length', 20, 800, 10, 260],
                ['step', 'Step (mm)', 0.3, 3, 0.1, 0.8],
                ['sep', 'Min spacing (mm)', 0, 5, 0.1, 1.1]
            ]
        },
        ridges: {
            name: 'Ridgelines',
            f: ridges,
            p: [
                ['rows', 'Rows', 10, 160, 1, 70],
                ['amp', 'Height (mm)', 0, 80, 1, 28],
                ['scale', 'Noise scale', 0.005, 0.1, 0.001, 0.03],
                ['oct', 'Octaves', 1, 5, 1, 3],
                ['spread', 'Peak spread', 0.1, 1.5, 0.01, 0.45],
                ['base', 'Edge lift', 0, 1, 0.01, 0.06],
                ['res', 'Samples', 80, 600, 10, 320]
            ]
        },
        rings: {
            name: 'Moiré rings',
            f: rings,
            p: [
                ['count', 'Rings', 5, 200, 1, 70],
                ['centers', 'Centers', 1, 3, 1, 2],
                ['offset', 'Offset (mm)', 0, 100, 1, 16],
                ['wob', 'Wobble (mm)', 0, 25, 0.1, 3],
                ['freq', 'Wobble freq', 0.2, 6, 0.1, 1.4],
                ['reach', 'Reach', 0.3, 1.2, 0.01, 0.75],
                ['res', 'Samples', 60, 600, 10, 240]
            ]
        },
        harmono: {
            name: 'Harmonograph',
            f: harmono,
            p: [
                ['f1', 'Freq x1', 1, 8, 0.01, 2],
                ['f2', 'Freq x2', 1, 8, 0.01, 3.01],
                ['f3', 'Freq y1', 1, 8, 0.01, 3],
                ['f4', 'Freq y2', 1, 8, 0.01, 2],
                ['damp', 'Damping', 0, 0.03, 0.0005, 0.004],
                ['dur', 'Duration', 20, 600, 5, 240],
                ['seg', 'Segments', 1, 12, 1, 1]
            ]
        },
        truchet: {
            name: 'Truchet tiles',
            f: truchet,
            p: [
                ['cell', 'Tile (mm)', 4, 40, 0.5, 12],
                ['bands', 'Bands', 1, 8, 1, 3],
                ['diag', 'Chord tiles %', 0, 100, 1, 0],
                ['res', 'Arc samples', 6, 40, 1, 16]
            ]
        },
        text: {
            name: 'Lettering',
            f: lettering,
            p: [
                ['txt', 'Text', 'text', 0, 0, 'LINE\nDRAWING'],
                ['size', 'Cap height (mm)', 5, 80, 0.5, 26],
                ['track', 'Spacing', 0, 4, 0.1, 1.2],
                ['lead', 'Line height', 1, 3, 0.05, 1.6],
                ['slant', 'Slant', -0.5, 0.5, 0.01, 0.12],
                ['round', 'Rounding', 0, 4, 1, 2],
                ['pass', 'Passes', 1, 5, 1, 2],
                ['bold', 'Pass offset (mm)', 0, 1.5, 0.05, 0.35]
            ]
        },
        squiggle: {
            name: 'Squiggle',
            img: true,
            f: squiggle,
            p: [
                ['rows', 'Rows', 20, 250, 1, 90],
                ['amp', 'Amplitude', 0, 1.4, 0.01, 0.95],
                ['freq', 'Wiggle per mm', 0.05, 2, 0.01, 0.55],
                ['min', 'Ignore below', 0, 0.5, 0.01, 0.06],
                ['step', 'Step (mm)', 0.1, 1, 0.05, 0.25],
                ['join', 'Join rows', 0, 1, 1, 1]
            ]
        },
        spiral: {
            name: 'Spiral',
            img: true,
            f: spiral,
            p: [
                ['turns', 'Turns', 20, 250, 1, 90],
                ['amp', 'Amplitude', 0, 1.4, 0.01, 0.95],
                ['freq', 'Wiggle per mm', 0.05, 2, 0.01, 0.6],
                ['min', 'Ignore below', 0, 0.5, 0.01, 0.06],
                ['step', 'Step (mm)', 0.1, 1, 0.05, 0.3]
            ]
        }
    };

    const PRESETS = [
        [
            'Contour drift',
            'flow',
            { count: 1400, scale: 0.008, turb: 1.2, oct: 2, steps: 400, step: 0.6, sep: 0.9 }
        ],
        [
            'Dense current',
            'flow',
            { count: 2500, scale: 0.02, turb: 2.6, oct: 3, steps: 120, step: 0.5, sep: 0.6 }
        ],
        ['Ridge stack', 'ridges', {}],
        [
            'Low hills',
            'ridges',
            { rows: 120, amp: 12, scale: 0.015, oct: 2, spread: 1.2, base: 0.4, res: 400 }
        ],
        ['Moiré pair', 'rings', { count: 90, centers: 2, offset: 14, wob: 0 }],
        ['Wobble target', 'rings', { count: 60, centers: 1, wob: 6, freq: 2, reach: 0.6 }],
        ['Pendulum', 'harmono', {}],
        ['Rose knot', 'harmono', { f1: 3, f2: 2.01, f3: 2, f4: 3.01, damp: 0.002, dur: 420 }],
        ['Tile weave', 'truchet', {}],
        ['Chord maze', 'truchet', { cell: 8, bands: 2, diag: 60 }],
        ['Poster type', 'text', {}],
        ['Script slant', 'text', { txt: 'HELLO\nWORLD', slant: 0.3, round: 4, pass: 1 }],
        ['One-line squiggle', 'squiggle', {}],
        ['Loose scribble', 'squiggle', { rows: 50, amp: 1.3, freq: 0.3, join: 1 }],
        ['Record groove', 'spiral', {}],
        ['Brain coral', 'growth', {}],
        ['Colonies', 'growth', { starts: 6, fold: 0.8, vary: 0.4 }],
        ['Half grown', 'growth', { spacing: 1.6, fill: 45, vary: 0.2 }]
    ];

    function defaults(gen) {
        const out = {};
        GENERATORS[gen].p.forEach(function (q) {
            out[q[0]] = q[5];
        });
        return out;
    }

    /**
     * Run a generator. box is the drawing area in mm ({x, y, w, h}); dark(x, y) gives the
     * photo's darkness 0..1 at a point in mm (only the photo generators use it).
     * Returns { lines, note }: lines clipped to the box and lightly simplified.
     */
    function generate(gen, params, seed, box, dark, simplifyMm) {
        const g = GENERATORS[gen];
        if (!g) throw new Error('Unknown pattern: ' + gen);
        const P = Object.assign(defaults(gen), params || {});
        const r = rng(seed >>> 0);
        const N = makeNoise(r);
        const raw = g.f(
            P,
            box,
            r,
            N,
            dark ||
                function () {
                    return 0;
                }
        );
        const eps = simplifyMm == null ? 0.02 : simplifyMm;
        const lines = [];
        for (const l of raw) {
            for (let c of clip(l, box)) {
                c = rdp(c, eps);
                c.pen = l.pen;
                lines.push(c);
            }
        }
        return { lines: lines, note: raw.note || '', layerNames: raw.layerNames };
    }

    /**
     * Split lines between pens. mode: 'alt' (take turns), 'bands' (top to bottom),
     * 'regions' (soft noise patches) or 'layer' (by the generator's own layers).
     * Each pen's lines are put in plotting order to cut pen-up travel.
     */
    function splitPens(lines, pens, mode, box, seed) {
        pens = Math.max(1, pens | 0);
        const groups = [];
        for (let i = 0; i < pens; i++) groups.push([]);
        const pick = penPicker(pens, mode, box, seed);
        lines.forEach(function (l, i) {
            let sx = 0,
                sy = 0;
            for (const p of l) {
                sx += p[0];
                sy += p[1];
            }
            groups[pick(i, sx / l.length, sy / l.length, l.pen || 0)].push(l);
        });
        return groups;
    }

    /**
     * Returns pick(index, centreX, centreY, layer) -> pen number, with the centre in mm.
     * Shared by patterns and photo drawings so both split pens the same way.
     */
    function penPicker(pens, mode, box, seed) {
        const N2 = makeNoise(rng(((seed | 0) + 99) >>> 0));
        return function (i, x, y, layer) {
            if (pens < 2) return 0;
            let k;
            if (mode === 'alt') k = i % pens;
            else if (mode === 'layer') k = layer % pens;
            else if (mode === 'bands') k = Math.floor(((y - box.y) / Math.max(1e-6, box.h)) * pens);
            else k = Math.floor((N2(x * 0.012, y * 0.012) * 1.4 + 0.5) * pens);
            return Math.max(0, Math.min(pens - 1, k | 0));
        };
    }

    return {
        GENERATORS: GENERATORS,
        PRESETS: PRESETS,
        defaults: defaults,
        generate: generate,
        splitPens: splitPens,
        penPicker: penPicker,
        order: order,
        rdp: rdp
    };
})();
