/**
 * LineArt: turns the photo into a line-art map with a small neural network, in the
 * browser. Sketch mode draws its strokes from this map.
 *
 * The models are "Informative Drawings" (Chan, Durand and Isola, CVPR 2022, MIT
 * licence), trained to make line drawings from photos in a given style:
 *   - opensketch: a loose sketch with construction lines (Loose sketch);
 *   - contour: clean outlines and features (Clean contour).
 * ONNX exports come from Kazuhito00/Informative-Drawings-ONNX-Sample (MIT). The copies
 * in /models accept any size (a multiple of 4) and keep their weights in half
 * precision, so each is about 9 MB. They run with onnxruntime-web, the same library
 * background removal uses, on the CPU (WebAssembly).
 *
 * LineArt.inkMap(style, canvas, rect, res, onStatus) resolves to
 * { w, h, data: Float32Array darkness 0..1, soft, ms }. Results are cached per photo,
 * crop, style and size, so moving a slider doesn't run the network again.
 */
const LineArt = (function () {
    'use strict';

    // Same URL as the import map, so background removal and this share one copy.
    const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/esm/ort.min.js';
    const WASM_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/';
    const MODELS = {
        sketch: { url: 'models/opensketch_style.onnx', soft: true },
        contour: { url: 'models/contour_style.onnx', soft: false }
    };
    const MB = 9.3;

    let ortPromise = null;
    const sessions = {};
    const cache = new Map();

    function loadOrt() {
        if (!ortPromise) {
            ortPromise = import(ORT_URL)
                .then(function (m) {
                    const ort = m.default && m.default.InferenceSession ? m.default : m;
                    ort.env.wasm.wasmPaths = WASM_PATH;
                    // Threads need a cross-origin isolated page, which GitHub Pages isn't.
                    ort.env.wasm.numThreads = self.crossOriginIsolated
                        ? Math.min(4, navigator.hardwareConcurrency || 1)
                        : 1;
                    return ort;
                })
                .catch(function (e) {
                    ortPromise = null;
                    throw e;
                });
        }
        return ortPromise;
    }

    // Download a model with progress, then open it.
    function loadSession(style, onStatus) {
        if (!sessions[style]) {
            sessions[style] = (async function () {
                const ort = await loadOrt();
                const resp = await fetch(MODELS[style].url);
                if (!resp.ok) throw new Error('Model download failed (' + resp.status + ')');
                const total = +resp.headers.get('content-length') || MB * 1048576;
                const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
                let bytes;
                if (reader) {
                    const parts = [];
                    let got = 0;
                    for (;;) {
                        const chunk = await reader.read();
                        if (chunk.done) break;
                        parts.push(chunk.value);
                        got += chunk.value.length;
                        onStatus &&
                            onStatus(
                                'Downloading the drawing model (' + MB + ' MB, first time only)... ' +
                                    Math.min(99, Math.round((got / total) * 100)) +
                                    '%',
                                Math.min(60, 5 + (got / total) * 55)
                            );
                    }
                    bytes = new Uint8Array(got);
                    let o = 0;
                    for (const p of parts) {
                        bytes.set(p, o);
                        o += p.length;
                    }
                } else {
                    bytes = new Uint8Array(await resp.arrayBuffer());
                }
                onStatus && onStatus('Starting the drawing model...', 62);
                return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
            })().catch(function (e) {
                delete sessions[style];
                throw e;
            });
        }
        return sessions[style];
    }

    // The crop of the photo at the model's input size, on white.
    function inputPixels(canvas, rect, res) {
        const k = res / Math.max(rect.w, rect.h);
        const W = Math.max(8, Math.round((rect.w * k) / 4) * 4);
        const H = Math.max(8, Math.round((rect.h * k) / 4) * 4);
        const c = document.createElement('canvas');
        c.width = W;
        c.height = H;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#fff';
        g.fillRect(0, 0, W, H);
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.drawImage(canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, W, H);
        return { W: W, H: H, data: g.getImageData(0, 0, W, H).data };
    }

    function hashPixels(d) {
        let h = 2166136261;
        const step = Math.max(4, ((d.length / 6000) | 0) * 4);
        for (let i = 0; i < d.length; i += step) {
            h ^= d[i] | (d[i + 1] << 8) | (d[i + 2] << 16);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36) + ':' + d.length;
    }

    async function inkMap(style, canvas, rect, res, onStatus) {
        if (!MODELS[style]) throw new Error('Unknown drawing style: ' + style);
        const px = inputPixels(canvas, rect, res);
        const key = style + '|' + px.W + 'x' + px.H + '|' + hashPixels(px.data);
        if (cache.has(key)) return cache.get(key);

        const session = await loadSession(style, onStatus);
        const ort = await loadOrt();
        onStatus && onStatus('Drawing the lines (AI)...', 70);
        // Let the status paint before the network blocks the page.
        await new Promise(function (r) {
            setTimeout(r, 30);
        });
        const t0 = performance.now();
        const n = px.W * px.H;
        const x = new Float32Array(3 * n);
        for (let i = 0; i < n; i++) {
            x[i] = px.data[i * 4] / 255;
            x[n + i] = px.data[i * 4 + 1] / 255;
            x[2 * n + i] = px.data[i * 4 + 2] / 255;
        }
        const feeds = {};
        feeds[session.inputNames[0]] = new ort.Tensor('float32', x, [1, 3, px.H, px.W]);
        const out = await session.run(feeds);
        const y = out[session.outputNames[0]].data;
        const ink = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const v = 1 - y[i];
            ink[i] = v < 0 ? 0 : v > 1 ? 1 : v;
        }
        const result = {
            w: px.W,
            h: px.H,
            data: ink,
            soft: MODELS[style].soft,
            ms: Math.round(performance.now() - t0)
        };
        // Keep a few results (a photo in two styles, a couple of sizes).
        cache.set(key, result);
        if (cache.size > 6) cache.delete(cache.keys().next().value);
        return result;
    }

    return { inkMap: inkMap, MODELS: MODELS, MB: MB };
})();
