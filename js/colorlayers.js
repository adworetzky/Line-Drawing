/**
 * Color layers: the look of PlotMaker (2021). Every pen draws rows of lines across the
 * photo, warped by noise, and each pen's line only runs where the photo has that pen's
 * colour, so the drawing breaks into flat fields of colour.
 *
 * Registers the photo generator `colors` in Patterns (load after patterns.js), and
 * exposes Palette helpers: colours picked from a photo, ready-made ink sets.
 *
 * The app passes, in the generator's settings:
 *   _rgb(x, y)  the photo's colour [r, g, b] (0..1) at a point in mm, or null outside it
 *   _pens       the pen colours as '#rrggbb', one per pen
 *   _paper      the paper colour as '#rrggbb'
 */
const ColorLayers = (function () {
    'use strict';

    const CHANNELS = { 1: ['k'], 2: ['m', 'k'], 3: ['c', 'm', 'y'], 4: ['c', 'm', 'y', 'k'] };
    const CHANNEL_NAMES = { c: 'Cyan', m: 'Magenta', y: 'Yellow', k: 'Black' };
    // Pure process inks, as in PlotMaker: cyan, magenta, yellow and key (black).
    const CMYK_INKS = { c: '#00ffff', m: '#ff00ff', y: '#ffff00', k: '#000000' };

    function hexRgb(h) {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim());
        if (!m) return [0, 0, 0];
        const n = parseInt(m[1], 16);
        return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    function rgbHex(c) {
        return (
            '#' +
            c
                .map(function (v) {
                    const s = Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16);
                    return s.length < 2 ? '0' + s : s;
                })
                .join('')
        );
    }

    function cmyk(c) {
        const k = 1 - Math.max(c[0], c[1], c[2]);
        if (k >= 0.999) return { c: 0, m: 0, y: 0, k: 1 };
        const d = 1 - k;
        return { c: (1 - c[0] - k) / d, m: (1 - c[1] - k) / d, y: (1 - c[2] - k) / d, k: k };
    }

    // A colour distance that roughly follows the eye ("redmean").
    function dist(a, b) {
        const rm = (a[0] + b[0]) / 2;
        const dr = a[0] - b[0];
        const dg = a[1] - b[1];
        const db = a[2] - b[2];
        return Math.sqrt((2 + rm) * dr * dr + 4 * dg * dg + (3 - rm) * db * db);
    }
    function darkness(c) {
        return 1 - (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]);
    }

    /**
     * Build value(layer, rgb) -> number and inside(layer, value) -> bool for the chosen
     * way of separating the photo. Levels are set from the photo itself so each pen
     * gets a fair share, like PlotMaker's average tolerance.
     */
    function separation(P, count, samples) {
        const sep = P.sep || 'cmyk';
        if (sep === 'match') {
            const pens = (P._pens || []).slice(0, count).map(hexRgb);
            while (pens.length < count) pens.push([0, 0, 0]);
            const paper = hexRgb(P._paper || '#ffffff');
            // Light areas stay blank: the paper counts as one more colour to match.
            const bias = 0.35 + (1 - P.keep) * 1.4;
            return {
                names: pens.map(function (c, i) {
                    return 'Pen ' + (i + 1);
                }),
                pick: function (c) {
                    let best = -1;
                    let bd = dist(c, paper) * bias;
                    for (let i = 0; i < pens.length; i++) {
                        const d = dist(c, pens[i]);
                        if (d < bd) {
                            bd = d;
                            best = i;
                        }
                    }
                    return best;
                }
            };
        }
        if (sep === 'tones') {
            // Equal-area bands of darkness, darkest for pen 1; the lightest share stays blank.
            const ds = samples.map(darkness).sort(function (a, b) {
                return a - b;
            });
            const q = function (f) {
                return ds.length ? ds[Math.min(ds.length - 1, Math.floor(f * ds.length))] : f;
            };
            const blank = P.keep * 0.6;
            const cuts = [];
            for (let i = 0; i <= count; i++) cuts.push(q(blank + ((1 - blank) * i) / count));
            cuts[count] = 2;
            return {
                names: Array.from({ length: count }, function (_, i) {
                    return i === 0 ? 'Darkest' : i === count - 1 ? 'Lightest' : 'Tone ' + (i + 1);
                }),
                pick: function (c) {
                    const d = darkness(c);
                    if (d < cuts[0]) return -1;
                    for (let i = 0; i < count; i++) if (d < cuts[i + 1]) return count - 1 - i;
                    return 0;
                }
            };
        }
        // Ink channels: each pen takes one channel, drawn where it sits in a band around
        // the photo's own average (PlotMaker) or everywhere above it (Fill).
        const chans = CHANNELS[count] || CHANNELS[4];
        const means = chans.map(function (ch) {
            let s = 0;
            for (const c of samples) s += cmyk(c)[ch];
            return samples.length ? s / samples.length : 0.5;
        });
        return {
            names: chans.map(function (ch) {
                return CHANNEL_NAMES[ch];
            }),
            channels: chans,
            test: function (i, c) {
                const v = cmyk(c)[chans[i]];
                const mid = means[i] + P.level + (P['p' + (i + 1)] || 0);
                if (P.fill === 'above') return v > Math.max(mid, 0.04);
                // Paper with next to no ink of this colour stays blank.
                return v > Math.max(mid - P.band, 0.1) && v < mid + P.band;
            },
            value: function (i, c) {
                return cmyk(c)[chans[i]];
            }
        };
    }

    function draw(P, b, r, N) {
        const rgb = P._rgb;
        const count = Math.max(1, Math.min(4, P._count | 0 || 1));
        const L = [];
        if (!rgb) {
            L.note = 'Color layers need a photo.';
            return L;
        }
        // Sample the photo for its averages.
        const samples = [];
        const gs = Math.max(1, Math.min(b.w, b.h) / 120);
        for (let y = b.y + gs / 2; y < b.y + b.h; y += gs) {
            for (let x = b.x + gs / 2; x < b.x + b.w; x += gs) {
                const c = rgb(x, y);
                if (c) samples.push(c);
            }
        }
        const S = separation(P, count, samples);
        const inLayer = S.test
            ? S.test
            : function (i, c) {
                  return S.pick(c) === i;
              };
        const lift = function (i, c) {
            // Lines rise and fall a little with the photo's tone, as in PlotMaker.
            return S.value ? S.value(i, c) - 0.5 : 0.5 - darkness(c);
        };

        const sp = Math.max(0.2, P.spacing);
        const step = Math.max(0.12, sp * 0.6);
        const a = (P.angle * Math.PI) / 180;
        const ux = Math.cos(a);
        const uy = Math.sin(a);
        const vx = -uy;
        const vy = ux;
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        const R = Math.hypot(b.w, b.h) / 2 + P.warp + 1;
        const ws = P.wscale;
        const minRun = 3;
        const x0 = b.x;
        const y0 = b.y;
        const x1 = b.x + b.w;
        const y1 = b.y + b.h;

        for (let li = 0; li < count; li++) {
            const off = li * P.drift * 9.7;
            let row = 0;
            for (let t = -R; t <= R; t += sp, row++) {
                const back = row % 2 === 1;
                let run = [];
                const flush = function () {
                    if (run.length >= minRun) {
                        run.pen = li;
                        L.push(run);
                    }
                    run = [];
                };
                for (let k = 0; k <= (2 * R) / step; k++) {
                    const s = back ? R - k * step : -R + k * step;
                    const px = cx + s * ux + t * vx;
                    const py = cy + s * uy + t * vy;
                    // PlotMaker pushed both x and y by the same noise.
                    const w = N(px * ws + off, py * ws + off * 0.37) * P.warp;
                    const qx = px + w;
                    const qy = py + w;
                    if (qx < x0 || qx > x1 || qy < y0 || qy > y1) {
                        flush();
                        continue;
                    }
                    const c = rgb(qx, qy);
                    if (!c || !inLayer(li, c)) {
                        flush();
                        continue;
                    }
                    const h = lift(li, c) * P.lift;
                    run.push([qx + h * vx, qy + h * vy]);
                }
                flush();
            }
        }
        L.layerNames = S.names;
        if (!L.length) L.note = 'No lines landed. Try a wider band, or move Level.';
        return L;
    }

    const GENERATOR = {
        name: 'Color layers',
        img: true,
        seeded: true,
        byLayer: true, // each pen is one layer of the separation
        needsColor: true,
        f: draw,
        shows: function (P, key) {
            const sep = P.sep || 'cmyk';
            const count = P._count || 4;
            if (key === 'fill' || key === 'level') return sep === 'cmyk';
            if (key === 'band') return sep === 'cmyk' && P.fill !== 'above';
            if (/^p[1-4]$/.test(key)) return sep === 'cmyk' && count > 1 && +key[1] <= count;
            if (key === 'keep') return sep !== 'cmyk';
            return true;
        },
        p: [
            [
                'sep',
                'Separate by',
                'select',
                [
                    ['cmyk', 'Ink channels (CMYK)'],
                    ['match', 'Match pen colors'],
                    ['tones', 'Light to dark']
                ],
                null,
                'cmyk'
            ],
            [
                'fill',
                'Coverage',
                'select',
                [
                    ['band', 'Band (PlotMaker)'],
                    ['above', 'Fill above level']
                ],
                null,
                'band'
            ],
            ['band', 'Band width', 0.04, 0.6, 0.01, 0.18],
            ['level', 'Level', -0.5, 0.5, 0.01, 0],
            ['p1', 'Pen 1 shift', -0.5, 0.5, 0.01, 0],
            ['p2', 'Pen 2 shift', -0.5, 0.5, 0.01, 0],
            ['p3', 'Pen 3 shift', -0.5, 0.5, 0.01, 0],
            ['p4', 'Pen 4 shift', -0.5, 0.5, 0.01, 0],
            ['keep', 'Keep light areas blank', 0, 1, 0.01, 0.5],
            ['spacing', 'Line spacing (mm)', 0.3, 3, 0.05, 1],
            ['warp', 'Warp (mm)', 0, 12, 0.1, 3],
            ['wscale', 'Warp scale', 0.005, 0.2, 0.005, 0.04],
            ['lift', 'Lift (mm)', 0, 3, 0.05, 0.5],
            ['drift', 'Pen drift', 0, 1, 0.01, 0.2],
            ['angle', 'Angle', 0, 165, 15, 0],
            ['soft', 'Smoothing', 0, 4, 1, 1]
        ]
    };

    if (typeof Patterns !== 'undefined') Patterns.GENERATORS.colors = GENERATOR;

    // ── Palettes ──

    // Ink colours a person could actually buy, for Shuffle.
    const INKS = [
        '#1d1d1f',
        '#2b3a67',
        '#1f4fbf',
        '#00a6d6',
        '#0f8b8d',
        '#2e8b3a',
        '#7cb518',
        '#f5c800',
        '#ff9f1c',
        '#f25c05',
        '#d6341c',
        '#e6007e',
        '#ff70a6',
        '#7b2cbf',
        '#6d4c41',
        '#8d99ae'
    ];

    function shuffle(n, rand) {
        rand = rand || Math.random;
        const pool = INKS.slice();
        const out = [];
        // Usually anchor with one dark ink so the drawing keeps its structure.
        if (n > 1 && rand() < 0.7) out.push(pool.splice(rand() < 0.6 ? 0 : 1, 1)[0]);
        while (out.length < n && pool.length) {
            out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
        }
        return out;
    }

    function cmykInks(n) {
        return (CHANNELS[n] || CHANNELS[4]).map(function (ch) {
            return CMYK_INKS[ch];
        });
    }

    /**
     * The photo's main colours (k-means), leaving out the near-paper tones so the pens
     * carry the colour. Returns n hex colours, darkest first.
     */
    function fromPhoto(data, w, h, rect, n, paperHex) {
        const paper = hexRgb(paperHex || '#ffffff');
        const pts = [];
        const x0 = Math.max(0, Math.floor(rect.x));
        const y0 = Math.max(0, Math.floor(rect.y));
        const x1 = Math.min(w, Math.ceil(rect.x + rect.w));
        const y1 = Math.min(h, Math.ceil(rect.y + rect.h));
        const st = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 6000)));
        for (let y = y0; y < y1; y += st) {
            for (let x = x0; x < x1; x += st) {
                const i = (x + y * w) * 4;
                if (data[i + 3] < 128) continue;
                const c = [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
                if (dist(c, paper) < 0.25) continue;
                pts.push(c);
            }
        }
        if (pts.length < n) return shuffle(n);
        // k-means++ start, then a few rounds.
        let seed = 7;
        const rand = function () {
            seed = (seed * 16807) % 2147483647;
            return seed / 2147483647;
        };
        const cen = [pts[Math.floor(rand() * pts.length)]];
        while (cen.length < n) {
            const d2 = pts.map(function (p) {
                let m = 1e9;
                for (const c of cen) m = Math.min(m, dist(p, c));
                return m * m;
            });
            let sum = d2.reduce(function (a, v) {
                return a + v;
            }, 0);
            let pick = rand() * sum;
            let j = 0;
            for (; j < d2.length - 1 && pick > d2[j]; j++) pick -= d2[j];
            cen.push(pts[j]);
        }
        for (let it = 0; it < 12; it++) {
            const acc = cen.map(function () {
                return [0, 0, 0, 0];
            });
            for (const p of pts) {
                let bi = 0;
                let bd = 1e9;
                for (let k = 0; k < cen.length; k++) {
                    const d = dist(p, cen[k]);
                    if (d < bd) {
                        bd = d;
                        bi = k;
                    }
                }
                acc[bi][0] += p[0];
                acc[bi][1] += p[1];
                acc[bi][2] += p[2];
                acc[bi][3]++;
            }
            for (let k = 0; k < cen.length; k++) {
                if (acc[k][3])
                    cen[k] = [acc[k][0] / acc[k][3], acc[k][1] / acc[k][3], acc[k][2] / acc[k][3]];
            }
        }
        // Pens are ink: deepen each colour a little so it reads on paper.
        return cen
            .map(function (c) {
                const mx = Math.max(c[0], c[1], c[2]);
                const mn = Math.min(c[0], c[1], c[2]);
                const sat = mx - mn;
                const k = sat < 0.08 ? 1 : 1 + 0.35 * (1 - sat);
                const mid = (mx + mn) / 2;
                return c.map(function (v) {
                    return Math.max(0, Math.min(1, mid + (v - mid) * k)) * 0.92;
                });
            })
            .sort(function (a, b) {
                return darkness(b) - darkness(a);
            })
            .map(rgbHex);
    }

    return {
        GENERATOR: GENERATOR,
        draw: draw,
        cmyk: cmyk,
        hexRgb: hexRgb,
        Palette: { fromPhoto: fromPhoto, shuffle: shuffle, cmyk: cmykInks, INKS: INKS }
    };
})();
