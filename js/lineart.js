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
 * Faces: the network sees a whole photo at a few hundred pixels, so a face gets few
 * of them and its eyes, nose and mouth come out as specks. A small face detector
 * (UltraFace RFB-320 from Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB, MIT,
 * 1.3 MB) finds faces, and the two largest get a second, closer run on a crop, drawn
 * by the third style (anime), whose faces look most like the person.
 *
 * LineArt.inkMap(style, canvas, rect, res, onStatus, mm, photo) resolves to
 * { w, h, data: Float32Array darkness 0..1, soft, ms, faces }. faces lists each face
 * as { x, y, w, h } in 0..1 of rect, and the close-up ones add crop (same units) and
 * ink (a map like the main one). mm is the drawing's width on paper, so close-ups
 * get enough pixels for their size on the page. photo ({ img, place }: the image and
 * where it sits on canvas) lets close-ups read the full-size photo. Results are cached per photo, crop,
 * style and size, so moving a slider doesn't run the network again.
 */
const LineArt = (function () {
    'use strict';

    // Same URL as the import map, so background removal and this share one copy.
    const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/esm/ort.min.js';
    const WASM_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/';
    const MB = 9.3;
    const MODELS = {
        sketch: { url: 'models/opensketch_style.onnx', soft: true, mb: MB },
        contour: { url: 'models/contour_style.onnx', soft: false, mb: MB },
        // The third Informative Drawings style. Its faces look most like the person,
        // so it draws the face close-ups for both Sketch styles.
        face: { url: 'models/anime_style.onnx', soft: false, mb: MB, label: 'face model' },
        // Depth Anything V2 Small (Apache-2.0), 8-bit ONNX export from onnx-community.
        // shortcut: loaded straight from Hugging Face (allows cross-origin downloads);
        // copy the file into models/ if that link ever goes away.
        depth: {
            url: 'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_quantized.onnx',
            mb: 27.3,
            label: 'depth model'
        }
    };
    const FACE_URL = 'models/face_rfb320.onnx';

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
                const mb = MODELS[style].mb;
                const label = MODELS[style].label || 'drawing model';
                const total = +resp.headers.get('content-length') || mb * 1048576;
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
                                'Downloading the ' + label + ' (' + mb + ' MB, first time only)... ' +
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
                onStatus && onStatus('Starting the ' + label + '...', 62);
                return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
            })().catch(function (e) {
                delete sessions[style];
                throw e;
            });
        }
        return sessions[style];
    }

    // The crop of the photo at the model's input size, on white.
    function inputPixels(canvas, rect, res, mult) {
        mult = mult || 4;
        const k = res / Math.max(rect.w, rect.h);
        const W = Math.max(2 * mult, Math.round((rect.w * k) / mult) * mult);
        const H = Math.max(2 * mult, Math.round((rect.h * k) / mult) * mult);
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

    async function run(style, canvas, rect, res, onStatus) {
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

    let faceSession = null;
    const faceCache = new Map();

    // Faces in rect as { x, y, w, h } in 0..1 of rect, largest first. The detector
    // wants 320 x 240, so the crop is letterboxed onto white to keep faces in shape.
    async function findFaces(canvas, rect) {
        const c = document.createElement('canvas');
        c.width = 320;
        c.height = 240;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#fff';
        g.fillRect(0, 0, 320, 240);
        const k = Math.min(320 / rect.w, 240 / rect.h);
        const ox = (320 - rect.w * k) / 2;
        const oy = (240 - rect.h * k) / 2;
        g.drawImage(canvas, rect.x, rect.y, rect.w, rect.h, ox, oy, rect.w * k, rect.h * k);
        const d = g.getImageData(0, 0, 320, 240).data;
        const key = hashPixels(d);
        if (faceCache.has(key)) return faceCache.get(key);
        const ort = await loadOrt();
        if (!faceSession) {
            faceSession = ort.InferenceSession.create(FACE_URL, { executionProviders: ['wasm'] }).catch(function (e) {
                faceSession = null;
                throw e;
            });
        }
        const session = await faceSession;
        const n = 320 * 240;
        const x = new Float32Array(3 * n);
        for (let i = 0; i < n; i++) {
            x[i] = (d[i * 4] - 127) / 128;
            x[n + i] = (d[i * 4 + 1] - 127) / 128;
            x[2 * n + i] = (d[i * 4 + 2] - 127) / 128;
        }
        const out = await session.run({ input: new ort.Tensor('float32', x, [1, 3, 240, 320]) });
        const sc = out.scores.data;
        const bx = out.boxes.data;
        const order = [];
        for (let i = 0; i < sc.length / 2; i++) if (sc[2 * i + 1] >= 0.75) order.push(i);
        order.sort((a, b) => sc[2 * b + 1] - sc[2 * a + 1]);
        // Detector boxes are in 0..1 of 320 x 240; bring them back to 0..1 of rect.
        const box = (i) =>
            [0, 1, 2, 3].map(function (j) {
                const v = j % 2 ? (bx[4 * i + j] * 240 - oy) / (rect.h * k) : (bx[4 * i + j] * 320 - ox) / (rect.w * k);
                return Math.min(1, Math.max(0, v));
            });
        const iou = function (a, b) {
            const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
            const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
            const u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix * iy;
            return u > 0 ? (ix * iy) / u : 0;
        };
        const kept = [];
        for (const i of order) {
            if (kept.length >= 8) break;
            const b = box(i);
            if (kept.every((k) => iou(k, b) < 0.3)) kept.push(b);
        }
        const faces = kept
            .filter((b) => b[2] - b[0] > 0.01)
            .map((b) => ({ x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] }))
            .sort((a, b) => b.w * b.h - a.w * a.h);
        faceCache.set(key, faces);
        if (faceCache.size > 6) faceCache.delete(faceCache.keys().next().value);
        return faces;
    }

    async function inkMap(style, canvas, rect, res, onStatus, mm, photo) {
        if (!MODELS[style]) throw new Error('Unknown drawing style: ' + style);
        const main = await run(style, canvas, rect, res, onStatus);
        let found = [];
        try {
            found = await findFaces(canvas, rect);
        } catch (e) {
            console.warn('Face detection failed, drawing without it:', e);
        }
        const faces = [];
        for (let n = 0; n < found.length; n++) {
            const f = Object.assign({}, found[n]);
            faces.push(f);
            // About 7 map pixels per mm of face on paper; the main map may already have them.
            const target = Math.min(0.4 * res, Math.max(128, 7 * f.w * (mm || 190)));
            if (n >= 2) continue;
            const fw = f.w * rect.w;
            const s = 1.6 * Math.max(fw, f.h * rect.h);
            const cx = (f.x + f.w / 2) * rect.w;
            const cy = (f.y + f.h / 2) * rect.h;
            const x0 = Math.max(0, cx - s / 2);
            const y0 = Math.max(0, cy - s / 2);
            const x1 = Math.min(rect.w, cx + s / 2);
            const y1 = Math.min(rect.h, cy + s / 2);
            const r = Math.min(res, Math.max(256, Math.round((target * Math.max(x1 - x0, y1 - y0)) / fw)));
            onStatus && onStatus('Taking a closer look at the face' + (found.length > 1 ? 's' : '') + '...', 80);
            f.crop = { x: x0 / rect.w, y: y0 / rect.h, w: (x1 - x0) / rect.w, h: (y1 - y0) / rect.h };
            // Close-ups read the photo itself when we know where it sits, for its full detail.
            const cr = { x: rect.x + x0, y: rect.y + y0, w: x1 - x0, h: y1 - y0 };
            const p = photo && photo.img && photo.img.naturalWidth && photo.place;
            const src = p
                ? {
                      x: ((cr.x - p.x) * photo.img.naturalWidth) / p.w,
                      y: ((cr.y - p.y) * photo.img.naturalHeight) / p.h,
                      w: (cr.w * photo.img.naturalWidth) / p.w,
                      h: (cr.h * photo.img.naturalHeight) / p.h
                  }
                : cr;
            // Same thresholds as the page, so a face sits in its drawing.
            f.ink = Object.assign({}, await run('face', p ? photo.img : canvas, src, r, onStatus && ((m, pct) => onStatus(m, Math.max(pct, 80)))), { soft: main.soft });
        }
        return Object.assign({}, main, { faces: faces });
    }

    /**
     * Depth of the crop, for Depth contours: { w, h, data: Float32Array 0..1 with 1 the
     * nearest, ms }. Cached like the ink maps.
     */
    async function depthMap(canvas, rect, res, onStatus) {
        const px = inputPixels(canvas, rect, res, 14); // the model works in 14-pixel patches
        const key = 'depth|' + px.W + 'x' + px.H + '|' + hashPixels(px.data);
        if (cache.has(key)) return cache.get(key);
        const session = await loadSession('depth', onStatus);
        const ort = await loadOrt();
        onStatus && onStatus('Estimating depth (AI)...', 70);
        await new Promise(function (r) {
            setTimeout(r, 30);
        });
        const t0 = performance.now();
        const n = px.W * px.H;
        const x = new Float32Array(3 * n);
        const mean = [0.485, 0.456, 0.406];
        const std = [0.229, 0.224, 0.225];
        for (let i = 0; i < n; i++)
            for (let c = 0; c < 3; c++) x[c * n + i] = (px.data[i * 4 + c] / 255 - mean[c]) / std[c];
        const feeds = {};
        feeds[session.inputNames[0]] = new ort.Tensor('float32', x, [1, 3, px.H, px.W]);
        const out = (await session.run(feeds))[session.outputNames[0]];
        const h = out.dims[out.dims.length - 2];
        const w = out.dims[out.dims.length - 1];
        // Relative depth (bigger is nearer): stretch between the 1st and 99th percentiles.
        const y = out.data;
        const sorted = Float32Array.from(y).sort();
        const lo = sorted[Math.floor(sorted.length * 0.01)];
        const hi = sorted[Math.floor(sorted.length * 0.99)];
        const data = new Float32Array(w * h);
        for (let i = 0; i < data.length; i++) data[i] = Math.min(1, Math.max(0, (y[i] - lo) / (hi - lo || 1)));
        const result = { w: w, h: h, data: data, ms: Math.round(performance.now() - t0) };
        cache.set(key, result);
        if (cache.size > 6) cache.delete(cache.keys().next().value);
        return result;
    }

    return { inkMap: inkMap, depthMap: depthMap, MODELS: MODELS, MB: MB };
})();
