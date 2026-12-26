/**
 * Line Drawing Studio — Main application controller.
 * Wires together UI, processing pipeline (LineRender), GPU module, and editor.
 */
(function () {
    'use strict';

    // ── State ──
    let imageLoaded = false;
    let processing = false;
    // A change that came in while drawing; draw once more with it when the render ends.
    let rerunPending = false;
    let lastRenderResult = null;
    // Size and DPI of the sheet the canvas was last set up for.
    let canvasDim = null;
    let autoGenTimer = null;
    let autoGenDelay = 300; // Adaptive delay for auto-generate
    let contentRect = null; // Area of the canvas covered by the photo, inside the margin
    let photoPlace = null; // Where the whole photo sits on the canvas (px), before the margin clip
    let frameBox = null; // Size of the area inside the margin (px), for dragging the photo
    let paperReady = false;
    // 'photo' traces an image; 'pattern' draws a generated pattern (no image needed).
    let mode = 'photo';
    let cvPromise = null; // OpenCV loads only when a photo first needs it
    let patternTimer = null;
    let lastSnapshotAt = 0;
    const PATTERN_KEY = 'ld-pattern';
    // Pattern settings: the chosen generator, each generator's own values, and the seed.
    let pattern = { gen: 'flow', params: {}, seed: 4127 };
    // Settings for the photo generators (squiggle, spiral, sketch) in Photo mode.
    let waveParams = {};
    // Seed for Sketch; Reshuffle picks a new one for a fresh take on the same photo.
    let sketchSeed = 1;
    const PAPER_COLORS = {
        white: '#ffffff',
        paper: '#ffffff',
        cream: '#f3ecdc',
        kraft: '#c9a878',
        black: '#1b1b1d'
    };

    // Background removal state
    let bgRemovalLibrary = null; // Lazy-loaded @imgly/background-removal
    let penWidthTouched = false; // the person moved the pen width slider
    const SKETCH_PEN_MM = 0.5;
    let bgRemovalLoading = null; // Promise while the library is loading
    let originalImageSrc = null; // Store original before bg removal
    let bgRemovedImageSrc = null; // Store processed image

    // ── Presets ──
    const PRESETS = {
        sketch: {
            'opt-render-mode': 'sketch',
            'opt-stroke-width': 0.5,
            'opt-weight-var': 0
        },
        soft: {
            'opt-render-mode': 'lines',
            'opt-levels': 4,
            'opt-thresh-low': 30,
            'opt-thresh-high': 160,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 3.5,
            'opt-smooth-type': 'catmull-rom',
            'opt-tension': -0.5,
            'opt-stroke-width': 0.2,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': false,
            'opt-weight-var': 0.4
        },
        technical: {
            'opt-render-mode': 'lines',
            'opt-levels': 10,
            'opt-thresh-low': 15,
            'opt-thresh-high': 200,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 1,
            'opt-smooth-type': 'none',
            'opt-tension': 0,
            'opt-stroke-width': 0.15,
            'opt-edge-method': 'canny',
            'opt-hatch-enable': false,
            'opt-weight-var': 0
        },
        hatched: {
            'opt-render-mode': 'lines',
            'opt-levels': 3,
            'opt-thresh-low': 30,
            'opt-thresh-high': 150,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 2,
            'opt-smooth-type': 'catmull-rom',
            'opt-tension': -0.8,
            'opt-stroke-width': 0.15,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': true,
            'opt-hatch-type': 'cross',
            'opt-hatch-spacing': 6,
            'opt-hatch-angle': 45,
            'opt-hatch-brightness': 170,
            'opt-weight-var': 0
        },
        minimal: {
            'opt-render-mode': 'lines',
            'opt-levels': 2,
            'opt-thresh-low': 40,
            'opt-thresh-high': 120,
            'opt-simplify-method': 'visvalingam',
            'opt-tolerance': 6,
            'opt-smooth-type': 'geometric',
            'opt-tension': 0.5,
            'opt-stroke-width': 0.25,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': false,
            'opt-weight-var': 0
        },
        bold: {
            'opt-render-mode': 'lines',
            'opt-levels': 8,
            'opt-thresh-low': 10,
            'opt-thresh-high': 220,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 1.5,
            'opt-smooth-type': 'catmull-rom',
            'opt-tension': -0.6,
            'opt-stroke-width': 0.4,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': false,
            'opt-weight-var': 0.8
        }
    };

    // ── DOM refs (populated in init) ──
    const $ = (id) => document.getElementById(id);

    // ── Helpers ──
    // Photo-driven generators from patterns.js / sketch.js (squiggle, spiral, sketch).
    function isPhotoGen(renderMode) {
        var g = Patterns.GENERATORS[renderMode];
        return !!(g && g.img);
    }
    function show(el) {
        if (el) el.style.display = '';
    }
    function hide(el) {
        if (el) el.style.display = 'none';
    }

    function readOption(id) {
        const el = $(id);
        if (!el) return null;
        if (el.type === 'checkbox') return el.checked;
        if (el.type === 'range') return parseFloat(el.value);
        return el.value;
    }

    function setProgress(pct, text) {
        const bar = $('progress-bar');
        const fill = $('progress-fill');
        const label = $('progress-text');
        if (pct <= 0) {
            hide(bar);
            return;
        }
        show(bar);
        bar.classList.add('busy');
        fill.style.width = pct + '%';
        if (text) label.textContent = text;
    }

    // Resolves after the browser has painted, so a status set just before heavy
    // synchronous work actually shows up on screen.
    function nextPaint() {
        return new Promise(function (r) {
            requestAnimationFrame(function () {
                setTimeout(r, 0);
            });
        });
    }

    // Generate buttons show that a drawing is under way.
    function setGenerating(on) {
        var btn = $('btn-generate');
        btn.disabled = on;
        btn.textContent = on ? 'Generating\u2026' : 'Generate';
        var mob = $('btn-generate-mobile');
        mob.disabled = on;
        mob.classList.toggle('busy', on);
    }

    function setLoadingText(msg) {
        const el = $('loading-text');
        if (el) el.textContent = msg;
    }

    // ── Canvas dimensions (inches + DPI) ──
    // Millimetres per unit shown in the size fields.
    function unitMm() {
        return readOption('opt-units') === 'in' ? 25.4 : 1;
    }

    function getCanvasDimensions() {
        var k = unitMm();
        var wMm = (parseFloat($('opt-width').value) || 0) * k || 210;
        var hMm = (parseFloat($('opt-height').value) || 0) * k || 297;
        var dpi = parseInt(readOption('opt-dpi')) || 96;
        return {
            widthMm: wMm,
            heightMm: hMm,
            widthIn: wMm / 25.4,
            heightIn: hMm / 25.4,
            dpi: dpi,
            widthPx: Math.round((wMm / 25.4) * dpi),
            heightPx: Math.round((hMm / 25.4) * dpi)
        };
    }

    // Margin in inches, whatever units the field shows.
    function marginIn() {
        return ((readOption('opt-margin') || 0) * unitMm()) / 25.4;
    }

    // Pen width is set in millimetres; drawings use canvas pixels.
    function penWidthPx(dpi) {
        return ((readOption('opt-stroke-width') || 0.3) * dpi) / 25.4;
    }

    function penCount() {
        return parseInt(readOption('opt-pens')) || 1;
    }

    function penColors() {
        return PEN_IDS.map(function (id) {
            return readOption(id) || '#313639';
        });
    }

    var PEN_IDS = ['opt-stroke-color', 'opt-pen2-color', 'opt-pen3-color', 'opt-pen4-color'];

    // Color layers give each pen its own layer of the photo, so pens always split by layer.
    function colorLayersOn() {
        return mode === 'photo' && readOption('opt-render-mode') === 'colors';
    }
    function penSplitMode() {
        return colorLayersOn() ? 'layer' : readOption('opt-pen-split');
    }

    function paperColor() {
        var bg = readOption('opt-background');
        if (bg === 'custom') return readOption('opt-bg-color');
        if (bg === 'transparent') return null;
        return PAPER_COLORS[bg] || '#ffffff';
    }

    function updatePixelReadout() {
        var dim = getCanvasDimensions();
        $('dim-pixel-readout').textContent = dim.widthPx + ' x ' + dim.heightPx;
    }

    // ── Image size validation ──
    function validateImageSize(imgElement, file) {
        return new Promise(function (resolve, reject) {
            // Check file size first (before full load)
            var MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB (handles 48MP iPhone Pro photos)
            if (file && file.size > MAX_FILE_SIZE) {
                reject({
                    type: 'file_size',
                    message:
                        'File too large (' +
                        (file.size / 1024 / 1024).toFixed(1) +
                        'MB). Maximum: 25MB',
                    size: file.size
                });
                return;
            }

            // Check dimensions after image loads
            // Supports iPhone (3024x4032 = 12MP), iPhone Pro (8064x6048 = 48MP), and DSLRs
            var MAX_DIMENSION = 8192; // 8K images
            var MAX_PIXELS = 50 * 1000000; // 50 megapixels

            var checkDimensions = function () {
                var pixels = imgElement.naturalWidth * imgElement.naturalHeight;
                var maxDim = Math.max(imgElement.naturalWidth, imgElement.naturalHeight);

                if (pixels > MAX_PIXELS || maxDim > MAX_DIMENSION) {
                    reject({
                        type: 'dimensions',
                        message:
                            'Image too large (' +
                            imgElement.naturalWidth +
                            'x' +
                            imgElement.naturalHeight +
                            'px). Maximum: ' +
                            MAX_DIMENSION +
                            'px per side or ' +
                            (MAX_PIXELS / 1000000).toFixed(1) +
                            ' megapixels total.',
                        width: imgElement.naturalWidth,
                        height: imgElement.naturalHeight
                    });
                    return;
                }

                resolve();
            };

            // If image already loaded, check immediately
            if (imgElement.complete && imgElement.naturalWidth > 0) {
                checkDimensions();
            } else {
                // Otherwise wait for load
                imgElement.addEventListener('load', checkDimensions, { once: true });
            }
        });
    }

    // ── Image loading ──
    function loadImage(src, file) {
        var img = $('source-img');
        img.src = src;

        validateImageSize(img, file)
            .then(function () {
                imageLoaded = true;
                $('preview-img').src = img.src;
                show($('source-preview'));
                hide($('drop-zone'));
                hide($('empty-state'));
                show($('canvas-wrapper'));

                // Store original image and reset background removal state
                if (bgRemovedImageSrc) URL.revokeObjectURL(bgRemovedImageSrc);
                originalImageSrc = src;
                bgRemovedImageSrc = null;
                $('opt-remove-bg').checked = false;
                updateBgRemovalStatus(null, false);
                show($('bg-removal-section'));
                show($('image-position-section'));
                hide($('frame-empty'));
                // A new photo starts square to the paper, with its own look.
                setControls(Object.assign({}, FRAME_DEFAULTS, LOOK_DEFAULTS), true);

                setupCanvas();
                // Start fetching the image library now, so tracing is ready sooner.
                ensureOpenCV().catch(function () {});
                if (readOption('opt-auto-generate')) scheduleAutoGenerate();
            })
            .catch(function (error) {
                alert(error.message + '\n\nTry a smaller image.');
                console.error('Image validation failed:', error);
                imageLoaded = false;
                // Reset to allow trying again
                img.src = '';
            });

        img.onerror = function () {
            console.error('Failed to load image');
            alert('That image could not be opened. Try a different file.');
            imageLoaded = false;
        };
    }

    // ── Canvas setup (called on load AND on dimension/margin changes) ──
    function setupCanvas(opts) {
        var img = $('source-img');
        var usePhoto = mode === 'photo' && imageLoaded && img.naturalWidth;
        if (mode === 'photo' && !usePhoto) return;

        var dim = getCanvasDimensions();
        var prevDim = canvasDim;
        forgetRawDrawing();

        // Draw to input canvas with selected fit mode
        var cInput = $('c-input');
        cInput.width = dim.widthPx;
        cInput.height = dim.heightPx;
        var ctx = cInput.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, dim.widthPx, dim.heightPx);

        var margin = marginIn() * dim.dpi;
        var drawW = dim.widthPx - margin * 2;
        var drawH = dim.heightPx - margin * 2;

        photoPlace = null;
        if (usePhoto) {
            drawPhoto(ctx, img, dim, margin, drawW, drawH);
        } else {
            contentRect = { x: margin, y: margin, w: Math.max(0, drawW), h: Math.max(0, drawH) };
        }
        // While the photo is dragged, only the photo under the drawing moves.
        if (opts && opts.photoOnly) return;
        finishCanvasSetup(opts, dim, prevDim, cInput);
    }

    // The photo as the drawing sees it: its look applied, then mirrored and turned. It is
    // the <img> itself when nothing is changed, else a canvas that stands in for one.
    var PHOTO_MAX_PX = 2400; // shortcut: look and turn work at this size, raise it if close-ups look soft
    var LOOK_KEYS = ['brightness', 'contrast', 'midtones', 'black', 'white', 'saturation', 'sharpness', 'invert'];
    var photoCache = {};

    function readLook() {
        var o = {};
        LOOK_KEYS.forEach(function (k) {
            o[k] = readOption('opt-look-' + k);
        });
        return o;
    }

    function photoSource() {
        var img = $('source-img');
        var deg = readOption('opt-image-rotate') || 0;
        var flip = !!readOption('opt-image-flip');
        var look = readLook();
        var plain = Photo.isNeutral(look);
        if (!deg && !flip && plain) return img;
        var lookKey = img.src + '|' + JSON.stringify(look);
        var key = lookKey + '|' + deg + '|' + flip;
        if (photoCache.key === key) return photoCache.src;

        var k = Math.min(1, PHOTO_MAX_PX / Math.max(img.naturalWidth, img.naturalHeight));
        var w = Math.max(1, Math.round(img.naturalWidth * k));
        var h = Math.max(1, Math.round(img.naturalHeight * k));
        var base = img;
        // The look goes on the upright photo, so sharpening never smears the turned edges.
        if (!plain) {
            if (photoCache.lookKey !== lookKey) {
                var c = document.createElement('canvas');
                c.width = w;
                c.height = h;
                var cctx = c.getContext('2d', { willReadFrequently: true });
                cctx.drawImage(img, 0, 0, w, h);
                var d = cctx.getImageData(0, 0, w, h);
                Photo.adjust(d.data, w, h, look);
                cctx.putImageData(d, 0, 0);
                photoCache.lookKey = lookKey;
                photoCache.look = c;
            }
            base = photoCache.look;
        }
        var out = base;
        if (deg || flip) {
            var th = (deg * Math.PI) / 180;
            var cs = Math.abs(Math.cos(th));
            var sn = Math.abs(Math.sin(th));
            out = document.createElement('canvas');
            out.width = Math.max(1, Math.round(w * cs + h * sn));
            out.height = Math.max(1, Math.round(w * sn + h * cs));
            var octx = out.getContext('2d');
            octx.translate(out.width / 2, out.height / 2);
            octx.rotate(th);
            if (flip) octx.scale(-1, 1);
            octx.drawImage(base, -w / 2, -h / 2, w, h);
        }
        // Stand in for an <img> where the drawing code reads one (face close-ups, cut-out).
        out.naturalWidth = out.width;
        out.naturalHeight = out.height;
        out.src = key;
        photoCache.key = key;
        photoCache.src = out;
        return out;
    }

    // Draw the photo into the input canvas with the chosen fit, zoom, turn and offset,
    // inside the margin.
    function drawPhoto(ctx, img, dim, margin, drawW, drawH) {
        var src = photoSource();
        var th = ((readOption('opt-image-rotate') || 0) * Math.PI) / 180;
        var cs = Math.abs(Math.cos(th));
        var sn = Math.abs(Math.sin(th));
        var w0 = img.naturalWidth;
        var h0 = img.naturalHeight;
        // The turned photo's bounding box, which is what src holds.
        var bw = w0 * cs + h0 * sn;
        var bh = w0 * sn + h0 * cs;
        var scale =
            readOption('opt-image-fit') === 'contain'
                ? Math.min(drawW / bw, drawH / bh)
                : // Fill: big enough that the turned photo still covers the area with no corners.
                  Math.max((drawW * cs + drawH * sn) / w0, (drawW * sn + drawH * cs) / h0);
        scale *= (readOption('opt-image-scale') || 100) / 100;
        frameBox = { w: drawW, h: drawH };

        var imgW = bw * scale;
        var imgH = bh * scale;
        var x = margin + (drawW - imgW) / 2 + ((readOption('opt-image-x') || 0) / 100) * drawW;
        var y = margin + (drawH - imgH) / 2 + ((readOption('opt-image-y') || 0) / 100) * drawH;
        // Keep the photo inside the margin so nothing is traced in the plotter's safe area.
        ctx.save();
        ctx.beginPath();
        ctx.rect(margin, margin, drawW, drawH);
        ctx.clip();
        ctx.drawImage(src, x, y, imgW, imgH);
        ctx.restore();
        photoPlace = { x: x, y: y, w: imgW, h: imgH };

        // The drawable area is where the photo and the margin box overlap.
        var cx0 = Math.max(margin, x);
        var cy0 = Math.max(margin, y);
        var cx1 = Math.min(margin + drawW, x + imgW);
        var cy1 = Math.min(margin + drawH, y + imgH);
        contentRect = { x: cx0, y: cy0, w: Math.max(0, cx1 - cx0), h: Math.max(0, cy1 - cy0) };
    }

    function finishCanvasSetup(opts, dim, prevDim, cInput) {
        var keptDrawing = false;
        // Setup output canvas
        var cOutput = $('c-output');
        cOutput.style.width = dim.widthPx + 'px';
        cOutput.style.height = dim.heightPx + 'px';

        // Set input canvas CSS dimensions to match output
        cInput.style.width = dim.widthPx + 'px';
        cInput.style.height = dim.heightPx + 'px';

        // Set up Paper.js once; later size changes resize the same view instead of
        // stacking extra projects and views on one canvas.
        if (!paperReady) {
            cOutput.width = dim.widthPx;
            cOutput.height = dim.heightPx;
            paper.setup(cOutput);
            paperReady = true;
        } else {
            var layer = paper.project.activeLayer;
            var hasDrawing = layer.children.length > 0;
            if (opts && opts.keepDrawing && hasDrawing && prevDim) {
                // A DPI change only changes the pixel scale, so keep the drawing and
                // resize it to the new scale instead of wiping it.
                scaleDrawing(dim.dpi / prevDim.dpi);
                keptDrawing = true;
            } else {
                layer.removeChildren();
                lastRenderResult = null;
                $('layer-list').innerHTML = '';
            }
            // Saved undo steps are at the old size, so they no longer fit.
            if (hasDrawing && Editor.initialized) Editor.clearHistory();
        }
        canvasDim = dim;

        // Keep the wrapper's aspect ratio; fitCanvasToView sets its on-screen size.
        var wrapper = $('canvas-wrapper');
        var aspectRatio = dim.widthPx / dim.heightPx;
        wrapper.style.aspectRatio = aspectRatio.toFixed(4);

        Editor.init({
            onSelectionChange: updateSelectionInfo,
            onHistoryChange: function () {
                updateHistoryButtons();
                // An edit or undo: the drawing kept before cleanup no longer matches.
                forgetRawDrawing();
            },
            onZoomChange: function () {
                updateZoomLabel.apply(null, arguments);
                if (typeof Ripple !== 'undefined') Ripple.drawMarkers();
            },
            onRestore: function () {
                forgetRawDrawing();
                updateLayers();
                updateStats();
            }
        });

        // Ripple style: centers placed on the photo redraw the drawing when they change.
        if (typeof Ripple !== 'undefined') {
            Ripple.attach({
                rect: function () {
                    return mode === 'photo' && imageLoaded ? contentRect : null;
                },
                redraw: function redrawRipple() {
                    if (mode !== 'photo' || !imageLoaded) return;
                    if (processing) setTimeout(redrawRipple, 150);
                    else generate();
                }
            });
            Ripple.setActive(mode === 'photo' && readOption('opt-render-mode') === 'ripple');
            Ripple.drawMarkers();
        }
        updateMoveButton();

        fitCanvasToView();

        $('btn-generate').disabled = false;

        if (keptDrawing) {
            updateLayers();
            updateStats();
            showNotice('Drawing kept. Press Generate to trace again at this DPI.');
        } else if (mode === 'pattern') {
            // No photo under a pattern.
            $('c-input').classList.add('hide-source');
            $('btn-toggle-source').classList.remove('active');
        } else {
            // Show source image overlay by default (toggle button starts active)
            $('c-input').classList.remove('hide-source');
            $('btn-toggle-source').classList.add('active');
        }

        applyBackground();
    }

    // Scale the drawing about the sheet's top-left corner so it covers the same part of
    // the page at a new DPI. Pen widths are in canvas pixels, so they scale too and keep
    // their width on paper.
    function scaleDrawing(f) {
        if (!f || f === 1) return;
        var origin = new paper.Point(0, 0);
        paper.project.activeLayer.children.forEach(function (item) {
            var widths = item.getItems({ class: paper.Path }).map(function (p) {
                return [p, p.strokeWidth];
            });
            item.scale(f, origin);
            widths.forEach(function (pw) {
                pw[0].strokeWidth = pw[1] * f;
            });
        });
    }

    // ── Background Removal (lazy-loaded) ──
    // The library's own imports (onnxruntime-web, zod, lodash, ndarray) are resolved by
    // the import map in index.html. jsDelivr's +esm bundle can't be used: its lodash
    // build has no named "memoize" export, so the import fails. The model and
    // WebAssembly files come from the library's own default location.
    var BG_REMOVAL_URL = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.4.5/dist/index.mjs';

    async function loadBackgroundRemovalLibrary() {
        if (bgRemovalLibrary) return bgRemovalLibrary;
        if (!bgRemovalLoading) {
            bgRemovalLoading = import(BG_REMOVAL_URL)
                .then(function (module) {
                    bgRemovalLibrary = module.removeBackground;
                    return bgRemovalLibrary;
                })
                .finally(function () {
                    bgRemovalLoading = null;
                });
        }
        return bgRemovalLoading;
    }

    // The library takes a Blob, not an <img>, so redraw the photo into a PNG first.
    // That also covers any format the browser can show (the library itself only
    // decodes PNG, JPEG and WebP). Very large photos are scaled down to keep memory
    // in check; 4096 px still covers an A3 sheet at 300 DPI on its short side.
    function imageToPngBlob(src) {
        return new Promise(function (resolve, reject) {
            var img = new Image();
            img.onload = function () {
                var maxSide = 4096;
                var k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
                var c = document.createElement('canvas');
                c.width = Math.max(1, Math.round(img.naturalWidth * k));
                c.height = Math.max(1, Math.round(img.naturalHeight * k));
                c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                c.toBlob(function (blob) {
                    if (blob) resolve(blob);
                    else reject(new Error('Could not read the photo.'));
                }, 'image/png');
            };
            img.onerror = function () {
                reject(new Error('Could not read the photo.'));
            };
            img.src = src;
        });
    }

    function bgProgress(key, current, total) {
        if (!total) return;
        var pct = Math.round((current / total) * 100);
        if (key.indexOf('fetch:') === 0) {
            updateBgRemovalStatus('Downloading the AI model (first time only)... ' + pct + '%', true);
        } else if (key.indexOf('compute:') === 0) {
            updateBgRemovalStatus('Removing background...', true);
        }
    }

    async function removeImageBackground(src) {
        try {
            updateBgRemovalStatus('Loading the AI model...', true);
            const removeBackground = await loadBackgroundRemovalLibrary();
            const input = await imageToPngBlob(src);
            updateBgRemovalStatus('Removing background...', true);

            // Run on the page, not in a worker: the worker would have to load from the
            // CDN, which browsers don't allow from another site.
            const blob = await removeBackground(input, {
                progress: bgProgress,
                proxyToWorker: false
            });

            updateBgRemovalStatus('Background removed', false);
            return URL.createObjectURL(blob);
        } catch (error) {
            console.error('Background removal failed:', error);
            var message =
                "Couldn't remove the background. Check your connection, reload the page and try again.";
            // Add ?debug to the page address to see the technical reason here as well.
            if (/[?&]debug\b/.test(location.search)) {
                message += ' (' + (error && error.message ? error.message : String(error)) + ')';
            }
            updateBgRemovalStatus(message, false, true);
            throw error;
        }
    }

    function updateBgRemovalStatus(message, isLoading, isError) {
        const statusDiv = $('bg-removal-status');
        const messageSpan = $('bg-removal-message');
        if (!statusDiv || !messageSpan) return;

        if (message) {
            messageSpan.textContent = isLoading || isError ? message : '\u2713 ' + message;
            statusDiv.style.color = isError ? 'var(--danger)' : '';
            show(statusDiv);
        } else {
            hide(statusDiv);
        }
    }

    // Swap the photo the drawing is traced from, then redraw once it has loaded.
    function swapSourceImage(src) {
        var sourceImg = $('source-img');
        var hadDrawing = liveGroups().length > 0;
        $('preview-img').src = src;
        sourceImg.src = src;
        return sourceImg
            .decode()
            .catch(function () {})
            .then(function () {
                setupCanvas();
                if (readOption('opt-auto-generate')) scheduleAutoGenerate();
                else if (hadDrawing) generate();
            });
    }

    function fitCanvasToView() {
        const wrapper = $('canvas-wrapper');
        const area = $('canvas-area');
        if (!wrapper || !area || !paperReady || !canvasDim) return;

        var dim = canvasDim;
        wrapper.style.transform = 'none';

        // Show the whole sheet at a size that fits the screen. The canvases keep their
        // full pixel size for tracing and export; only their on-screen size shrinks.
        var areaW = area.clientWidth - 40;
        var areaH = area.clientHeight - 40;
        var k = Math.min(1, areaW / dim.widthPx, areaH / dim.heightPx);
        if (!(k > 0)) k = 1;
        var w = Math.max(1, Math.round(dim.widthPx * k));
        var h = Math.max(1, Math.round(dim.heightPx * k));

        ['canvas-wrapper', 'c-input', 'c-output'].forEach(function (id) {
            $(id).style.width = w + 'px';
            $(id).style.height = h + 'px';
        });
        paper.view.viewSize = new paper.Size(w, h);

        if (Editor.initialized) {
            Editor.setArtboardSize(dim.widthPx, dim.heightPx);
            Editor.zoomTo(w / dim.widthPx);
        }
        paper.view.center = new paper.Point(dim.widthPx / 2, dim.heightPx / 2);
    }

    // ── Background handling ──
    function applyBackground() {
        const cOutput = $('c-output');
        const bg = readOption('opt-background');
        cOutput.style.backgroundColor = '';

        cOutput.style.backgroundColor = bg === 'transparent' ? 'transparent' : paperColor();
        applyInkPreview();
    }

    // Ink preview: pens drawn slightly see-through so overlapping colours mix the way
    // ink does on paper (lighter inks add up on black paper).
    function applyInkPreview() {
        if (!paper.project) return;
        var on = readOption('opt-ink-preview');
        var dark = readOption('opt-background') === 'black';
        liveGroups().forEach(function (g) {
            g.opacity = on ? 0.8 : 1;
            g.blendMode = on ? (dark ? 'screen' : 'multiply') : 'normal';
        });
        paper.view.draw();
    }

    // ── Generation ──
    function generate() {
        if (mode === 'pattern') {
            if (processing) return;
            processing = true;
            setGenerating(true);
            setProgress(40, 'Drawing the pattern...');
            nextPaint()
                .then(generatePattern)
                .finally(function () {
                    processing = false;
                    setGenerating(false);
                    if (performance.now() - noticeAt > 200) setProgress(0);
                });
            return;
        }
        if (!imageLoaded) return;
        if (processing) {
            rerunPending = true;
            return;
        }
        processing = true;
        setGenerating(true);
        setProgress(5, 'Starting...');

        // Regenerating can be undone back to the previous drawing.
        if (liveGroups().length) Editor.saveSnapshot();

        // Don't reset zoom/pan - preserve user's view state during regeneration

        // Collect options from UI
        var dim = getCanvasDimensions();
        var renderMode = readOption('opt-render-mode') || 'lines';

        var strokePx = penWidthPx(dim.dpi);
        const options = {
            inputCanvas: $('c-input'),
            margin: marginIn(),
            dpi: dim.dpi,
            contentRect: contentRect,
            strokeColor: readOption('opt-stroke-color'),
            strokeWidth: strokePx,
            onProgress: function (pct) {
                setProgress(pct, 'Processing... ' + pct + '%');
            }
        };

        // Add mode-specific options
        if (renderMode === 'stippling') {
            options.dotDensity = readOption('opt-dot-density');
            options.minDotSize = readOption('opt-min-dot-size');
            options.maxDotSize = readOption('opt-max-dot-size');
            options.distribution = readOption('opt-dot-distribution');
            // Stippling sizes its dots for 96 DPI and scales them itself.
            options.strokeWidth = (strokePx * 96) / dim.dpi;
        } else if (isPhotoGen(renderMode)) {
            // Squiggle, spiral and sketch take their settings from waveParams.
        } else if (renderMode === 'blind-contour') {
            // Blind contour now uses same parameters as lines mode
            options.levels = readOption('opt-levels');
            options.threshLow = readOption('opt-thresh-low');
            options.threshHigh = readOption('opt-thresh-high');
            options.minPoints = readOption('opt-min-points');
            options.edgeMethod = readOption('opt-edge-method');
            options.simplifyMethod = readOption('opt-simplify-method');
            options.tolerance = readOption('opt-tolerance');
        } else {
            options.levels = readOption('opt-levels');
            options.threshLow = readOption('opt-thresh-low');
            options.threshHigh = readOption('opt-thresh-high');
            options.minPoints = readOption('opt-min-points');
            options.edgeMethod = readOption('opt-edge-method');
            options.simplifyMethod = readOption('opt-simplify-method');
            options.tolerance = readOption('opt-tolerance');
            options.smoothType = readOption('opt-smooth-type');
            options.tension = readOption('opt-tension');
            options.useGPU = readOption('opt-gpu');
            options.hatchEnabled = readOption('opt-hatch-enable');
            options.hatchType = readOption('opt-hatch-type');
            options.hatchSpacing = readOption('opt-hatch-spacing');
            options.hatchAngle = readOption('opt-hatch-angle');
            options.hatchDirection = readOption('opt-hatch-direction');
            options.hatchBrightness = readOption('opt-hatch-brightness');
        }

        // Let the progress bar paint before the renderer starts its work.
        nextPaint()
            .then(function () {
                if (renderMode === 'stippling')
                    return readOption('opt-one-line')
                        ? renderOneLine()
                        : LineRender.renderStippling(options);
                if (isPhotoGen(renderMode)) return renderWave(renderMode);
                // Contour tracing needs OpenCV, which is only fetched once a photo is used.
                if (typeof cv === 'undefined' || !cv.Mat) setProgress(3, 'Loading image tools...');
                return ensureOpenCV().then(function () {
                    return renderMode === 'blind-contour'
                        ? LineRender.renderBlindContour(options)
                        : LineRender.render(options);
                });
            })
            .then(function (result) {
                // Pen split, cleanup and layers below run in one go; show that first.
                setProgress(96, 'Finishing up...');
                return nextPaint().then(function () {
                    return result;
                });
            })
            .then(function (result) {
                lastRenderResult = result;
                var weightVar = readOption('opt-weight-var');
                if (weightVar > 0 && (renderMode === 'lines' || renderMode === 'blind-contour')) {
                    applyWeightVariation(result, $('c-input'), strokePx, weightVar);
                }
                // Remember each line's own layer, so pens can be split and joined again later.
                liveGroups().forEach(function (g, gi) {
                    g.children.forEach(function (p) {
                        if (p.data.layer == null) {
                            p.data.layer = gi;
                            p.data.layerName = g.name;
                        }
                    });
                });
                applyPenSplit();
                updateStats(result);
                updateLayers(result);
                decorate(true);
                if (typeof Ripple !== 'undefined') Ripple.drawMarkers();
                // Hide the photo overlay so the drawing itself is visible.
                $('c-input').classList.add('hide-source');
                $('btn-toggle-source').classList.remove('active');
                if (result.note) {
                    showNotice(result.note);
                } else if (!result.totalPaths) {
                    showNotice(
                        'No lines found. Try widening the threshold range or lowering Min Points.'
                    );
                }
            })
            .catch(function (err) {
                console.error('Render error:', err);
                var msg = err && err.message ? err.message : String(err);
                showNotice('Generate failed: ' + msg + '. Try a lower DPI or fewer levels.');
            })
            .finally(function () {
                processing = false;
                setGenerating(false);
                // Leave a notice from this render up; it hides itself.
                if (performance.now() - noticeAt > 200) setProgress(0);
                if (rerunPending) {
                    rerunPending = false;
                    if (mode !== 'pattern') generate();
                }
            });
    }

    // Short-lived message in the progress bar area, instead of silent failures.
    var noticeTimer = null;
    var noticeAt = -1e9;
    function showNotice(text) {
        noticeAt = performance.now();
        var bar = $('progress-bar');
        var label = $('progress-text');
        if (!bar || !label) return;
        clearTimeout(noticeTimer);
        show(bar);
        bar.classList.remove('busy');
        $('progress-fill').style.width = '0%';
        label.textContent = text;
        noticeTimer = setTimeout(function () {
            if (!processing) hide(bar);
        }, 5000);
    }

    // ── OpenCV, loaded on first use ──
    function ensureOpenCV() {
        if (typeof cv !== 'undefined' && cv.Mat) return Promise.resolve();
        if (cvPromise) return cvPromise;
        cvPromise = new Promise(function (resolve, reject) {
            var started = Date.now();
            function wait() {
                if (typeof cv !== 'undefined' && cv.Mat) return resolve();
                if (Date.now() - started > 90000) {
                    cvPromise = null;
                    return reject(new Error('The image library took too long to load'));
                }
                setTimeout(wait, 150);
            }
            var s = document.createElement('script');
            s.src = './js/opencv.js';
            s.async = true;
            s.onload = wait;
            s.onerror = function () {
                cvPromise = null;
                s.remove();
                reject(new Error('The image library could not be loaded'));
            };
            document.head.appendChild(s);
        });
        return cvPromise;
    }

    // ── Squiggle and spiral (one-line drawings from a photo) ──

    // Darkness 0..1 of the photo at a point in mm, with the photo's tones stretched so
    // its darkest 1% reads as black and its lightest 1% as white.
    function makeDarkFn(canvas, dpi, rect) {
        var w = canvas.width;
        var h = canvas.height;
        var data = canvas
            .getContext('2d', { willReadFrequently: true })
            .getImageData(0, 0, w, h).data;
        var L = new Float32Array(w * h);
        for (var i = 0; i < w * h; i++) {
            L[i] = (0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]) / 255;
        }
        var H = new Uint32Array(256);
        var count = 0;
        var x0 = Math.floor(rect.x);
        var y0 = Math.floor(rect.y);
        var x1 = Math.min(w, Math.ceil(rect.x + rect.w));
        var y1 = Math.min(h, Math.ceil(rect.y + rect.h));
        for (var y = y0; y < y1; y += 2) {
            for (var x = x0; x < x1; x += 2) {
                H[Math.min(255, (L[x + y * w] * 255) | 0)]++;
                count++;
            }
        }
        var cut = count * 0.01;
        var lo = 0;
        var hi = 255;
        var acc = 0;
        for (; lo < 255 && acc + H[lo] <= cut; lo++) acc += H[lo];
        acc = 0;
        for (; hi > 0 && acc + H[hi] <= cut; hi--) acc += H[hi];
        var loV = hi - lo < 10 ? 0 : lo / 255;
        var span = hi - lo < 10 ? 1 : Math.max(0.04, (hi + 1) / 255 - loV);
        var k = dpi / 25.4;
        return function (xm, ym) {
            var u = Math.floor(xm * k);
            var v = Math.floor(ym * k);
            if (u < x0 || v < y0 || u >= x1 || v >= y1) return 0;
            var l = (L[u + v * w] - loV) / span;
            return 1 - Math.min(1, Math.max(0, l));
        };
    }

    // The photo's colour [r, g, b] (0..1) at a point in mm, from a grid of small cells
    // (about 0.25 mm) softened by a few blur passes; null outside the photo.
    function makeColorFn(canvas, dpi, rect, soft) {
        var w = canvas.width;
        var h = canvas.height;
        var data = canvas
            .getContext('2d', { willReadFrequently: true })
            .getImageData(0, 0, w, h).data;
        var k = dpi / 25.4;
        var cell = Math.max(1, Math.round(k * 0.25));
        var x0 = Math.max(0, Math.floor(rect.x));
        var y0 = Math.max(0, Math.floor(rect.y));
        var x1 = Math.min(w, Math.ceil(rect.x + rect.w));
        var y1 = Math.min(h, Math.ceil(rect.y + rect.h));
        var gw = Math.max(1, Math.ceil((x1 - x0) / cell));
        var gh = Math.max(1, Math.ceil((y1 - y0) / cell));
        var G = new Float32Array(gw * gh * 3);
        var sub = Math.max(1, Math.floor(cell / 3));
        for (var gy = 0; gy < gh; gy++) {
            for (var gx = 0; gx < gw; gx++) {
                var r = 0;
                var g = 0;
                var b = 0;
                var n = 0;
                var ey = Math.min(y1, y0 + (gy + 1) * cell);
                var ex = Math.min(x1, x0 + (gx + 1) * cell);
                for (var y = y0 + gy * cell; y < ey; y += sub) {
                    for (var x = x0 + gx * cell; x < ex; x += sub) {
                        var i = (x + y * w) * 4;
                        // See-through pixels (a removed background) read as white paper.
                        var a = data[i + 3] / 255;
                        r += (data[i] * a) / 255 + 1 - a;
                        g += (data[i + 1] * a) / 255 + 1 - a;
                        b += (data[i + 2] * a) / 255 + 1 - a;
                        n++;
                    }
                }
                var o = (gx + gy * gw) * 3;
                G[o] = n ? r / n : 1;
                G[o + 1] = n ? g / n : 1;
                G[o + 2] = n ? b / n : 1;
            }
        }
        for (var pass = 0; pass < (soft | 0); pass++) {
            var B = new Float32Array(G.length);
            for (var yy = 0; yy < gh; yy++) {
                for (var xx = 0; xx < gw; xx++) {
                    var sr = 0;
                    var sg = 0;
                    var sb = 0;
                    var c = 0;
                    for (var dy = -1; dy <= 1; dy++) {
                        var ny = yy + dy;
                        if (ny < 0 || ny >= gh) continue;
                        for (var dx = -1; dx <= 1; dx++) {
                            var nx = xx + dx;
                            if (nx < 0 || nx >= gw) continue;
                            var q = (nx + ny * gw) * 3;
                            sr += G[q];
                            sg += G[q + 1];
                            sb += G[q + 2];
                            c++;
                        }
                    }
                    var t = (xx + yy * gw) * 3;
                    B[t] = sr / c;
                    B[t + 1] = sg / c;
                    B[t + 2] = sb / c;
                }
            }
            G = B;
        }
        return function (xm, ym) {
            var u = Math.floor((xm * k - x0) / cell);
            var v = Math.floor((ym * k - y0) / cell);
            if (u < 0 || v < 0 || u >= gw || v >= gh) return null;
            var o2 = (u + v * gw) * 3;
            return [G[o2], G[o2 + 1], G[o2 + 2]];
        };
    }

    function renderWave(kind) {
        var t0 = performance.now();
        var dim = canvasDim;
        var k = dim.dpi / 25.4;
        var gen = Patterns.GENERATORS[kind];
        var box = {
            x: contentRect.x / k,
            y: contentRect.y / k,
            w: contentRect.w / k,
            h: contentRect.h / k
        };
        if (box.w < 1 || box.h < 1) return Promise.reject(new Error('The photo is outside the margin'));
        var params = Object.assign({}, waveParams[kind]);
        // Sketch draws from a line-art map made by a small neural network (lineart.js).
        var prepare = Promise.resolve();
        if (gen.needsInk && gen.needsInk(params) && typeof LineArt !== 'undefined') {
            prepare = LineArt.inkMap(
                params.style,
                $('c-input'),
                contentRect,
                params.res,
                function (msg, pct) {
                    setProgress(pct, msg);
                },
                box.w,
                { img: photoSource(), place: photoPlace }
            )
                .then(function (ink) {
                    params._ink = ink;
                })
                .catch(function (e) {
                    console.error('Line-art model error:', e);
                    params._inkError =
                        'The drawing model could not load, so this uses the Flow style. ' +
                        ((e && e.message) || '');
                });
        }
        if (gen.needsDepth && typeof LineArt !== 'undefined') {
            prepare = LineArt.depthMap($('c-input'), contentRect, +params.res, function (msg, pct) {
                setProgress(pct, msg);
            })
                .then(function (map) {
                    params._depth = map;
                })
                .catch(function (e) {
                    console.error('Depth model error:', e);
                    params._depthError = 'The depth model could not load. ' + ((e && e.message) || '');
                });
        }
        if (gen.needsColor) {
            params._rgb = makeColorFn($('c-input'), dim.dpi, contentRect, params.soft);
            params._pens = penColors();
            params._paper = paperColor() || '#ffffff';
            params._count = penCount();
        }
        return prepare
            .then(function () {
                setProgress(90, 'Drawing strokes...');
                return nextPaint();
            })
            .then(function () {
                var dark = makeDarkFn($('c-input'), dim.dpi, contentRect);
                var seed = gen.seeded ? sketchSeed : 1;
                var res = Patterns.generate(kind, params, seed, box, dark);
                var result = drawPolylines(
                    res.lines,
                    box,
                    seed,
                    gen.name,
                    t0,
                    res.layerNames || gen.layers
                );
                result.note = res.note;
                return result;
            });
    }

    // Stippling with the dots joined into one line per pen (js/oneline.js).
    function renderOneLine() {
        var t0 = performance.now();
        var dpi = canvasDim.dpi;
        var k = dpi / 25.4;
        var box = {
            x: contentRect.x / k,
            y: contentRect.y / k,
            w: contentRect.w / k,
            h: contentRect.h / k
        };
        if (box.w < 1 || box.h < 1) return Promise.reject(new Error('The photo is outside the margin'));
        // About a million cells whatever the paper size.
        var cell = Math.sqrt((box.w * box.h) / 1e6);
        var W = Math.floor(box.w / cell);
        var H = Math.floor(box.h / cell);
        var darkAt = makeDarkFn($('c-input'), dpi, contentRect);
        var dark = new Float32Array(W * H);
        for (var v = 0; v < H; v++)
            for (var u = 0; u < W; u++)
                dark[u + v * W] = darkAt(box.x + (u + 0.5) * cell, box.y + (v + 0.5) * cell);
        var want = readOption('opt-line-dots');
        var dots = { W: W, H: H, dark: dark, cell: cell, pen: penWidthPx(dpi) / k, count: want };
        return OneLine.call('dots', dots, function (p) {
            setProgress(10 + p * 50, 'Placing the dots...');
        }).then(function (pts) {
            var pens = freePens().length;
            var pick = Patterns.penPicker(pens, penSplitMode(), box, 1);
            var perPen = [];
            for (var i = 0; i < pens; i++) perPen.push([]);
            pts.forEach(function (q, j) {
                var p = [box.x + q[0] * cell, box.y + q[1] * cell];
                perPen[pick(j, p[0], p[1], 0)].push(p);
            });
            var lines = [];
            // Does the way from a to b spend over 2 mm on ground that is another pen's?
            function leaves(a, b, pen) {
                var n = Math.floor(Math.hypot(b[0] - a[0], b[1] - a[1]));
                var off = 0;
                for (var i = 1; i < n; i++) {
                    var t = i / n;
                    if (pick(0, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, 0) !== pen) off++;
                }
                return off > 2;
            }
            return perPen
                .reduce(function (last, own, pen) {
                    return last.then(function () {
                        if (own.length < 2) return null;
                        var before = lines.length;
                        return OneLine.call('tour', own, function (p) {
                            setProgress(60 + ((pen + p) / pens) * 35, 'Joining the dots...');
                        }).then(function (line) {
                            // Lift the pen instead of running through another pen's area.
                            // Pens that take turns share the whole sheet, so theirs stay whole.
                            var piece = [line[0]];
                            for (var j = 1; j < line.length; j++) {
                                if (penSplitMode() !== 'alt' && leaves(line[j - 1], line[j], pen)) {
                                    lines.push(piece);
                                    piece = [];
                                }
                                piece.push(line[j]);
                            }
                            lines.push(piece);
                            lines.slice(before).forEach(function (l) {
                                l.pen = pen;
                            });
                        });
                    });
                }, Promise.resolve())
                .then(function () {
                    lines = lines.filter(function (l) {
                        return l.length > 1;
                    });
                    var result = drawPolylines(lines, box, 1, 'One-line stipple', t0);
                    result.groups.forEach(function (g) {
                        g.children.forEach(function (p) {
                            p.data.oneLine = true;
                        });
                    });
                    // Stray dots are always left out, so only speak up for a real cut.
                    if (pts.length < want * 0.9 && pts.length)
                        result.note =
                            'Used ' +
                            pts.length +
                            ' dots: more would run together at this pen width and paper size.';
                    return result;
                });
        });
    }

    function hasOneLine() {
        return liveGroups().some(function (g) {
            return g.children.some(function (p) {
                return p.data.oneLine;
            });
        });
    }

    /**
     * Put polylines (in mm) on the canvas, one group per pen, each pen's lines in
     * plotting order. Returns a result like LineRender's.
     */
    function drawPolylines(lines, box, seed, name, t0, layerNames) {
        var dim = canvasDim;
        var k = dim.dpi / 25.4;
        var pens = penCount();
        var colors = penColors();
        var sw = penWidthPx(dim.dpi);
        var split = Patterns.splitPens(lines, pens, penSplitMode(), box, seed);
        paper.project.activeLayer.removeChildren();
        var paths = 0;
        var points = 0;
        var groups = [];
        split.forEach(function (penLines, i) {
            if (!penLines.length) return;
            var g = new paper.Group();
            g.name = pens > 1 ? 'Pen ' + (i + 1) : name;
            Patterns.order(penLines).forEach(function (l) {
                var path = new paper.Path({
                    segments: l.map(function (q) {
                        return [q[0] * k, q[1] * k];
                    }),
                    insert: false
                });
                path.data.layer = l.pen || 0;
                path.data.layerName = (layerNames && layerNames[l.pen || 0]) || name;
                g.addChild(path);
                paths++;
                points += l.length;
            });
            g.strokeColor = colors[i];
            g.strokeWidth = sw;
            g.strokeScaling = true;
            g.strokeCap = 'round';
            g.strokeJoin = 'round';
            g.fillColor = null;
            groups.push(g);
        });
        applyInkPreview();
        paper.view.draw();
        return {
            groups: groups,
            totalPaths: paths,
            totalPoints: points,
            renderTimeMs: Math.round(performance.now() - (t0 || performance.now()))
        };
    }

    // ── Plot cleanup ──
    // Before plotting: drop specks, join strokes whose ends touch, and order the strokes
    // to cut pen-up travel. The drawing as made is kept, so changing the settings or
    // turning cleanup off starts again from it.
    var CLEANUP_KEY = 'ld-cleanup';
    var cleanRaw = null;
    var cleanBefore = null;
    var cleanResult = null;

    function cleanupSettings() {
        return {
            on: readOption('opt-cleanup'),
            joinMm: readOption('opt-join-gap'),
            speckMm: readOption('opt-speck-size')
        };
    }

    function cleanupActive() {
        return !!(cleanRaw && cleanBefore && readOption('opt-cleanup'));
    }

    function forgetRawDrawing() {
        cleanRaw = null;
        cleanBefore = null;
        cleanResult = null;
    }

    // Put the drawing as made back on the canvas, in the current pen colors and width.
    // Put the drawing back as made, keeping the colors and widths now on screen.
    function restoreRawDrawing() {
        var looks = {};
        liveGroups().forEach(function (g) {
            if (g.name) looks[g.name] = { color: g.strokeColor, width: g.strokeWidth };
            g.remove();
        });
        cleanRaw.forEach(function (g) {
            var copy = cloneGroup(g);
            paper.project.activeLayer.addChild(copy);
            var look = looks[copy.name];
            if (!look) return;
            if (look.color) copy.strokeColor = look.color;
            if (look.width != null) copy.strokeWidth = look.width;
        });
        updateLayers();
    }

    // New pen count or split: share out the drawing as made, then clean it again.
    function resplitPens() {
        if (cleanRaw) restoreRawDrawing();
        applyPenSplit();
        cleanupDrawing(true);
    }

    /**
     * fresh: the drawing on the canvas is new, so keep it as made before cleaning.
     * Otherwise the settings changed: start again from the kept drawing.
     */
    function cleanupDrawing(fresh) {
        if (!paperReady || !canvasDim) return;
        if (!liveGroups().length) {
            forgetRawDrawing();
            updateStats();
            return;
        }
        if (fresh || !cleanRaw) {
            cleanRaw = snapshotDrawing();
            cleanBefore = LineRender.estimatePlotTime(liveGroups(), canvasDim.dpi);
        } else {
            restoreRawDrawing();
        }
        cleanResult = null;
        var o = cleanupSettings();
        if (o.on) {
            try {
                cleanResult = Cleanup.run(liveGroups(), {
                    pxPerMm: canvasDim.dpi / 25.4,
                    joinMm: o.joinMm,
                    speckMm: o.speckMm,
                    // Stipple dots are meant to be tiny.
                    dropSpecks: !(mode === 'photo' && readOption('opt-render-mode') === 'stippling')
                });
            } catch (e) {
                console.error('Cleanup error:', e);
                showNotice('Cleanup failed, so the drawing is as made: ' + (e.message || e));
                restoreRawDrawing();
            }
        }
        applyInkPreview();
        paper.view.draw();
        updateStats();
        updateLayers();
    }

    function updateCleanupSummary(est) {
        var el = $('cleanup-summary');
        if (!el) return;
        if (!cleanupActive() || !cleanResult || !est) {
            el.textContent = readOption('opt-cleanup')
                ? ''
                : 'Off. The plot follows the drawing as made.';
            el.style.display = el.textContent ? '' : 'none';
            return;
        }
        var b = cleanBefore;
        var saved = Math.max(0, b.totalSeconds - est.totalSeconds);
        var lifts = Math.max(0, b.penLifts - est.penLifts);
        var parts = [];
        parts.push(
            saved > 0
                ? 'Saves ' + LineRender.formatPlotTime(saved) + ': ' + b.formatted + ' before, ' + est.formatted + ' now.'
                : 'Plot time ' + est.formatted + '. Nothing to save on this drawing.'
        );
        var extra = [];
        if (lifts) extra.push(lifts + ' fewer pen lifts');
        if (b.travelDistM > est.travelDistM) {
            extra.push(
                'travel ' + b.travelDistM + ' m to ' + est.travelDistM + ' m'
            );
        }
        if (cleanResult.dropped) extra.push(cleanResult.dropped + ' specks dropped');
        if (extra.length) parts.push(extra.join(', ').replace(/^./, function (c) {
            return c.toUpperCase();
        }) + '.');
        el.textContent = parts.join(' ');
        el.style.display = '';
    }

    var cleanupTimer = null;
    function setupCleanup() {
        try {
            var saved = JSON.parse(localStorage.getItem(CLEANUP_KEY) || 'null');
            if (saved) {
                if (typeof saved.on === 'boolean') $('opt-cleanup').checked = saved.on;
                if (saved.joinMm != null) setControlValue('opt-join-gap', saved.joinMm);
                if (saved.speckMm != null) setControlValue('opt-speck-size', saved.speckMm);
            }
        } catch (e) {
            /* ignore */
        }
        function changed() {
            $('cleanup-options').style.display = readOption('opt-cleanup') ? '' : 'none';
            try {
                localStorage.setItem(CLEANUP_KEY, JSON.stringify(cleanupSettings()));
            } catch (e) {
                /* ignore */
            }
            clearTimeout(cleanupTimer);
            cleanupTimer = setTimeout(function () {
                if (liveGroups().length) cleanupDrawing(false);
            }, 150);
        }
        $('panel-cleanup').addEventListener('input', changed);
        $('panel-cleanup').addEventListener('change', changed);
        $('cleanup-options').style.display = readOption('opt-cleanup') ? '' : 'none';
    }

    // ── Pens ──

    // Pens kept for the pattern behind or your SVG alone, so the drawing keeps off them.
    // Color layers give every pen its own color of the photo, so they never give one up.
    function reservedPens() {
        var pens = penCount();
        if (pens < 2 || colorLayersOn()) return [];
        var out = [];
        if (mode === 'photo' && readOption('opt-stack-on') && readOption('opt-stack-reserve')) {
            var v = readOption('opt-stack-pen') || 'last';
            out.push(Math.min(pens - 1, v === 'last' ? 3 : parseInt(v) || 0));
        }
        if (svgSettings().on && readOption('opt-svg-reserve')) {
            var sp = Math.min(pens - 1, svgPen());
            if (out.indexOf(sp) < 0) out.push(sp);
        }
        return out.length < pens ? out : [];
    }

    // With a pattern behind, its pen can be kept for the pattern alone, so the
    // figure is shared out over the other pens and none of it lands on that pen.
    function freePens() {
        var reserved = reservedPens();
        var free = [];
        for (var i = 0; i < penCount(); i++) if (reserved.indexOf(i) < 0) free.push(i);
        return free;
    }

    // Share the current drawing's lines between pens (or put them back in their own
    // layers with one pen). Works on any drawing, so a photo needn't be traced again.
    function applyPenSplit() {
        var groups = liveGroups();
        if (!groups.length || !canvasDim) return;
        var pens = penCount();
        var colors = penColors();
        var k = canvasDim.dpi / 25.4;
        var box = contentRect
            ? {
                  x: contentRect.x / k,
                  y: contentRect.y / k,
                  w: contentRect.w / k,
                  h: contentRect.h / k
              }
            : { x: 0, y: 0, w: canvasDim.widthMm, h: canvasDim.heightMm };
        var free = freePens();
        var basePick = Patterns.penPicker(
            free.length,
            penSplitMode(),
            box,
            mode === 'pattern' ? pattern.seed : 1
        );
        var pick = function (i, x, y, layer) {
            return free[basePick(i, x, y, layer)];
        };
        var hidden = {};
        var items = [];
        groups.forEach(function (g) {
            if (!g.visible) hidden[g.name] = true;
            g.children.slice().forEach(function (p) {
                items.push(p);
            });
        });
        var buckets = [];
        var byName = {};
        items.forEach(function (p, i) {
            var key;
            var label;
            if (pens > 1 && p.data.fixedPen != null) {
                // The label and letter outlines stay with the pen they were made for.
                key = Math.min(pens - 1, p.data.fixedPen);
                label = 'Pen ' + (key + 1);
            } else if (pens > 1 && p.data.oneLine) {
                // Each pen already has its own line.
                key = free[p.data.layer % free.length];
                label = 'Pen ' + (key + 1);
            } else if (pens > 1) {
                var c = p.bounds.center;
                key = pick(i, c.x / k, c.y / k, p.data.layer || 0);
                label = 'Pen ' + (key + 1);
            } else {
                label = p.data.layerName || 'Lines';
                key = label;
            }
            if (!(key in byName)) {
                byName[key] = buckets.length;
                buckets.push({ key: key, name: label, rank: p.data.layer || 0, items: [] });
            }
            buckets[byName[key]].items.push(p);
        });
        buckets.sort(function (a, b) {
            return pens > 1 ? a.key - b.key : a.rank - b.rank;
        });
        groups.forEach(function (g) {
            g.remove();
        });
        buckets.forEach(function (b) {
            var g = new paper.Group();
            g.name = b.name;
            g.addChildren(b.items);
            g.strokeColor = pens > 1 ? colors[b.key] : colors[0];
            g.strokeScaling = true;
            if (hidden[b.name]) g.visible = false;
        });
        applyInkPreview();
        paper.view.draw();
    }

    // New pen colours on the drawing as it is.
    function recolorPens() {
        var colors = penColors();
        var pens = penCount();
        liveGroups().forEach(function (g) {
            var m = /^Pen (\d)$/.exec(g.name || '');
            g.strokeColor = pens > 1 && m ? colors[+m[1] - 1] || colors[0] : colors[0];
        });
        updateLayers();
        if (paper.view) paper.view.draw();
    }

    function penSettingsChanged() {
        var pens = penCount();
        PEN_IDS.forEach(function (id, i) {
            if (i < pens) show($(id));
            else hide($(id));
        });
        if (pens > 1 && !colorLayersOn()) show($('pen-split-row'));
        else hide($('pen-split-row'));
        if (waveParams.colors) {
            waveParams.colors._count = pens;
            if (colorLayersOn()) showParamsFor($('wave-options'), 'colors', waveParams.colors);
        }
        if (mode === 'pattern') {
            schedulePattern();
        } else if (colorLayersOn()) {
            // Each pen is a layer of the photo, so a new pen count needs a new drawing.
            if (liveGroups().length) {
                resplitPens();
            }
            scheduleAutoGenerate();
        } else if (hasOneLine()) {
            // One line per pen: new pens need the dots joined again.
            generate();
        } else if (liveGroups().length) {
            resplitPens();
        }
    }

    function setupPens() {
        $('opt-pens').addEventListener('change', penSettingsChanged);
        $('opt-pen-split').addEventListener('change', penSettingsChanged);
        PEN_IDS.forEach(function (id) {
            $(id).addEventListener('input', function () {
                if (mode === 'pattern') schedulePattern();
                else recolorPens();
                // Color layers that match pen colors need drawing again.
                redrawColorMatch();
            });
        });
        setupPalette();
        $('opt-ink-preview').addEventListener('change', applyInkPreview);
        // Pen width applies straight away, without tracing the photo again.
        $('opt-stroke-width').addEventListener('input', function (e) {
            if (e.isTrusted) penWidthTouched = true;
            if (!canvasDim || mode === 'pattern') return;
            var px = penWidthPx(canvasDim.dpi);
            var weightVar = readOption('opt-weight-var');
            liveGroups().forEach(function (g) {
                if (!weightVar) g.strokeWidth = px;
            });
            paper.view.draw();
        });
        penSettingsChanged();
    }

    // ── Pen colors from the photo, shuffled, or CMYK ──
    function setPenColors(list) {
        list.forEach(function (c, i) {
            var el = $(PEN_IDS[i]);
            if (!el || !c) return;
            el.value = c;
        });
        // One redraw for the lot, not one per pen.
        if (mode === 'pattern') schedulePattern();
        else recolorPens();
        redrawColorMatch();
    }

    // When color layers split the photo by the pen colors, a new pen color
    // changes which lines each pen gets, so draw again (Auto or not).
    var colorMatchTimer = null;
    function redrawColorMatch() {
        if (!colorLayersOn() || waveParams.colors.sep !== 'match') return;
        if (mode === 'pattern' || !imageLoaded) return;
        clearTimeout(colorMatchTimer);
        colorMatchTimer = setTimeout(function () {
            if (!processing) generate();
        }, 250);
    }

    function setupPalette() {
        $('btn-pens-photo').addEventListener('click', function () {
            if (!imageLoaded) {
                showNotice('Load a photo first, then its colors can become the pens.');
                return;
            }
            var cv = $('c-input');
            var data = cv.getContext('2d', { willReadFrequently: true }).getImageData(
                0,
                0,
                cv.width,
                cv.height
            ).data;
            var rect = contentRect || { x: 0, y: 0, w: cv.width, h: cv.height };
            setPenColors(
                ColorLayers.Palette.fromPhoto(
                    data,
                    cv.width,
                    cv.height,
                    rect,
                    penCount(),
                    paperColor() || '#ffffff'
                )
            );
        });
        $('btn-pens-shuffle').addEventListener('click', function () {
            setPenColors(ColorLayers.Palette.shuffle(penCount()));
        });
        $('btn-pens-cmyk').addEventListener('click', function () {
            setPenColors(ColorLayers.Palette.cmyk(penCount()));
        });
    }

    // ── Text knockout and plot label ──
    // Both are laid over the finished drawing. The drawing as it was before them is kept,
    // so changing the text or the label doesn't trace the photo again.
    var baseDrawing = null;
    var decorToken = 0;

    function knockoutSettings() {
        return {
            on: !!readOption('opt-ko-on'),
            text: $('opt-ko-text').value,
            font: readOption('opt-ko-font'),
            size: +readOption('opt-ko-size'),
            x: +readOption('opt-ko-x'),
            y: +readOption('opt-ko-y'),
            rot: +readOption('opt-ko-rot'),
            lead: +readOption('opt-ko-lead'),
            gap: +readOption('opt-ko-gap'),
            inside: readOption('opt-ko-cut') === 'in',
            outline: !!readOption('opt-ko-outline')
        };
    }

    function labelSettings() {
        return {
            on: !!readOption('opt-label-on'),
            text: $('opt-label-text').value,
            title: $('opt-label-title').value,
            pos: readOption('opt-label-pos'),
            size: +readOption('opt-label-size'),
            pen: readOption('opt-label-pen')
        };
    }

    // The pen with the darkest ink, for outlines that should read clearly.
    function darkestPen() {
        var pens = penCount();
        var best = 0;
        var bestL = 2;
        penColors()
            .slice(0, pens)
            .forEach(function (c, i) {
                var rgb = ColorLayers.hexRgb(c);
                var l = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
                if (l < bestL) {
                    bestL = l;
                    best = i;
                }
            });
        return best;
    }

    function labelText(o) {
        var d = new Date();
        var pad = function (n) {
            return (n < 10 ? '0' : '') + n;
        };
        var date = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        var seed = mode === 'pattern' ? pattern.seed : sketchSeed;
        return o.text
            .replace(/\{title\}/gi, o.title || '')
            .replace(/\{date\}/gi, date)
            .replace(/\{size\}/gi, sizeLabel(getCanvasDimensions()))
            .replace(/\{pens\}/gi, penCount() + (penCount() > 1 ? ' pens' : ' pen'))
            .replace(/\{seed\}/gi, '#' + seed)
            .replace(/\s+/g, ' ')
            .trim();
    }

    // Put decor lines (mm) on the canvas, in their pen's group.
    function addDecorLines(lines, pen, name) {
        var k = canvasDim.dpi / 25.4;
        var pens = penCount();
        pen = Math.min(pens - 1, pen);
        var groupName = pens > 1 ? 'Pen ' + (pen + 1) : name;
        var g = liveGroups().find(function (x) {
            return x.name === groupName;
        });
        var colors = penColors();
        if (!g) {
            g = new paper.Group();
            g.name = groupName;
            g.strokeColor = colors[pens > 1 ? pen : 0];
            g.strokeWidth = penWidthPx(canvasDim.dpi);
        }
        lines.forEach(function (l) {
            var path = new paper.Path({
                segments: l.map(function (q) {
                    return [q[0] * k, q[1] * k];
                }),
                insert: false
            });
            path.strokeColor = g.strokeColor || colors[0];
            path.strokeWidth = penWidthPx(canvasDim.dpi);
            path.strokeCap = 'round';
            path.strokeJoin = 'round';
            path.strokeScaling = true;
            path.data = { decor: true, fixedPen: pen, layer: 999, layerName: name };
            g.addChild(path);
        });
    }

    function pageBox() {
        var m = marginIn() * 25.4;
        return { x: m, y: m, w: canvasDim.widthMm - 2 * m, h: canvasDim.heightMm - 2 * m, m: m };
    }

    function applyKnockout(o) {
        var page = pageBox();
        var mask = Decor.makeMask(o, page, canvasDim.widthMm, canvasDim.heightMm);
        if (!mask) return;
        var k = canvasDim.dpi / 25.4;
        // Growth already keeps to the letters; cutting it would break its loops.
        if (!(mode === 'pattern' && pattern.gen === 'growth')) {
            Decor.knockout(liveGroups(), mask, k, o.inside, Patterns.rdp);
        }
        if (o.outline) {
            var outlines = Decor.outline(mask).map(function (l) {
                return Patterns.rdp(l, 0.04);
            });
            addDecorLines(outlines, darkestPen(), 'Text outline');
        }
    }

    function applyLabel(o) {
        var text = labelText(o);
        if (!text) return;
        var res = Patterns.generate(
            'text',
            { txt: text, size: o.size, pass: 1, slant: 0, bold: 0, round: 1, track: 1, lead: 1.4 },
            1,
            { x: 0, y: 0, w: 4000, h: 200 }
        );
        var lines = res.lines;
        if (!lines.length) return;
        var x0 = 1e9;
        var y0 = 1e9;
        var x1 = -1e9;
        var y1 = -1e9;
        lines.forEach(function (l) {
            l.forEach(function (q) {
                x0 = Math.min(x0, q[0]);
                x1 = Math.max(x1, q[0]);
                y0 = Math.min(y0, q[1]);
                y1 = Math.max(y1, q[1]);
            });
        });
        var w = x1 - x0;
        var h = y1 - y0;
        var page = pageBox();
        var W = canvasDim.widthMm;
        var H = canvasDim.heightMm;
        var vertical = o.pos === 'rv';
        // Sit the label in the middle of the margin, lined up with the drawing's edge.
        var room = page.m;
        if (room < h + 1) showNotice('The margin is narrow, so the label runs close to the drawing.');
        var place;
        if (vertical) {
            var cxv = Math.min(W - h / 2 - 1, W - room / 2);
            place = function (q) {
                // Turned to read upward, starting at the drawing's bottom corner.
                return [cxv - h / 2 + (q[1] - y0), page.y + page.h - (q[0] - x0)];
            };
        } else {
            var top = Math.min(H - h - 1, page.y + page.h + Math.max(0.5, (room - h) / 2));
            var left =
                o.pos === 'bl' ? page.x : o.pos === 'bc' ? page.x + (page.w - w) / 2 : page.x + page.w - w;
            place = function (q) {
                return [left + q[0] - x0, top + q[1] - y0];
            };
        }
        var pen = o.pen === 'dark' ? darkestPen() : parseInt(o.pen) || 0;
        addDecorLines(
            lines.map(function (l) {
                return l.map(place);
            }),
            pen,
            'Label'
        );
    }

    // Paper adds " 1" to a copy's name while the original is still on the canvas.
    function cloneGroup(g) {
        var copy = g.clone({ insert: false });
        if (g.name) copy.name = g.name;
        return copy;
    }

    function snapshotDrawing() {
        return liveGroups().map(cloneGroup);
    }

    function restoreDrawing(saved) {
        liveGroups().forEach(function (g) {
            g.remove();
        });
        saved.forEach(function (g) {
            paper.project.activeLayer.addChild(cloneGroup(g));
        });
        if (mode === 'photo') applyPenSplit();
    }

    /**
     * Lay the text knockout and the label over the drawing. fresh: the drawing was just
     * made, so keep it as the base; otherwise start again from the kept base.
     */
    function decorate(fresh) {
        if (!paperReady || !canvasDim) return Promise.resolve();
        var token = ++decorToken;
        if (fresh) baseDrawing = null;
        var ko = knockoutSettings();
        var lab = labelSettings();
        var st = stackSettings();
        var sv = svgSettings();
        if (!st.on) showStackNote('');
        if (!sv.on) showSvgNote('');
        if (!ko.on && !lab.on && !st.on && !sv.on && !baseDrawing) {
            if (fresh) cleanupDrawing(true);
            return Promise.resolve();
        }
        var fontReady = ko.on ? Decor.loadFont(ko.font) : Promise.resolve();
        return fontReady.then(function () {
            if (token !== decorToken || !liveGroups().length) return;
            if (baseDrawing) restoreDrawing(baseDrawing);
            if (!ko.on && !lab.on && !st.on && !sv.on) {
                baseDrawing = null;
            } else {
                if (!baseDrawing) {
                    // The drawing was shared out before the pattern was on: share it out
                    // again so it keeps off the pattern's pen.
                    if (reservedPens().length) applyPenSplit();
                    baseDrawing = snapshotDrawing();
                }
                // The pattern goes in first, so the text knockout cuts it too.
                if (st.on) {
                    try {
                        applyStack(st);
                    } catch (e) {
                        console.error('Pattern behind error:', e);
                        showNotice('The pattern behind could not be drawn: ' + (e.message || e));
                    }
                }
                try {
                    if (ko.on) applyKnockout(ko);
                } catch (e) {
                    console.error('Text error:', e);
                    showNotice('The text could not be added: ' + (e.message || e));
                }
                try {
                    if (sv.on) applySvg(sv);
                } catch (e) {
                    console.error('SVG error:', e);
                    showSvgNote('Your SVG could not be drawn: ' + (e.message || e));
                }
                try {
                    if (lab.on) applyLabel(lab);
                } catch (e) {
                    console.error('Label error:', e);
                    showNotice('The label could not be added: ' + (e.message || e));
                }
            }
            cleanupDrawing(true);
        });
    }

    var decorTimer = null;
    function decorChanged() {
        $('ko-options').style.display = readOption('opt-ko-on') ? '' : 'none';
        $('label-options').style.display = readOption('opt-label-on') ? '' : 'none';
        clearTimeout(decorTimer);
        decorTimer = setTimeout(function () {
            if (mode === 'pattern') {
                schedulePattern();
                return;
            }
            if (!liveGroups().length) return;
            if (Editor.initialized) Editor.saveSnapshot();
            decorate(false);
        }, 120);
    }

    function setupDecor() {
        var panel = $('panel-text');
        panel.addEventListener('input', decorChanged);
        panel.addEventListener('change', decorChanged);
        decorChanged();
    }

    // ── Your own SVG, laid over the drawing ──
    // Its lines plot as they are, filled shapes are hatched, and the drawing underneath
    // can be cut away inside its shapes. The file and its settings are kept in the browser.
    var SVG_KEY = 'ld-svg';
    var svgFile = { text: '', name: '', item: null };

    function svgSettings() {
        return {
            on: !!svgFile.text,
            size: +readOption('opt-svg-size'),
            x: +readOption('opt-svg-x'),
            y: +readOption('opt-svg-y'),
            rot: +readOption('opt-svg-rot'),
            fills: readOption('opt-svg-fills'),
            spacing: +readOption('opt-svg-spacing') || 0.8,
            angle: +readOption('opt-svg-angle'),
            hide: !!readOption('opt-svg-hide'),
            gap: +readOption('opt-svg-gap') || 0,
            pen: readOption('opt-svg-pen')
        };
    }

    function svgPen() {
        var v = readOption('opt-svg-pen');
        return v === 'dark' ? darkestPen() : parseInt(v) || 0;
    }

    function showSvgNote(text) {
        var el = $('svg-note');
        el.textContent = text;
        el.style.display = text ? '' : 'none';
    }

    function applySvg(o) {
        var k = canvasDim.dpi / 25.4;
        // A file kept from last visit is read on first use, once paper.js is set up.
        if (!svgFile.item) svgFile.item = SvgImport.parse(svgFile.text);
        var res = SvgImport.build(
            svgFile.item,
            o,
            pageBox(),
            canvasDim.widthMm,
            canvasDim.heightMm,
            penWidthPx(canvasDim.dpi) / k
        );
        if (res.mask) Decor.knockout(liveGroups(), res.mask, k, false, Patterns.rdp);
        if (res.lines.length) addDecorLines(res.lines, svgPen(), 'Your SVG');
        showSvgNote(
            !res.lines.length && !res.mask
                ? 'Nothing in this SVG can be plotted. Text has to be turned into outlines first.'
                : res.text
                  ? 'Text in the SVG is left out. Turn it into outlines in your drawing app to plot it.'
                  : ''
        );
    }

    function saveSvgState() {
        var state = { text: svgFile.text, name: svgFile.name, opts: {} };
        $('panel-svg')
            .querySelectorAll('input[id^="opt-svg-"], select[id^="opt-svg-"]')
            .forEach(function (el) {
                state.opts[el.id] = el.type === 'checkbox' ? el.checked : el.value;
            });
        try {
            localStorage.setItem(SVG_KEY, JSON.stringify(state));
        } catch (e) {
            // Too big to keep: it still works until the page is reloaded.
            try {
                state.text = '';
                localStorage.setItem(SVG_KEY, JSON.stringify(state));
            } catch (e2) {
                /* ignore */
            }
        }
    }

    // later: a kept file, read when it is first drawn.
    function setSvg(text, name, later) {
        try {
            svgFile = { text: text, name: name, item: text && !later ? SvgImport.parse(text) : null };
            showSvgNote('');
        } catch (e) {
            svgFile = { text: '', name: '', item: null };
            showSvgNote(e.message || String(e));
        }
        $('svg-name').textContent = svgFile.text
            ? svgFile.name
            : 'Lettering, a logo or a drawing. You can also drop the file here.';
        $('btn-svg-clear').style.display = svgFile.text ? '' : 'none';
        svgChanged();
    }

    function svgChanged() {
        $('svg-options').style.display = svgFile.text ? '' : 'none';
        saveSvgState();
        decorChanged();
    }

    function readSvgFile(file) {
        if (!file) return;
        if (!/\.svg$/i.test(file.name) && file.type !== 'image/svg+xml') {
            showSvgNote('That file is not an SVG.');
            return;
        }
        file.text().then(function (t) {
            setSvg(t, file.name);
        });
    }

    function setupSvg() {
        var panel = $('panel-svg');
        try {
            var saved = JSON.parse(localStorage.getItem(SVG_KEY) || 'null');
            if (saved) {
                Object.keys(saved.opts || {}).forEach(function (id) {
                    var el = $(id);
                    if (!el) return;
                    if (el.type === 'checkbox') el.checked = !!saved.opts[id];
                    else if (el.type === 'range') setControlValue(id, saved.opts[id]);
                    else el.value = saved.opts[id];
                });
                if (saved.text) setSvg(saved.text, saved.name || 'Your SVG', true);
            }
        } catch (e) {
            /* ignore */
        }
        $('btn-svg-pick').addEventListener('click', function () {
            $('svg-file').click();
        });
        $('svg-file').addEventListener('change', function () {
            readSvgFile(this.files && this.files[0]);
            this.value = '';
        });
        $('btn-svg-clear').addEventListener('click', function () {
            setSvg('', '');
        });
        panel.addEventListener('dragover', function (e) {
            e.preventDefault();
        });
        panel.addEventListener('drop', function (e) {
            e.preventDefault();
            readSvgFile(e.dataTransfer.files && e.dataTransfer.files[0]);
        });
        panel.addEventListener('input', function (e) {
            if (e.target.id && e.target.id.indexOf('opt-svg-') === 0) svgChanged();
        });
        panel.addEventListener('change', function (e) {
            if (e.target.id && e.target.id.indexOf('opt-svg-') === 0) svgChanged();
        });
    }

    // ── Pattern behind the photo (layer stacking with hidden lines) ──
    // A pattern fills the sheet behind the photo drawing. Its lines are cut away where
    // the figure is, so the figure reads as solid. The figure's shape comes from the
    // photo's cut-out (Remove background) or, without one, from the drawing's outline.
    var STACK_KEY = 'ld-stack';
    var stack = { gen: 'ridges', params: {}, seed: 2718 };
    var stackPatternCache = { key: null, lines: null };
    var stackMaskCache = { key: null, mask: null, how: '' };

    function stackGens() {
        return Object.keys(Patterns.GENERATORS).filter(function (g) {
            return !Patterns.GENERATORS[g].img;
        });
    }

    function stackSettings() {
        if (!stack.params[stack.gen]) stack.params[stack.gen] = Patterns.defaults(stack.gen);
        return {
            on: mode === 'photo' && !!readOption('opt-stack-on'),
            gen: stack.gen,
            params: stack.params[stack.gen],
            seed: stack.seed,
            shape: readOption('opt-stack-shape') || 'auto',
            gap: +readOption('opt-stack-gap') || 0,
            inside: readOption('opt-stack-place') === 'inside',
            outline: !!readOption('opt-stack-outline'),
            pen: readOption('opt-stack-pen') || 'last'
        };
    }

    function showStackNote(text) {
        var el = $('stack-note');
        if (!el) return;
        el.textContent = text;
        el.style.display = text ? '' : 'none';
    }

    // The figure's mask, from the cut-out if there is one, else from the drawing.
    function stackMask(st) {
        var dim = canvasDim;
        var k = dim.dpi / 25.4;
        var W = dim.widthMm;
        var H = dim.heightMm;
        var img = photoSource();
        var page = pageBox();
        var mask = null;
        var how = '';
        if (st.shape !== 'lines' && photoPlace && img && img.naturalWidth) {
            var place = {
                x: photoPlace.x / k,
                y: photoPlace.y / k,
                w: photoPlace.w / k,
                h: photoPlace.h / k
            };
            var key = JSON.stringify([img.src.slice(-80), img.naturalWidth, place, page, st.gap, W, H]);
            if (stackMaskCache.key === key && stackMaskCache.how === 'cutout') {
                mask = stackMaskCache.mask;
            } else {
                mask = Stack.fromCutout(img, place, page, W, H, st.gap);
                stackMaskCache = { key: key, mask: mask, how: 'cutout' };
            }
            if (mask) how = 'cutout';
        }
        if (!mask) {
            var paths = [];
            liveGroups().forEach(function (g) {
                if (!g.visible) return;
                g.children.forEach(function (p) {
                    if (p.segments && !p.data.decor && !p.data.stack) paths.push(p);
                });
            });
            if (stackMaskCache.how === 'lines' && stackMaskCache.key === baseDrawing && baseDrawing) {
                mask = stackMaskCache.mask;
            } else {
                mask = Stack.fromDrawing(paths, k, W, H, 2.5, st.gap);
                stackMaskCache = { key: baseDrawing, mask: mask, how: 'lines' };
            }
            if (mask) how = 'lines';
        }
        return { mask: mask, how: how };
    }

    // Put the pattern's lines (mm) on the canvas, in their pen's group.
    function addStackLines(lines, pen) {
        var k = canvasDim.dpi / 25.4;
        var pens = penCount();
        var p = Math.min(pens - 1, pen);
        var groupName = pens > 1 ? 'Pen ' + (p + 1) : 'Pattern';
        var colors = penColors();
        var g = liveGroups().find(function (x) {
            return x.name === groupName;
        });
        if (!g) {
            g = new paper.Group();
            g.name = groupName;
            g.strokeColor = colors[pens > 1 ? p : 0];
            g.strokeWidth = penWidthPx(canvasDim.dpi);
            // Behind the drawing, and first in the layer list.
            paper.project.activeLayer.insertChild(0, g);
        }
        var width = penWidthPx(canvasDim.dpi);
        var made = lines.map(function (l) {
            var path = new paper.Path({
                segments: l.map(function (q) {
                    return [q[0] * k, q[1] * k];
                }),
                insert: false
            });
            path.strokeColor = g.strokeColor || colors[0];
            path.strokeWidth = width;
            path.strokeCap = 'round';
            path.strokeJoin = 'round';
            path.strokeScaling = true;
            path.data = { stack: true, fixedPen: pen, layer: -1, layerName: 'Pattern' };
            return path;
        });
        g.insertChildren(0, made);
    }

    function applyStack(st) {
        var page = pageBox();
        if (page.w < 5 || page.h < 5) return;
        var box = { x: page.x, y: page.y, w: page.w, h: page.h };
        var found = stackMask(st);
        var mask = found.mask;
        // Inside the figure: keep what the figure covers instead of what it doesn't.
        var keep = mask && st.inside ? mask.inside : null;
        var hideMask = keep
            ? {
                  s: mask.s,
                  bounds: { x: 0, y: 0, w: mask.W / mask.s, h: mask.H / mask.s },
                  cut: function (x, y) {
                      return !keep(x, y);
                  }
              }
            : mask;
        var lines;
        if (st.gen === 'growth') {
            // Growth grows around (or inside) the figure, so it needs no cutting.
            var params = st.params;
            if (mask) {
                var test = function (x, y) {
                    return !hideMask.cut(x, y);
                };
                params = Object.assign({}, params, {
                    _mask: Growth.maskFrom(test, mask.W, mask.H, mask.s)
                });
            }
            lines = Patterns.generate(st.gen, params, st.seed, box).lines;
        } else {
            var key = JSON.stringify([st.gen, st.params, st.seed, box]);
            if (stackPatternCache.key !== key) {
                stackPatternCache = {
                    key: key,
                    lines: Patterns.generate(st.gen, st.params, st.seed, box).lines
                };
            }
            lines = stackPatternCache.lines;
            if (mask) lines = Stack.hide(lines, hideMask, Patterns.rdp, 0.3);
        }
        lines = Patterns.order(lines);
        // 'last' sits on the highest pen; it follows the pen count down.
        var pen = st.pen === 'last' ? 3 : parseInt(st.pen) || 0;
        addStackLines(lines, pen);
        if (st.outline && mask) {
            // Where the figure runs off the drawing area, its edge is the frame,
            // not the figure. Leave those parts out of the outline.
            var tol = 0.6 + 1 / mask.s;
            var edge = [];
            var onFrame = function (q) {
                return (
                    q[0] < box.x + tol ||
                    q[0] > box.x + box.w - tol ||
                    q[1] < box.y + tol ||
                    q[1] > box.y + box.h - tol
                );
            };
            Decor.outline(mask).forEach(function (l) {
                var runs = [];
                var run = [];
                var cut = false;
                l.forEach(function (q) {
                    if (onFrame(q)) {
                        cut = true;
                        if (run.length > 1) runs.push(run);
                        run = [];
                    } else {
                        run.push(q);
                    }
                });
                if (run.length > 1) runs.push(run);
                // A closed loop that was cut: its last piece runs on into its first.
                var a = l[0];
                var z = l[l.length - 1];
                var closed = Math.abs(a[0] - z[0]) + Math.abs(a[1] - z[1]) < 1e-6;
                if (cut && closed && runs.length > 1 && !onFrame(a)) {
                    var first = runs.shift();
                    runs[runs.length - 1] = runs[runs.length - 1].concat(first.slice(1));
                }
                edge = edge.concat(runs);
            });
            edge = edge.map(function (l) {
                return Patterns.rdp(l, 0.05);
            });
            addDecorLines(edge, darkestPen(), 'Figure outline');
        }
        var note;
        if (!mask) {
            note = 'No figure found yet, so the whole pattern shows.';
        } else if (st.inside) {
            note =
                found.how === 'cutout'
                    ? 'The pattern fills the cut-out from Remove background.'
                    : 'The pattern fills the drawing\'s outline. For a cleaner edge, turn on ' +
                      'Remove background in Source image.';
        } else if (mask.coverage > 0.85) {
            note =
                'The figure covers almost the whole sheet, so little of the pattern shows. ' +
                'Turn on Remove background in Source image to cut out the subject.';
        } else if (found.how === 'cutout') {
            note = 'Lines behind the cut-out from Remove background are hidden.';
        } else if (st.shape === 'cutout') {
            note =
                'This photo has no cut-out yet, so the drawing\'s outline is used. ' +
                'Turn on Remove background in Source image for a cleaner edge.';
        } else {
            note =
                'Lines behind the drawing\'s outline are hidden. For a cleaner edge, turn on ' +
                'Remove background in Source image.';
        }
        showStackNote(note);
    }

    function saveStackState() {
        try {
            localStorage.setItem(
                STACK_KEY,
                JSON.stringify({
                    gen: stack.gen,
                    params: stack.params,
                    seed: stack.seed,
                    shape: readOption('opt-stack-shape'),
                    gap: readOption('opt-stack-gap'),
                    place: readOption('opt-stack-place'),
                    outline: !!readOption('opt-stack-outline'),
                    pen: readOption('opt-stack-pen'),
                    reserve: !!readOption('opt-stack-reserve')
                })
            );
        } catch (e) {
            /* ignore */
        }
    }

    function syncStackUI() {
        $('opt-stack-gen').innerHTML = stackGens()
            .map(function (g) {
                return (
                    '<option value="' +
                    g +
                    '"' +
                    (g === stack.gen ? ' selected' : '') +
                    '>' +
                    escapeXml(Patterns.GENERATORS[g].name) +
                    '</option>'
                );
            })
            .join('');
        $('opt-stack-preset').innerHTML =
            '<option value="">Choose a preset…</option>' +
            Patterns.PRESETS.filter(function (p) {
                return p[1] === stack.gen;
            })
                .map(function (p) {
                    return '<option value="' + escapeXml(p[0]) + '">' + escapeXml(p[0]) + '</option>';
                })
                .join('');
        $('opt-stack-seed').value = stack.seed;
        if (!stack.params[stack.gen]) stack.params[stack.gen] = Patterns.defaults(stack.gen);
        buildParamControls($('stack-params'), stack.gen, stack.params[stack.gen]);
    }

    function stackChanged() {
        $('stack-options').style.display = readOption('opt-stack-on') ? '' : 'none';
        saveStackState();
        decorChanged();
    }

    function setupStack() {
        try {
            var saved = JSON.parse(localStorage.getItem(STACK_KEY) || 'null');
            if (saved) {
                if (Patterns.GENERATORS[saved.gen] && !Patterns.GENERATORS[saved.gen].img)
                    stack.gen = saved.gen;
                stack.params = saved.params || {};
                stack.seed = Math.abs(parseInt(saved.seed)) || 0;
                if (saved.shape) $('opt-stack-shape').value = saved.shape;
                if (saved.gap != null) setControlValue('opt-stack-gap', saved.gap);
                if (saved.place) $('opt-stack-place').value = saved.place;
                $('opt-stack-outline').checked = !!saved.outline;
                if (saved.pen) $('opt-stack-pen').value = saved.pen;
                if (saved.reserve != null) $('opt-stack-reserve').checked = !!saved.reserve;
            }
        } catch (e) {
            /* ignore a damaged saved state */
        }
        // Each pattern starts from the settings it has in Pattern mode.
        stackGens().forEach(function (g) {
            var base = Object.assign(Patterns.defaults(g), pattern.params[g] || {});
            stack.params[g] = Object.assign(base, stack.params[g] || {});
        });
        syncStackUI();

        var panel = $('panel-stack');
        panel.addEventListener('input', function (e) {
            if (e.target.closest('#stack-params')) {
                if (readParamChange(e, stack.params[stack.gen])) {
                    if (e.target.tagName === 'SELECT')
                        showParamsFor($('stack-params'), stack.gen, stack.params[stack.gen]);
                    stackChanged();
                }
                return;
            }
            if (e.target.id === 'opt-stack-gen' || e.target.id === 'opt-stack-preset') return;
            if (e.target.id === 'opt-stack-seed') return;
            stackChanged();
        });
        panel.addEventListener('change', function (e) {
            var id = e.target.id;
            if (e.target.closest('#stack-params')) {
                if (e.target.type === 'checkbox' && readParamChange(e, stack.params[stack.gen]))
                    stackChanged();
                return;
            }
            if (id === 'opt-stack-gen') {
                stack.gen = e.target.value;
                syncStackUI();
                stackChanged();
            } else if (id === 'opt-stack-preset') {
                var p = Patterns.PRESETS.find(function (q) {
                    return q[0] === e.target.value;
                });
                if (!p) return;
                stack.gen = p[1];
                stack.params[p[1]] = Object.assign(Patterns.defaults(p[1]), p[2]);
                syncStackUI();
                $('opt-stack-preset').value = p[0];
                stackChanged();
            } else if (id === 'opt-stack-seed') {
                stack.seed = Math.abs(parseInt(e.target.value)) || 0;
                e.target.value = stack.seed;
                stackChanged();
            } else if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') {
                stackChanged();
            }
        });
        $('btn-stack-reseed').addEventListener('click', function () {
            stack.seed = Math.floor(Math.random() * 99999);
            $('opt-stack-seed').value = stack.seed;
            stackChanged();
        });
        $('stack-options').style.display = readOption('opt-stack-on') ? '' : 'none';
    }

    // ── Patterns ──

    function loadPatternState() {
        try {
            var saved = JSON.parse(localStorage.getItem(PATTERN_KEY) || 'null');
            if (saved && Patterns.GENERATORS[saved.gen] && !Patterns.GENERATORS[saved.gen].img) {
                pattern.gen = saved.gen;
                pattern.seed = Math.abs(parseInt(saved.seed)) || 0;
                pattern.params = saved.params || {};
            }
        } catch (e) {
            /* ignore a damaged saved state */
        }
        Object.keys(Patterns.GENERATORS).forEach(function (g) {
            var d = Patterns.defaults(g);
            if (Patterns.GENERATORS[g].img) waveParams[g] = d;
            else pattern.params[g] = Object.assign(d, pattern.params[g] || {});
        });
    }

    function savePatternState() {
        try {
            localStorage.setItem(PATTERN_KEY, JSON.stringify(pattern));
        } catch (e) {
            /* storage full or blocked */
        }
    }

    function decimals(step) {
        return (String(step).split('.')[1] || '').length;
    }

    // Sliders (and a text box for lettering) for one generator's settings.
    function buildParamControls(container, gen, values) {
        var html = Patterns.GENERATORS[gen].p
            .map(function (q) {
                var key = q[0];
                var id = container.id + '-' + key;
                if (q[2] === 'text') {
                    return (
                        '<label class="control-label">' +
                        q[1] +
                        '<textarea id="' +
                        id +
                        '" data-k="' +
                        key +
                        '" rows="3" spellcheck="false"></textarea></label>'
                    );
                }
                if (q[2] === 0 && q[3] === 1 && q[4] === 1) {
                    return (
                        '<div class="toggle-row" data-p="' +
                        key +
                        '"><label for="' +
                        id +
                        '">' +
                        q[1] +
                        '</label><label class="switch"><input type="checkbox" id="' +
                        id +
                        '" data-k="' +
                        key +
                        '"' +
                        (values[key] ? ' checked' : '') +
                        ' /><span class="slider"></span></label></div>'
                    );
                }
                if (q[2] === 'select') {
                    return (
                        '<label class="control-label" data-p="' +
                        key +
                        '">' +
                        q[1] +
                        '<select id="' +
                        id +
                        '" data-k="' +
                        key +
                        '">' +
                        q[3]
                            .map(function (o) {
                                return (
                                    '<option value="' +
                                    o[0] +
                                    '"' +
                                    (String(values[key]) === String(o[0]) ? ' selected' : '') +
                                    '>' +
                                    o[1] +
                                    '</option>'
                                );
                            })
                            .join('') +
                        '</select></label>'
                    );
                }
                var v = (+values[key]).toFixed(decimals(q[4]));
                return (
                    '<label class="control-label" data-p="' +
                    key +
                    '">' +
                    q[1] +
                    '<div class="slider-row"><input type="range" id="' +
                    id +
                    '" data-k="' +
                    key +
                    '" min="' +
                    q[2] +
                    '" max="' +
                    q[3] +
                    '" step="' +
                    q[4] +
                    '" value="' +
                    values[key] +
                    '" /><span class="slider-value">' +
                    v +
                    '</span></div></label>'
                );
            })
            .join('');
        container.innerHTML = html;
        Patterns.GENERATORS[gen].p.forEach(function (q) {
            if (q[2] === 'text') $(container.id + '-' + q[0]).value = values[q[0]];
        });
        showParamsFor(container, gen, values);
    }

    // Hide the settings that don't apply (a generator may say with shows(values, key)).
    function showParamsFor(container, gen, values) {
        var g = Patterns.GENERATORS[gen];
        if (!g || !g.shows) return;
        container.querySelectorAll('[data-p]').forEach(function (el) {
            el.style.display = g.shows(values, el.dataset.p) ? '' : 'none';
        });
    }

    // Read a change from one of those controls into values; true if it was one.
    function readParamChange(e, values) {
        var el = e.target;
        var key = el.dataset && el.dataset.k;
        if (!key) return false;
        if (el.type === 'checkbox') values[key] = el.checked ? 1 : 0;
        else if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') values[key] = el.value;
        else {
            values[key] = parseFloat(el.value);
            var span = el.parentNode.querySelector('.slider-value');
            if (span) span.textContent = (+el.value).toFixed(decimals(el.step));
        }
        return true;
    }

    function syncPatternUI() {
        var gens = $('pattern-gens');
        gens.innerHTML = Object.keys(Patterns.GENERATORS)
            .filter(function (g) {
                return !Patterns.GENERATORS[g].img;
            })
            .map(function (g) {
                var on = g === pattern.gen;
                return (
                    '<button type="button" class="ld-btn pattern-gen-btn' +
                    (on ? ' active' : '') +
                    '" data-gen="' +
                    g +
                    '" aria-pressed="' +
                    on +
                    '">' +
                    Patterns.GENERATORS[g].name +
                    '</button>'
                );
            })
            .join('');
        $('opt-pattern-preset').innerHTML =
            '<option value="">Choose a preset…</option>' +
            Patterns.PRESETS.filter(function (p) {
                return p[1] === pattern.gen;
            })
                .map(function (p) {
                    return (
                        '<option value="' + escapeXml(p[0]) + '">' + escapeXml(p[0]) + '</option>'
                    );
                })
                .join('');
        $('opt-seed').value = pattern.seed;
        buildParamControls($('pattern-params'), pattern.gen, pattern.params[pattern.gen]);
    }

    function schedulePattern() {
        if (mode !== 'pattern') return;
        clearTimeout(patternTimer);
        patternTimer = setTimeout(generatePattern, 80);
    }

    // Growth fills the letters (or the space around them) instead of being cut by them.
    var growthFonts = {};
    function growthParams(params) {
        var ko = knockoutSettings();
        if (!ko.on) return params;
        if (!growthFonts[ko.font]) return null;
        var m = Decor.makeMask(ko, pageBox(), canvasDim.widthMm, canvasDim.heightMm);
        if (!m) return params;
        var test = ko.inside
            ? m.cut
            : function (x, y) {
                  return !m.cut(x, y);
              };
        return Object.assign({}, params, { _mask: Growth.maskFrom(test, m.W, m.H, m.s) });
    }

    // fromGrowth: a redraw as the growth pattern grows, not a change of the user's.
    function generatePattern(fromGrowth) {
        if (mode !== 'pattern' || !paperReady || !canvasDim) return;
        clearTimeout(patternTimer);
        var t0 = performance.now();
        var dim = canvasDim;
        var m = marginIn() * 25.4;
        var box = { x: m, y: m, w: dim.widthMm - 2 * m, h: dim.heightMm - 2 * m };
        var note = $('pattern-note');
        if (box.w < 5 || box.h < 5) {
            showNotice('The margin leaves no room to draw. Make it smaller.');
            return;
        }
        var params = pattern.params[pattern.gen];
        if (pattern.gen === 'growth') {
            params = growthParams(params);
            if (!params) {
                var font = knockoutSettings().font;
                Decor.loadFont(font).then(function () {
                    growthFonts[font] = true;
                    schedulePattern();
                });
                return;
            }
        }
        // One undo step per burst of changes, not one per slider tick.
        var mine = fromGrowth !== true;
        if (mine && liveGroups().length && Editor.initialized && t0 - lastSnapshotAt > 800) {
            Editor.saveSnapshot();
        }
        if (mine) lastSnapshotAt = t0;
        var res;
        try {
            res = Patterns.generate(pattern.gen, params, pattern.seed, box);
        } catch (e) {
            console.error('Pattern error:', e);
            showNotice('That pattern could not be drawn: ' + (e.message || e));
            return;
        }
        var result = drawPolylines(
            res.lines,
            box,
            pattern.seed,
            Patterns.GENERATORS[pattern.gen].name,
            t0
        );
        lastRenderResult = result;
        note.textContent = res.note;
        if (res.note) show(note);
        else hide(note);
        updateStats(result);
        updateLayers();
        savePatternState();
        decorate(true);
    }

    // Growth runs in the background; draw it again each time it has grown more.
    function setupGrowth() {
        Growth.onUpdate = function (progress, done) {
            var inPattern = mode === 'pattern' && pattern.gen === 'growth';
            var behind = mode === 'photo' && stackSettings().on && stack.gen === 'growth';
            // Nothing on screen uses it any more.
            if (!inPattern && !behind) return Growth.stop();
            setProgress(done ? 0 : Math.max(2, Math.round(progress * 100)), 'Growing\u2026');
            if (inPattern) generatePattern(true);
            else decorate(false);
        };
    }

    function setupPatterns() {
        setupGrowth();
        loadPatternState();
        syncPatternUI();
        $('pattern-gens').addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-gen]');
            if (!btn) return;
            pattern.gen = btn.dataset.gen;
            syncPatternUI();
            generatePattern();
        });
        $('pattern-params').addEventListener('input', function (e) {
            if (readParamChange(e, pattern.params[pattern.gen])) schedulePattern();
        });
        $('pattern-params').addEventListener('change', function (e) {
            if (e.target.type === 'checkbox' && readParamChange(e, pattern.params[pattern.gen]))
                schedulePattern();
        });
        $('opt-pattern-preset').addEventListener('change', function (e) {
            var name = e.target.value;
            var p = Patterns.PRESETS.find(function (q) {
                return q[0] === name;
            });
            if (!p) return;
            pattern.gen = p[1];
            pattern.params[p[1]] = Object.assign(Patterns.defaults(p[1]), p[2]);
            syncPatternUI();
            $('opt-pattern-preset').value = name;
            generatePattern();
        });
        $('opt-seed').addEventListener('change', function (e) {
            pattern.seed = Math.abs(parseInt(e.target.value)) || 0;
            e.target.value = pattern.seed;
            generatePattern();
        });
        $('btn-reseed').addEventListener('click', function () {
            pattern.seed = Math.floor(Math.random() * 99999);
            $('opt-seed').value = pattern.seed;
            generatePattern();
        });

        // Squiggle, spiral and sketch settings in Photo mode.
        var wave = $('wave-options');
        wave.addEventListener('click', function (e) {
            if (!e.target.closest('#btn-sketch-reshuffle')) return;
            sketchSeed = 1 + Math.floor(Math.random() * 99998);
            if (imageLoaded) generate();
        });
        wave.addEventListener('input', function (e) {
            var kind = readOption('opt-render-mode');
            if (waveParams[kind] && readParamChange(e, waveParams[kind])) {
                if (e.target.tagName === 'SELECT') showParamsFor(wave, kind, waveParams[kind]);
                scheduleAutoGenerate();
            }
        });
        wave.addEventListener('change', function (e) {
            var kind = readOption('opt-render-mode');
            if (
                e.target.type === 'checkbox' &&
                waveParams[kind] &&
                readParamChange(e, waveParams[kind])
            )
                scheduleAutoGenerate();
        });
    }

    // ── Photo / Pattern mode ──
    function setMode(next, opts) {
        mode = next === 'pattern' ? 'pattern' : 'photo';
        try {
            localStorage.setItem('ld-mode', mode);
        } catch (e) {
            /* ignore */
        }
        document.querySelectorAll('.mode-btn').forEach(function (b) {
            var on = b.dataset.mode === mode;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on);
        });
        document.querySelectorAll('[data-mode-only]').forEach(function (el) {
            if (el.dataset.modeOnly === mode) show(el);
            else hide(el);
        });
        updateRenderModeUI();
        if (mode === 'pattern' && typeof Ripple !== 'undefined') Ripple.setActive(false);
        hide($('pattern-note'));

        if (mode === 'pattern') {
            hide($('empty-state'));
            show($('canvas-wrapper'));
            setupCanvas();
            generatePattern();
        } else if (imageLoaded) {
            show($('canvas-wrapper'));
            setupCanvas();
            if (!(opts && opts.quiet)) generate();
        } else {
            if (paperReady) {
                paper.project.activeLayer.removeChildren();
                if (Editor.initialized) Editor.clearHistory();
                updateLayers();
                updateStats();
            }
            hide($('canvas-wrapper'));
            show($('empty-state'));
            $('btn-generate').disabled = true;
        }
    }

    function setupModeSwitch() {
        document.querySelectorAll('.mode-btn').forEach(function (b) {
            b.addEventListener('click', function () {
                if (b.dataset.mode !== mode) setMode(b.dataset.mode);
            });
        });
        $('btn-empty-upload').addEventListener('click', function () {
            $('file-input').click();
        });
        $('btn-empty-pattern').addEventListener('click', function () {
            setMode('pattern');
        });
    }

    // The groups currently on the canvas (reflects erasing, moving and undo).
    function liveGroups() {
        if (!paper.project) return [];
        return paper.project.activeLayer.children.filter(function (item) {
            return item instanceof paper.Group;
        });
    }

    // ── Stats + Layers ──
    function updateStats(result) {
        var groups = liveGroups();
        var paths = 0;
        var points = 0;
        groups.forEach(function (g) {
            if (!g.visible) return;
            g.children.forEach(function (p) {
                if (p.segments) {
                    paths++;
                    points += p.segments.length;
                }
            });
        });
        $('stat-paths').textContent = paths;
        $('stat-points').textContent = points;
        if (result) $('stat-time').textContent = result.renderTimeMs + 'ms';
        $('stat-gpu').textContent = readOption('opt-gpu') && GPUProcessor.available ? 'On' : 'Off';

        var dim = getCanvasDimensions();
        var est = LineRender.estimatePlotTime(groups, dim.dpi);
        $('stat-plot-time').textContent = est.formatted;
        $('stat-draw-dist').textContent = est.drawDistM + ' m';
        $('stat-travel-dist').textContent = est.travelDistM + ' m';
        $('stat-pen-lifts').textContent = est.penLifts;
        var before = cleanupActive() ? cleanBefore : null;
        $('stat-plot-before').textContent = before ? before.formatted : '-';
        updateCleanupSummary(est);
    }

    function updateLayers() {
        const list = $('layer-list');
        list.innerHTML = '';
        liveGroups().forEach(function (group, i) {
            const item = document.createElement('div');
            item.className = 'layer-item';
            const swatch = document.createElement('span');
            swatch.className = 'layer-color';
            swatch.style.background =
                group.strokeColor && group.strokeColor.toCSS
                    ? group.strokeColor.toCSS(true)
                    : readOption('opt-stroke-color') || '#313639';
            const label = document.createElement('span');
            label.className = 'layer-name';
            label.textContent = group.name || 'Layer ' + (i + 1);
            const toggle = document.createElement('button');
            toggle.className = 'layer-toggle' + (group.visible ? '' : ' hidden');
            toggle.title = 'Toggle visibility';
            toggle.innerHTML = group.visible ? '&#9673;' : '&#9675;';
            item.appendChild(swatch);
            item.appendChild(label);
            item.appendChild(toggle);

            item.querySelector('.layer-toggle').addEventListener('click', function (e) {
                e.stopPropagation();
                group.visible = !group.visible;
                this.innerHTML = group.visible ? '&#9673;' : '&#9675;';
                if (!group.visible) this.classList.add('hidden');
                else this.classList.remove('hidden');
                paper.view.draw();
                updateStats();
            });

            item.addEventListener('click', function () {
                document.querySelectorAll('.layer-item').forEach(function (el) {
                    el.classList.remove('selected');
                });
                item.classList.add('selected');
            });

            list.appendChild(item);
        });
    }

    function updateSelectionInfo(item) {
        const el = $('selection-info');
        if (!item) {
            el.innerHTML = '<p class="muted">No selection</p>';
            return;
        }
        let info = '';
        if (item instanceof paper.Path) {
            info =
                '<div class="info-row"><span>Type</span><span>Path</span></div>' +
                '<div class="info-row"><span>Segments</span><span>' +
                item.segments.length +
                '</span></div>' +
                '<div class="info-row"><span>Length</span><span>' +
                Math.round(item.length) +
                'px</span></div>' +
                '<div class="info-row"><span>Closed</span><span>' +
                (item.closed ? 'Yes' : 'No') +
                '</span></div>';
        } else if (item instanceof paper.Group) {
            info =
                '<div class="info-row"><span>Type</span><span>Group</span></div>' +
                '<div class="info-row"><span>Children</span><span>' +
                item.children.length +
                '</span></div>';
        } else {
            info =
                '<div class="info-row"><span>Type</span><span>' + item.className + '</span></div>';
        }
        el.innerHTML = info;
    }

    function updateHistoryButtons() {
        $('btn-undo').disabled = !Editor.canUndo;
        $('btn-redo').disabled = !Editor.canRedo;
    }

    function updateZoomLabel(level) {
        $('zoom-level').textContent = Math.round(level * 100) + '%';
    }

    // ── Export ──
    function timestamp() {
        var now = new Date();
        return [now.getHours(), now.getMinutes(), now.getSeconds()]
            .map(function (n) {
                return String(n).padStart(2, '0');
            })
            .join('.');
    }

    function sizeLabel(dim) {
        if (readOption('opt-units') === 'in') {
            var r = function (v) {
                return String(Math.round(v * 100) / 100).replace('.', '_');
            };
            return r(dim.widthIn) + 'x' + r(dim.heightIn) + 'in';
        }
        return Math.round(dim.widthMm) + 'x' + Math.round(dim.heightMm) + 'mm';
    }

    function download(blob, filename) {
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.download = filename;
        link.href = url;
        document.body.appendChild(link);
        link.click();
        link.remove();
        // Revoking immediately can cancel large downloads in some browsers.
        setTimeout(function () {
            URL.revokeObjectURL(url);
        }, 4000);
    }

    function hasDrawing() {
        var any = liveGroups().some(function (g) {
            return g.visible && g.children.length;
        });
        if (!any) showNotice('Generate a drawing first.');
        return any;
    }

    function escapeXml(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return '&#' + c.charCodeAt(0) + ';';
        });
    }

    /**
     * Build a plotter-ready SVG: physical size in millimetres, a viewBox in canvas
     * pixels, only visible groups, and each group as an Inkscape layer so the
     * AxiDraw extension, vpype and Saxi can plot or swap pens per layer.
     * layers: [{ name, groups[], color? }]
     */
    function buildSVG(layers, opts) {
        opts = opts || {};
        var dim = getCanvasDimensions();
        var parts = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" ' +
                'width="' +
                +dim.widthMm.toFixed(3) +
                'mm" height="' +
                +dim.heightMm.toFixed(3) +
                'mm" ' +
                'viewBox="0 0 ' +
                dim.widthPx +
                ' ' +
                dim.heightPx +
                '">'
        ];
        if (opts.background) {
            parts.push(
                '<rect width="100%" height="100%" fill="' + escapeXml(opts.background) + '"/>'
            );
        }
        layers.forEach(function (layer, i) {
            var inner = '';
            layer.groups.forEach(function (g) {
                if (!g.visible) return;
                g.children.forEach(function (p) {
                    if (!p.segments || p.segments.length < 2) return;
                    var c = p.clone({ insert: false });
                    c.selected = false;
                    if (layer.color) c.strokeColor = layer.color;
                    c.fillColor = null;
                    inner += c.exportSVG({ asString: true, precision: 2 });
                });
            });
            if (!inner) return;
            parts.push(
                '<g inkscape:groupmode="layer" inkscape:label="' +
                    (i + 1) +
                    ' ' +
                    escapeXml(layer.name) +
                    '" ' +
                    'fill="none" stroke-linecap="round" stroke-linejoin="round">' +
                    inner +
                    '</g>'
            );
        });
        parts.push('</svg>');
        return parts.join('\n');
    }

    function backgroundForExport() {
        return paperColor();
    }

    function exportPNG() {
        if (!hasDrawing()) return;
        var dim = getCanvasDimensions();
        // Rasterize from the vector drawing so the PNG is the full page at full
        // resolution, whatever the current zoom and pan are.
        var svg = buildSVG(
            liveGroups().map(function (g) {
                return { name: g.name, groups: [g] };
            }),
            { background: backgroundForExport() }
        ).replace(
            /width="[^"]+mm" height="[^"]+mm"/,
            'width="' + dim.widthPx + '" height="' + dim.heightPx + '"'
        );
        var img = new Image();
        var url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        img.onload = function () {
            var c = document.createElement('canvas');
            c.width = dim.widthPx;
            c.height = dim.heightPx;
            c.getContext('2d').drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            c.toBlob(function (blob) {
                if (blob) download(blob, 'LineDrawing-' + timestamp() + '.png');
                else showNotice('PNG export failed. Try a lower DPI.');
            }, 'image/png');
        };
        img.onerror = function () {
            URL.revokeObjectURL(url);
            showNotice('PNG export failed. Try a lower DPI.');
        };
        img.src = url;
    }

    function exportSVG() {
        if (!hasDrawing()) return;
        var dim = getCanvasDimensions();
        var svg = buildSVG(
            liveGroups().map(function (g) {
                return { name: g.name, groups: [g] };
            })
        );
        download(
            new Blob([svg], { type: 'image/svg+xml' }),
            'LineDrawing-' + sizeLabel(dim) + '.svg'
        );
    }

    /**
     * Multi-colour export: one SVG with up to three pen layers (light, mid,
     * dark), splitting the contour levels in order. Plot layer by layer and
     * swap pens between them.
     */
    function exportMultiColorLayers() {
        if (!hasDrawing()) return;
        var groups = liveGroups().filter(function (g) {
            return g.visible && g.children.length;
        });
        if (groups.length < 2) {
            showNotice(
                'Multi-color export needs at least 2 layers. Raise contour levels or turn on hatching.'
            );
            return;
        }
        var dim = getCanvasDimensions();
        var count = Math.min(3, groups.length);
        var names = ['light', 'mid', 'dark'].slice(3 - count);
        var colors = ['#9a9a9a', '#555555', '#000000'].slice(3 - count);
        var layers = names.map(function (n, i) {
            return { name: n + ' pen', color: colors[i], groups: [] };
        });
        // Spread levels evenly across pens (4 levels over 3 pens → 2/1/1, not 2/2/0).
        groups.forEach(function (g, i) {
            layers[Math.floor((i * count) / groups.length)].groups.push(g);
        });
        download(
            new Blob([buildSVG(layers)], { type: 'image/svg+xml' }),
            'LineDrawing-' + sizeLabel(dim) + '-' + count + 'pens.svg'
        );
        showNotice(
            'Saved one SVG with ' + count + ' pen layers. Plot each layer with its own pen.'
        );
    }

    function exportGCode() {
        if (!hasDrawing()) return;
        var dim = getCanvasDimensions();
        var dpi = dim.dpi;
        var W = dim.widthMm;
        var H = (dim.heightPx / dpi) * 25.4;
        var flattenTol = Math.max(0.25, dpi / 400);
        // Half a pixel of slack, so lines that only touch the edge aren't flagged.
        var tol = 12.7 / dpi + 0.01;

        // Each visible layer as lines of [x, y] in mm, machine Y up so the plot isn't mirrored.
        var out = 0;
        var layers = [];
        liveGroups().forEach(function (group) {
            if (!group.visible) return;
            var lines = [];
            group.children.forEach(function (path) {
                if (!path.segments || path.segments.length < 2) return;
                // Flatten curves so smoothing survives in G-code, which only has straight moves.
                var flat = path.clone({ insert: false });
                flat.flatten(flattenTol);
                var pts = flat.segments.map(function (sg) {
                    var x = (sg.point.x / dpi) * 25.4;
                    var y = H - (sg.point.y / dpi) * 25.4;
                    if (x < -tol || x > W + tol || y < -tol || y > H + tol) out++;
                    return [x, y];
                });
                if (flat.closed && pts.length) pts.push(pts[0]);
                if (pts.length > 1) lines.push(pts);
            });
            if (!lines.length) return;
            var c = group.strokeColor;
            layers.push({ name: group.name || 'Layer', color: c ? c.toCSS(true) : '', lines: lines });
        });
        if (!layers.length) return;

        if (out) {
            var ok = confirm(
                out +
                    ' points of the drawing are past the paper edge.\n\n' +
                    'OK: cut the lines at the paper edge in the G-code (your drawing is not changed).\n' +
                    'Cancel: stop, so you can fix the drawing first.'
            );
            if (!ok) return;
            layers.forEach(function (l) {
                l.lines = [].concat.apply(
                    [],
                    l.lines.map(function (pts) {
                        return clipPolyline(pts, W, H);
                    })
                );
            });
        }

        var swaps = penCount() > 1 && layers.length > 1;
        function xy(p) {
            return 'X' + p[0].toFixed(3) + ' Y' + p[1].toFixed(3);
        }
        var g = [];
        g.push('; Line Drawing Studio G-code');
        g.push('; Page: ' + +W.toFixed(1) + ' x ' + +dim.heightMm.toFixed(1) + ' mm, origin bottom-left');
        g.push('; Pen up = M3 S0, pen down = M3 S1000 (servo pen lift). Adjust for your machine.');
        if (swaps) {
            g.push(
                '; Pen order: ' +
                    layers
                        .map(function (l) {
                            return l.name + (l.color ? ' ' + l.color : '');
                        })
                        .join(', ')
            );
            g.push('; Between pens the plotter lifts the pen, goes to X0 Y0 and pauses with M0.');
            g.push('; Swap the pen, then resume. If your machine ignores M0, change it (e.g. M1 or M226).');
        }
        g.push('G21 ; millimetres');
        g.push('G90 ; absolute positioning');
        g.push('M3 S0 ; pen up');
        g.push('G0 X0 Y0');
        var paths = 0;
        layers.forEach(function (l, li) {
            var label = l.name + (l.color ? ' (' + l.color + ')' : '');
            if (swaps && li > 0) {
                // The pen is already up after the last line.
                g.push('G0 X0 Y0');
                g.push('M0 ; swap to ' + label + ', then resume');
            }
            g.push('; ' + label);
            l.lines.forEach(function (pts) {
                if (pts.length < 2) return;
                paths++;
                g.push('G0 ' + xy(pts[0]));
                g.push('M3 S1000 ; pen down');
                for (var i = 1; i < pts.length; i++) {
                    g.push('G1 ' + xy(pts[i]) + (i === 1 ? ' F3000' : ''));
                }
                g.push('M3 S0 ; pen up');
            });
        });
        g.push('G0 X0 Y0');
        g.push('M2');
        g.push('; ' + paths + ' paths');
        download(
            new Blob([g.join('\n')], { type: 'text/plain' }),
            'LineDrawing-' + sizeLabel(dim) + '.gcode'
        );
        if (out) showNotice('Lines past the paper edge were cut off in the G-code.');
    }

    // Cut a line of [x, y] points to the box 0..w, 0..h (Liang-Barsky per segment).
    // Returns the pieces that stay inside.
    function clipPolyline(pts, w, h) {
        var pieces = [];
        var cur = null;
        for (var i = 1; i < pts.length; i++) {
            var a = pts[i - 1];
            var b = pts[i];
            var dx = b[0] - a[0];
            var dy = b[1] - a[1];
            var t0 = 0;
            var t1 = 1;
            var p = [-dx, dx, -dy, dy];
            var q = [a[0], w - a[0], a[1], h - a[1]];
            var keep = true;
            for (var k = 0; k < 4 && keep; k++) {
                if (p[k] === 0) {
                    if (q[k] < 0) keep = false;
                } else {
                    var t = q[k] / p[k];
                    if (p[k] < 0) t0 = Math.max(t0, t);
                    else t1 = Math.min(t1, t);
                    if (t0 > t1) keep = false;
                }
            }
            if (!keep) {
                cur = null;
                continue;
            }
            var s = [a[0] + t0 * dx, a[1] + t0 * dy];
            var e = [a[0] + t1 * dx, a[1] + t1 * dy];
            if (!cur || t0 > 0) {
                cur = [s];
                pieces.push(cur);
            }
            cur.push(e);
            if (t1 < 1) cur = null;
        }
        return pieces.filter(function (pc) {
            return pc.length > 1;
        });
    }

    // ── Panel toggle ──
    function setupPanelToggles() {
        document.querySelectorAll('.panel-title[data-toggle]').forEach(function (title) {
            title.addEventListener('click', function () {
                const panelId = title.getAttribute('data-toggle');
                const body = $(panelId);
                if (body) {
                    title.classList.toggle('collapsed');
                    body.classList.toggle('collapsed');
                }
            });
        });
    }

    // ── Slider value displays ──
    function setupSliderValues() {
        document.querySelectorAll('.slider-value[data-for]').forEach(function (span) {
            const input = $(span.getAttribute('data-for'));
            if (input) {
                var suffix = span.getAttribute('data-suffix') || '';
                input.addEventListener('input', function () {
                    span.textContent = input.value + suffix;
                });
            }
        });
    }

    // ── File input / drag-drop ──
    function setupImageInput() {
        const dropZone = $('drop-zone');
        const fileInput = $('file-input');

        dropZone.addEventListener('click', function () {
            fileInput.click();
        });

        fileInput.addEventListener('change', function () {
            if (fileInput.files && fileInput.files[0]) {
                loadImage(URL.createObjectURL(fileInput.files[0]), fileInput.files[0]);
            }
        });

        dropZone.addEventListener('dragover', function (e) {
            e.preventDefault();
            dropZone.classList.add('drag-over');
        });
        dropZone.addEventListener('dragleave', function () {
            dropZone.classList.remove('drag-over');
        });
        dropZone.addEventListener('drop', function (e) {
            e.preventDefault();
            dropZone.classList.remove('drag-over');
            if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                loadImage(URL.createObjectURL(e.dataTransfer.files[0]), e.dataTransfer.files[0]);
            }
        });

        $('btn-change-image').addEventListener('click', function () {
            fileInput.click();
        });

        document.querySelectorAll('[data-sample]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                loadSample(btn.getAttribute('data-sample'));
            });
        });
    }

    // Sample photos in samples/, also opened by link: ?sample=portrait|laughing|building.
    var SAMPLES = ['portrait', 'laughing', 'building'];
    function loadSample(name) {
        if (SAMPLES.indexOf(name) < 0) return;
        if (mode !== 'photo') setMode('photo');
        loadImage('samples/' + name + '.jpg');
    }

    // ── Background removal toggle ──
    function setupBackgroundRemoval() {
        const checkbox = $('opt-remove-bg');

        checkbox.addEventListener('change', async function () {
            if (!originalImageSrc) return;
            var forImage = originalImageSrc;

            if (checkbox.checked) {
                checkbox.disabled = true;
                try {
                    // Reuse the result if this photo was already processed
                    if (!bgRemovedImageSrc) {
                        var result = await removeImageBackground(forImage);
                        // A new photo was loaded while this one was processing
                        if (forImage !== originalImageSrc) {
                            URL.revokeObjectURL(result);
                            return;
                        }
                        bgRemovedImageSrc = result;
                    }
                    if (checkbox.checked) await swapSourceImage(bgRemovedImageSrc);
                } catch (error) {
                    // Revert checkbox on error
                    if (forImage === originalImageSrc) checkbox.checked = false;
                } finally {
                    checkbox.disabled = false;
                }
            } else {
                updateBgRemovalStatus(null, false);
                await swapSourceImage(originalImageSrc);
            }
        });
    }

    // ── Frame and look of the photo ──
    var FRAME_DEFAULTS = {
        'opt-image-scale': 100,
        'opt-image-rotate': 0,
        'opt-image-x': 0,
        'opt-image-y': 0,
        'opt-image-flip': false
    };
    var LOOK_DEFAULTS = {};
    LOOK_KEYS.forEach(function (k) {
        LOOK_DEFAULTS['opt-look-' + k] = Photo.NEUTRAL[k];
    });

    var reframeQueued = false;
    // Redraw the photo once per frame, however many controls changed.
    function queueReframe(opts) {
        if (!imageLoaded || mode !== 'photo' || reframeQueued) return;
        reframeQueued = true;
        requestAnimationFrame(function () {
            reframeQueued = false;
            setupCanvas(opts);
        });
    }

    // Set controls as if moved by hand, so the photo and auto-generate follow.
    function setControls(values, quiet) {
        Object.keys(values).forEach(function (id) {
            setControlValue(id, values[id]);
            var el = $(id);
            // setControlValue already fires change for checkboxes and selects.
            if (!quiet && el.type === 'range') el.dispatchEvent(new Event('input'));
        });
    }

    function setupImagePositioning() {
        var ids = Object.keys(FRAME_DEFAULTS).concat(Object.keys(LOOK_DEFAULTS), ['opt-image-fit']);
        ids.forEach(function (id) {
            var el = $(id);
            el.addEventListener(el.type === 'range' ? 'input' : 'change', function () {
                queueReframe();
            });
        });

        $('btn-rotate-90').addEventListener('click', function () {
            var v = (readOption('opt-image-rotate') || 0) + 90;
            setControls({ 'opt-image-rotate': v > 180 ? v - 360 : v });
        });
        $('btn-reset-position').addEventListener('click', function () {
            setControls(FRAME_DEFAULTS);
        });
        $('btn-reset-look').addEventListener('click', function () {
            setControls(LOOK_DEFAULTS);
        });
        $('btn-auto-levels').addEventListener('click', function () {
            var img = $('source-img');
            if (!imageLoaded || !img.naturalWidth) return;
            var k = Math.min(1, 400 / Math.max(img.naturalWidth, img.naturalHeight));
            var c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(img.naturalWidth * k));
            c.height = Math.max(1, Math.round(img.naturalHeight * k));
            var ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0, c.width, c.height);
            var lv = Photo.autoLevels(ctx.getImageData(0, 0, c.width, c.height).data);
            setControls({ 'opt-look-black': lv.black, 'opt-look-white': lv.white });
        });

        setupMovePhotoTool();
    }

    // Move photo: drag the photo on the paper. A paper.js tool like the Ripple centers.
    var moveTool = null;
    function moveToolOn() {
        return !!moveTool && paper.tool === moveTool;
    }
    function updateMoveButton() {
        var b = $('btn-move-photo');
        var on = moveToolOn();
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on);
        b.textContent = on ? 'Moving photo' : 'Move photo';
    }
    function setupMovePhotoTool() {
        $('btn-move-photo').addEventListener('click', function () {
            if (!paperReady) return;
            if (moveToolOn()) {
                $('tool-select').click();
                return;
            }
            if (!moveTool) {
                moveTool = new paper.Tool();
                moveTool.name = 'move-photo';
                var down = null;
                var start = null;
                moveTool.onMouseDown = function (e) {
                    if (!imageLoaded || mode !== 'photo' || !frameBox) return;
                    down = e.point;
                    start = [readOption('opt-image-x') || 0, readOption('opt-image-y') || 0];
                };
                moveTool.onMouseDrag = function (e) {
                    if (!down) return;
                    var clampPct = function (v) {
                        return Math.max(-150, Math.min(150, Math.round(v)));
                    };
                    setControlValue('opt-image-x', clampPct(start[0] + ((e.point.x - down.x) / frameBox.w) * 100));
                    setControlValue('opt-image-y', clampPct(start[1] + ((e.point.y - down.y) / frameBox.h) * 100));
                    queueReframe({ photoOnly: true });
                };
                moveTool.onMouseUp = function () {
                    if (!down) return;
                    down = null;
                    setupCanvas();
                    scheduleAutoGenerate();
                };
            }
            moveTool.activate();
            document.querySelectorAll('.tool-group .tool-btn').forEach(function (b) {
                b.classList.remove('active');
            });
            $('c-output').style.cursor = 'move';
            // Show the photo while it is being framed.
            $('c-input').classList.remove('hide-source');
            $('btn-toggle-source').classList.add('active');
            updateMoveButton();
        });
        document.addEventListener('click', function (e) {
            // Another canvas tool (or Ripple's centers) was picked.
            if (e.target.closest('.tool-group .tool-btn, #btn-ripple-place')) setTimeout(updateMoveButton, 0);
        });
    }

    // ── Background option ──
    function setupBackgroundOption() {
        var wasBlack = readOption('opt-background') === 'black';
        $('opt-background').addEventListener('change', function () {
            const bgRow = $('bg-color-row');
            if (this.value === 'custom') show(bgRow);
            else hide(bgRow);
            // Swap a dark first pen for a light one on black paper, and back again.
            var isBlack = this.value === 'black';
            var pen = $('opt-stroke-color');
            if (isBlack && !wasBlack && /^#(313639|141414|000000)$/i.test(pen.value)) {
                pen.value = '#f4f4f4';
                recolorPens();
            } else if (!isBlack && wasBlack && pen.value.toLowerCase() === '#f4f4f4') {
                pen.value = '#313639';
                recolorPens();
            }
            wasBlack = isBlack;
            applyBackground();
        });
        $('opt-bg-color').addEventListener('input', function () {
            applyBackground();
        });
    }

    // ── Set a control value and update its display ──
    function setControlValue(id, val) {
        var el = $(id);
        if (!el) return;
        if (el.type === 'checkbox') {
            el.checked = !!val;
            el.dispatchEvent(new Event('change'));
            return;
        }
        el.value = val;
        if (el.tagName === 'SELECT') el.dispatchEvent(new Event('change'));
        var span = document.querySelector('.slider-value[data-for="' + id + '"]');
        if (span) {
            var suffix = span.getAttribute('data-suffix') || '';
            span.textContent = val + suffix;
        }
    }

    // ── Auto-threshold: histogram-based parameter tuning ──
    function autoThreshold() {
        if (!imageLoaded) return;

        var cInput = $('c-input');
        var w = cInput.width;
        var h = cInput.height;
        if (!w || !h) return;

        var ctx = cInput.getContext('2d');
        var imageData = ctx.getImageData(0, 0, w, h);
        var pixels = imageData.data;

        // Build brightness histogram, skip near-white background/margins
        var histogram = new Uint32Array(256);
        var contentPixels = 0;
        for (var i = 0; i < pixels.length; i += 4) {
            var lum = (pixels[i] * 77 + pixels[i + 1] * 150 + pixels[i + 2] * 29) >> 8;
            if (lum < 248) {
                histogram[lum]++;
                contentPixels++;
            }
        }

        if (contentPixels < 100) return;

        // Find brightness percentiles of the content pixels
        var cumulative = 0;
        var p5 = 0,
            p95 = 0;
        for (var b = 0; b < 256; b++) {
            cumulative += histogram[b];
            var pct = cumulative / contentPixels;
            if (!p5 && pct >= 0.05) p5 = b;
            if (!p95 && pct >= 0.95) p95 = b;
        }

        // Bracket the content range
        var threshLow = Math.max(10, p5);
        var threshHigh = Math.min(240, p95);

        // Ensure minimum usable range
        if (threshHigh - threshLow < 40) {
            threshLow = Math.max(10, threshLow - 20);
            threshHigh = Math.min(240, threshHigh + 20);
        }

        // Clamp to slider bounds
        threshLow = Math.max(0, Math.min(254, Math.round(threshLow)));
        threshHigh = Math.max(1, Math.min(255, Math.round(threshHigh)));

        // More levels for wider brightness ranges
        var range = threshHigh - threshLow;
        var levels = Math.max(3, Math.min(15, Math.round(range / 18)));

        // Min contour points: scale with resolution to filter noise
        var resolution = Math.sqrt(w * h);
        var minPoints = resolution > 2000 ? 4 : 3;

        // Apply to UI
        setControlValue('opt-thresh-low', threshLow);
        setControlValue('opt-thresh-high', threshHigh);
        setControlValue('opt-levels', levels);
        setControlValue('opt-min-points', minPoints);

        // Generate immediately
        generate();
    }

    // ── Auto Settings: comprehensive parameter optimization ──
    function autoSettings() {
        if (!imageLoaded) return;

        var cInput = $('c-input');
        var w = cInput.width;
        var h = cInput.height;
        if (!w || !h) return;

        var ctx = cInput.getContext('2d');
        var imageData = ctx.getImageData(0, 0, w, h);
        var pixels = imageData.data;

        // Build brightness histogram, skip near-white background/margins
        var histogram = new Uint32Array(256);
        var contentPixels = 0;
        var totalEdgeStrength = 0;

        for (var i = 0; i < pixels.length; i += 4) {
            var lum = (pixels[i] * 77 + pixels[i + 1] * 150 + pixels[i + 2] * 29) >> 8;
            if (lum < 248) {
                histogram[lum]++;
                contentPixels++;

                // Estimate edge strength (simple gradient)
                if (i > w * 4 && i < pixels.length - w * 4) {
                    var nextLum =
                        (pixels[i + 4] * 77 + pixels[i + 5] * 150 + pixels[i + 6] * 29) >> 8;
                    totalEdgeStrength += Math.abs(nextLum - lum);
                }
            }
        }

        if (contentPixels < 100) return;

        var avgEdgeStrength = totalEdgeStrength / contentPixels;

        // Find brightness percentiles
        var cumulative = 0;
        var p5 = 0,
            p95 = 0,
            p50 = 0;
        for (var b = 0; b < 256; b++) {
            cumulative += histogram[b];
            var pct = cumulative / contentPixels;
            if (!p5 && pct >= 0.05) p5 = b;
            if (!p50 && pct >= 0.5) p50 = b;
            if (!p95 && pct >= 0.95) p95 = b;
        }

        // Calculate image characteristics
        var threshLow = Math.max(10, p5);
        var threshHigh = Math.min(240, p95);
        var range = threshHigh - threshLow;
        var resolution = Math.sqrt(w * h);
        var isHighRes = resolution > 2000;
        var isLowContrast = range < 80;
        var hasStrongEdges = avgEdgeStrength > 15;

        // Ensure minimum usable range
        if (range < 40) {
            threshLow = Math.max(10, threshLow - 20);
            threshHigh = Math.min(240, threshHigh + 20);
            range = threshHigh - threshLow;
        }

        // Clamp thresholds
        threshLow = Math.max(0, Math.min(254, Math.round(threshLow)));
        threshHigh = Math.max(1, Math.min(255, Math.round(threshHigh)));

        // ── THRESHOLD & LEVELS ──
        var levels = Math.max(3, Math.min(15, Math.round(range / 18)));

        // ── MIN POINTS (noise filtering) ──
        var minPoints = isHighRes ? 4 : 3;

        // ── EDGE METHOD ──
        // Use Canny for technical images with strong edges, threshold for artistic
        var edgeMethod = hasStrongEdges && !isLowContrast ? 'canny' : 'threshold';

        // ── SIMPLIFICATION ──
        // Higher tolerance for high-res images to reduce path count
        // Lower tolerance for detailed work
        var tolerance;
        if (isHighRes) {
            tolerance = hasStrongEdges ? 2.5 : 3.5;
        } else {
            tolerance = hasStrongEdges ? 1.5 : 2.5;
        }

        // ── SMOOTHING ──
        // Use Catmull-Rom for organic images, none for technical/high-edge images
        var smoothType = hasStrongEdges ? 'none' : 'catmull-rom';
        var tension = hasStrongEdges ? 0 : -0.5;

        // ── STROKE WIDTH ──
        // Scale with resolution: smaller for high-res, larger for low-res
        var strokeWidth;
        if (isHighRes) {
            strokeWidth = 0.15;
        } else if (resolution > 1200) {
            strokeWidth = 0.2;
        } else {
            strokeWidth = 0.25;
        }

        // ── HATCHING ──
        // Enable hatching for low-contrast images to add visual interest
        var hatchEnabled = isLowContrast && range > 50;
        var hatchType = 'cross';
        var hatchSpacing = isHighRes ? 15 : 20;
        var hatchAngle = 45;
        var hatchBrightness = Math.round(p50);

        // ── WEIGHT VARIATION ──
        // Add variation for organic images, keep uniform for technical
        var weightVar = hasStrongEdges ? 0.2 : 0.4;

        // Apply all settings to UI
        setControlValue('opt-thresh-low', threshLow);
        setControlValue('opt-thresh-high', threshHigh);
        setControlValue('opt-levels', levels);
        setControlValue('opt-min-points', minPoints);
        setControlValue('opt-edge-method', edgeMethod);
        setControlValue('opt-simplify-method', 'rdp');
        setControlValue('opt-tolerance', tolerance);
        setControlValue('opt-smooth-type', smoothType);
        setControlValue('opt-tension', tension);
        setControlValue('opt-stroke-width', strokeWidth);
        setControlValue('opt-hatch-enable', hatchEnabled);
        setControlValue('opt-hatch-type', hatchType);
        setControlValue('opt-hatch-spacing', hatchSpacing);
        setControlValue('opt-hatch-angle', hatchAngle);
        setControlValue('opt-hatch-brightness', hatchBrightness);
        setControlValue('opt-weight-var', weightVar);

        // Generate immediately
        generate();
    }

    // ── Weight variation (brightness-adaptive stroke width) ──
    function applyWeightVariation(result, inputCanvas, baseWidth, variation) {
        var w = inputCanvas.width;
        var h = inputCanvas.height;
        var ctx = inputCanvas.getContext('2d');
        var imageData = ctx.getImageData(0, 0, w, h);
        var pixels = imageData.data;

        result.groups.forEach(function (group) {
            for (var i = 0; i < group.children.length; i++) {
                var path = group.children[i];
                if (!path.segments || !path.segments.length) continue;
                // Average the tone along the path itself, not at its bounding-box centre
                // (which for a loop is often a different region of the photo).
                var segs = path.segments;
                var step = Math.max(1, Math.floor(segs.length / 16));
                var sum = 0;
                var n = 0;
                for (var k = 0; k < segs.length; k += step) {
                    var pt = segs[k].point;
                    var cx = Math.round(Math.max(0, Math.min(w - 1, pt.x)));
                    var cy = Math.round(Math.max(0, Math.min(h - 1, pt.y)));
                    var idx = (cy * w + cx) * 4;
                    sum += pixels[idx] * 0.299 + pixels[idx + 1] * 0.587 + pixels[idx + 2] * 0.114;
                    n++;
                }
                var b = n ? sum / n : 255;
                // Darker areas → thicker strokes
                path.strokeWidth = baseWidth * (1 + variation * (1 - b / 255));
            }
        });
        // Single draw after all paths updated (was inside loop - major performance hit)
        paper.view.draw();
    }

    // ── Preset Management (Built-in + Custom) ──

    // Load custom presets from localStorage
    function loadCustomPresets() {
        try {
            var saved = localStorage.getItem('customPresets');
            return saved ? JSON.parse(saved) : {};
        } catch (e) {
            console.error('Failed to load custom presets:', e);
            return {};
        }
    }

    // Save custom presets to localStorage
    function saveCustomPresets(customPresets) {
        try {
            localStorage.setItem('customPresets', JSON.stringify(customPresets));
        } catch (e) {
            console.error('Failed to save custom presets:', e);
        }
    }

    // Get current settings as a preset object
    function getCurrentSettings() {
        var settings = {};
        // Collect all option values
        var optionIds = [
            'opt-levels',
            'opt-thresh-low',
            'opt-thresh-high',
            'opt-min-points',
            'opt-simplify-method',
            'opt-tolerance',
            'opt-smooth-type',
            'opt-tension',
            'opt-stroke-width',
            'opt-stroke-color',
            'opt-edge-method',
            'opt-hatch-enable',
            'opt-hatch-type',
            'opt-hatch-spacing',
            'opt-hatch-angle',
            'opt-hatch-direction',
            'opt-hatch-brightness',
            'opt-weight-var',
            'opt-gpu'
        ];
        optionIds.forEach(function (id) {
            var el = $(id);
            if (!el) return;
            if (el.type === 'checkbox') {
                settings[id] = el.checked;
            } else if (el.type === 'range' || el.type === 'number') {
                settings[id] = parseFloat(el.value);
            } else {
                settings[id] = el.value;
            }
        });
        return settings;
    }

    // Save current settings as a custom preset
    function saveCurrentPreset() {
        var name = prompt('Name this preset');
        if (!name || name.trim() === '') return;

        name = name.trim();

        // Don't allow overwriting built-in presets
        if (PRESETS[name.toLowerCase()]) {
            alert('"' + name + '" is a built-in preset. Pick another name.');
            return;
        }

        var customPresets = loadCustomPresets();
        customPresets[name] = getCurrentSettings();
        customPresets[name]._penMm = true;
        saveCustomPresets(customPresets);

        updatePresetButtons();
        // Saved; the new preset button appears in the list.
    }

    // Delete a custom preset
    function deleteCustomPreset(name) {
        if (!confirm('Delete preset "' + name + '"?')) return;

        var customPresets = loadCustomPresets();
        delete customPresets[name];
        saveCustomPresets(customPresets);

        updatePresetButtons();
    }

    // Update preset buttons to include custom presets
    function updatePresetButtons() {
        var container = $('preset-buttons');
        if (!container) return;

        container.innerHTML = '';

        // Built-in presets
        Object.keys(PRESETS).forEach(function (name) {
            var btn = document.createElement('button');
            btn.className = 'preset-btn';
            btn.textContent = name.charAt(0).toUpperCase() + name.slice(1);
            btn.onclick = function () {
                applyPreset(name);
            };
            container.appendChild(btn);
        });

        // Custom presets with delete button
        var customPresets = loadCustomPresets();
        Object.keys(customPresets).forEach(function (name) {
            var wrapper = document.createElement('div');
            wrapper.className = 'custom-preset-wrapper';

            var btn = document.createElement('button');
            btn.className = 'preset-btn custom-preset';
            btn.textContent = name;
            btn.onclick = function () {
                applyPreset(name, customPresets);
            };

            var deleteBtn = document.createElement('button');
            deleteBtn.className = 'preset-delete-btn';
            deleteBtn.textContent = '×';
            deleteBtn.title = 'Delete preset';
            deleteBtn.onclick = function (e) {
                e.stopPropagation();
                deleteCustomPreset(name);
            };

            wrapper.appendChild(btn);
            wrapper.appendChild(deleteBtn);
            container.appendChild(wrapper);
        });

        // Save current preset button
        var saveBtn = document.createElement('button');
        saveBtn.className = 'preset-btn save-preset-btn';
        saveBtn.textContent = '+ Save current';
        saveBtn.onclick = saveCurrentPreset;
        container.appendChild(saveBtn);
    }

    function applyPreset(name, customPresets) {
        var preset = PRESETS[name] || (customPresets || loadCustomPresets())[name];
        if (!preset) return;
        Object.keys(preset).forEach(function (id) {
            var el = $(id);
            if (!el) return;
            var val = preset[id];
            // Presets saved before pen width moved to mm hold screen pixels at 96 DPI.
            if (id === 'opt-stroke-width' && !PRESETS[name] && !preset._penMm) {
                val = Math.max(0.05, Math.round(((val * 25.4) / 96) * 20) / 20);
            }
            if (el.type === 'checkbox') {
                el.checked = val;
                el.dispatchEvent(new Event('change'));
            } else if (el.type === 'range') {
                el.value = val;
                el.dispatchEvent(new Event('input'));
            } else {
                el.value = val;
                el.dispatchEvent(new Event('change'));
            }
        });
    }

    function setupPresets() {
        // Initialize preset buttons (built-in + custom from localStorage)
        updatePresetButtons();
    }

    // ── Auto-generate ──
    function scheduleAutoGenerate() {
        // Patterns are quick to draw, so they always follow the controls.
        if (mode === 'pattern') {
            schedulePattern();
            return;
        }
        if (!readOption('opt-auto-generate') || !imageLoaded) return;
        if (processing) {
            rerunPending = true;
            return;
        }
        clearTimeout(autoGenTimer);

        // Adaptive debounce: starts responsive (300ms), increases if user keeps adjusting
        autoGenTimer = setTimeout(function () {
            generate();
            autoGenDelay = 300; // Reset after generation completes
        }, autoGenDelay);

        // Increase delay for next adjustment (max 600ms) to reduce churn during rapid changes
        autoGenDelay = Math.min(600, autoGenDelay + 150);
    }

    var NO_RETRACE = [
        'opt-pens',
        'opt-pen-split',
        'opt-pen2-color',
        'opt-pen3-color',
        'opt-pen4-color',
        'opt-stroke-color',
        'opt-ink-preview',
        'opt-background',
        'opt-bg-color',
        'opt-units',
        'opt-stroke-width'
    ];

    function setupAutoGenerate() {
        document
            .querySelectorAll('#sidebar-left input, #sidebar-left select')
            .forEach(function (el) {
                if (el.id === 'opt-auto-generate' || el.id === 'file-input') return;
                if (el.closest('#pattern-params, #wave-options, #panel-text, #panel-svg, #panel-cleanup')) return;
                var evt = el.type === 'range' ? 'input' : 'change';
                el.addEventListener(evt, function () {
                    // These change the look of the drawing without tracing the photo again.
                    if (mode === 'photo' && NO_RETRACE.indexOf(el.id) >= 0) return;
                    if (mode === 'pattern' && el.id === 'opt-ink-preview') return;
                    scheduleAutoGenerate();
                });
            });
    }

    // ── Mobile sidebar ──
    function setupMobileSidebar() {
        var sidebar = $('sidebar-left');
        var overlay = $('sidebar-overlay');

        $('btn-sidebar-toggle').addEventListener('click', function () {
            sidebar.classList.toggle('open');
            overlay.classList.toggle('visible');
        });

        overlay.addEventListener('click', function () {
            sidebar.classList.remove('open');
            overlay.classList.remove('visible');
        });

        // Close button inside sidebar (visible at 480px when sidebar is full-width)
        $('btn-sidebar-close').addEventListener('click', function () {
            sidebar.classList.remove('open');
            overlay.classList.remove('visible');
        });

        // Mobile generate button triggers generate + closes drawer
        $('btn-generate-mobile').addEventListener('click', function () {
            sidebar.classList.remove('open');
            overlay.classList.remove('visible');
            generate();
        });
    }

    // ── Render mode toggle (lines vs blind-contour vs stippling) ──
    // Show only the controls that the chosen render mode uses.
    function updateRenderModeUI() {
        if (mode !== 'photo') return;
        var renderMode = readOption('opt-render-mode');
        var traced = renderMode === 'lines' || renderMode === 'blind-contour';
        var wave = isPhotoGen(renderMode);
        if (renderMode === 'stippling') show($('stippling-options'));
        else hide($('stippling-options'));
        var oneLine = readOption('opt-one-line');
        $('dot-options').style.display = oneLine ? 'none' : '';
        $('one-line-options').style.display = oneLine ? '' : 'none';
        if (traced) show($('contour-options'));
        else hide($('contour-options'));
        if (traced) show($('section-lines'));
        else hide($('section-lines'));
        if (renderMode === 'lines') show($('section-hatching'));
        else hide($('section-hatching'));
        var waveBox = $('wave-options');
        if (waveParams.colors) waveParams.colors._count = penCount();
        if (penCount() > 1 && renderMode !== 'colors') show($('pen-split-row'));
        else hide($('pen-split-row'));
        if (wave) {
            buildParamControls(waveBox, renderMode, waveParams[renderMode]);
            if (Patterns.GENERATORS[renderMode].seeded) {
                waveBox.insertAdjacentHTML(
                    'beforeend',
                    '<button id="btn-sketch-reshuffle" class="ld-btn" type="button">Reshuffle</button>'
                );
            }
            if (renderMode === 'ripple' && typeof Ripple !== 'undefined')
                waveBox.insertAdjacentHTML('afterbegin', Ripple.panelHTML());
            show(waveBox);
        } else {
            hide(waveBox);
            waveBox.innerHTML = '';
        }
        if (typeof Ripple !== 'undefined') Ripple.setActive(renderMode === 'ripple');
    }

    function setupRenderModeToggle() {
        $('opt-one-line').addEventListener('change', updateRenderModeUI);
        $('opt-render-mode').addEventListener('change', function () {
            // Sketch reads best with a bolder pen, like a felt-tip. Only
            // swap it in while the pen width is still the untouched default.
            if (this.value === 'sketch' && !penWidthTouched && +$('opt-stroke-width').value === 0.3)
                setControlValue('opt-stroke-width', SKETCH_PEN_MM);
            // Color layers always start from four CMYK inks (cyan, magenta,
            // yellow, key), like PlotMaker, whatever pens were set before.
            if (this.value === 'colors') {
                $('opt-pens').value = '4';
                try {
                    setPenColors(ColorLayers.Palette.cmyk(4));
                    penSettingsChanged();
                } catch (e) {
                    // Nothing drawn yet: the panel below must still switch over.
                    console.warn(e);
                }
                showNotice('Color layers start with cyan, magenta, yellow and black pens. Change them under Style.');
            }
            updateRenderModeUI();
            scheduleAutoGenerate();
        });
        // Sketch is the first style a photo gets, so it starts with its own pen too.
        if ($('opt-render-mode').value === 'sketch') setControlValue('opt-stroke-width', SKETCH_PEN_MM);
        updateRenderModeUI();
    }

    // ── Hatching toggle ──
    function setupHatchingOption() {
        $('opt-hatch-enable').addEventListener('change', function () {
            var opts = $('hatch-options');
            if (this.checked) show(opts);
            else hide(opts);
        });
    }

    // ── Tool buttons ──
    function setupToolbar() {
        const toolButtons = {
            'tool-select': 'select',
            'tool-pan': 'pan',
            'tool-erase': 'erase'
        };
        Object.keys(toolButtons).forEach(function (btnId) {
            $(btnId).addEventListener('click', function () {
                document.querySelectorAll('.tool-group .tool-btn').forEach(function (b) {
                    b.classList.remove('active');
                });
                $(btnId).classList.add('active');
                if (Editor.initialized) {
                    Editor.setTool(toolButtons[btnId]);
                }
            });
        });

        $('btn-undo').addEventListener('click', function () {
            if (Editor.initialized) Editor.undo();
        });
        $('btn-redo').addEventListener('click', function () {
            if (Editor.initialized) Editor.redo();
        });

        $('btn-zoom-in').addEventListener('click', function () {
            if (Editor.initialized) Editor.zoom(1.25);
        });
        $('btn-zoom-out').addEventListener('click', function () {
            if (Editor.initialized) Editor.zoom(0.8);
        });
        $('btn-zoom-fit').addEventListener('click', function () {
            if (Editor.initialized) Editor.fitToView();
        });

        $('btn-toggle-source').addEventListener('click', function () {
            var cInput = $('c-input');
            cInput.classList.toggle('hide-source');
            $('btn-toggle-source').classList.toggle(
                'active',
                !cInput.classList.contains('hide-source')
            );
        });

        $('btn-auto-threshold').addEventListener('click', autoThreshold);
        $('btn-auto-settings').addEventListener('click', autoSettings);
        $('btn-export-png').addEventListener('click', exportPNG);
        $('btn-export-svg').addEventListener('click', exportSVG);
        $('btn-export-gcode').addEventListener('click', exportGCode);
        $('btn-export-layers').addEventListener('click', exportMultiColorLayers);
        $('btn-generate').addEventListener('click', function () {
            // Close mobile drawer if open
            $('sidebar-left').classList.remove('open');
            $('sidebar-overlay').classList.remove('visible');
            generate();
        });
    }

    // ── Keyboard shortcuts ──
    function setupKeyboard() {
        document.addEventListener('keydown', function (e) {
            // Ignore if typing in an input
            if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) || e.target.isContentEditable)
                return;
            if (!paper.project) return;

            if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
                e.preventDefault();
                if (Editor.initialized) Editor.undo();
            } else if (
                (e.ctrlKey || e.metaKey) &&
                (e.key === 'y' || (e.shiftKey && e.key === 'z'))
            ) {
                e.preventDefault();
                if (Editor.initialized) Editor.redo();
            } else if (e.key === 'v' || e.key === 'V') {
                $('tool-select').click();
            } else if (e.key === 'h' || e.key === 'H') {
                $('tool-pan').click();
            } else if (e.key === 'e' || e.key === 'E') {
                $('tool-erase').click();
            } else if (e.key === '=' || e.key === '+') {
                if (Editor.initialized) Editor.zoom(1.25);
            } else if (e.key === '-') {
                if (Editor.initialized) Editor.zoom(0.8);
            } else if (e.key === '0') {
                if (Editor.initialized) Editor.fitToView();
            } else if (e.key === 'Delete' || e.key === 'Backspace') {
                if (Editor.initialized) Editor.deleteSelection();
            }
        });
    }

    // ── Appearance (light or dark interface) ──
    // Follows the system setting until a choice is made, then remembers it.
    function setupThemeSwitcher() {
        const buttons = document.querySelectorAll('#appearance .seg-btn');
        const saved = localStorage.getItem('ld-appearance');
        const prefersDark =
            window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        localStorage.removeItem('edex-theme');

        function apply(mode) {
            document.body.classList.toggle('dark', mode === 'dark');
            buttons.forEach(function (b) {
                const on = b.dataset.appearance === mode;
                b.classList.toggle('active', on);
                b.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
        }

        apply(saved || (prefersDark ? 'dark' : 'light'));
        buttons.forEach(function (btn) {
            btn.addEventListener('click', function () {
                apply(this.dataset.appearance);
                localStorage.setItem('ld-appearance', this.dataset.appearance);
            });
        });
    }

    // ── Dimension controls ──
    function setupDimensionControls() {
        var widthEl = $('opt-width');
        var heightEl = $('opt-height');
        var preset = $('opt-paper-preset');
        var dpi = $('opt-dpi');
        var units = $('opt-units');
        var margin = $('opt-margin');
        var btnPortrait = $('btn-portrait');
        var btnLandscape = $('btn-landscape');
        var currentUnit = units.value;

        function round(v, unit) {
            return unit === 'in' ? Math.round(v * 100) / 100 : Math.round(v * 10) / 10;
        }

        function setMarginRange(unit) {
            margin.min = 0;
            margin.max = unit === 'in' ? 2 : 50;
            margin.step = unit === 'in' ? 0.125 : 1;
            var span = document.querySelector('.slider-value[data-for="opt-margin"]');
            if (span) {
                span.setAttribute('data-suffix', ' ' + unit);
                span.textContent = margin.value + ' ' + unit;
            }
            document.querySelectorAll('.unit-label').forEach(function (el) {
                el.textContent = unit;
            });
            widthEl.step = heightEl.step = unit === 'in' ? 0.25 : 1;
            widthEl.min = heightEl.min = unit === 'in' ? 1 : 25;
            widthEl.max = heightEl.max = unit === 'in' ? 48 : 1200;
        }

        function reloadIfNeeded() {
            updatePixelReadout();
            if (imageLoaded || mode === 'pattern') {
                setupCanvas();
                if (mode === 'pattern') generatePattern();
            }
        }

        // Paper preset (in mm) fills in width/height in the current units
        preset.addEventListener('change', function () {
            if (preset.value === 'custom') return;
            var parts = preset.value.split('x');
            var k = unitMm();
            var pw = round(parseFloat(parts[0]) / k, units.value);
            var ph = round(parseFloat(parts[1]) / k, units.value);
            // Respect current orientation
            if (btnLandscape.classList.contains('active') && ph > pw) {
                widthEl.value = ph;
                heightEl.value = pw;
            } else {
                widthEl.value = pw;
                heightEl.value = ph;
            }
            reloadIfNeeded();
        });

        // Manual width/height edits switch to Custom
        widthEl.addEventListener('change', function () {
            preset.value = 'custom';
            reloadIfNeeded();
        });
        heightEl.addEventListener('change', function () {
            preset.value = 'custom';
            reloadIfNeeded();
        });

        // Switching units converts the numbers; the sheet itself stays the same.
        units.addEventListener('change', function () {
            var f = currentUnit === 'in' ? 25.4 : 1 / 25.4;
            if (units.value === currentUnit) return;
            widthEl.value = round(parseFloat(widthEl.value) * f, units.value);
            heightEl.value = round(parseFloat(heightEl.value) * f, units.value);
            var mv = parseFloat(margin.value) * f;
            currentUnit = units.value;
            setMarginRange(currentUnit);
            margin.value = units.value === 'in' ? Math.round(mv * 8) / 8 : Math.round(mv);
            var span = document.querySelector('.slider-value[data-for="opt-margin"]');
            if (span) span.textContent = margin.value + ' ' + currentUnit;
            try {
                localStorage.setItem('ld-units', currentUnit);
            } catch (e) {
                /* ignore */
            }
            updatePixelReadout();
        });

        dpi.addEventListener('change', function () {
            updatePixelReadout();
            if (mode === 'pattern') reloadIfNeeded();
            else if (imageLoaded) setupCanvas({ keepDrawing: true });
        });

        // Margin change reloads image to re-draw with updated inset
        margin.addEventListener('change', reloadIfNeeded);

        // Orientation buttons swap width/height
        btnPortrait.addEventListener('click', function () {
            btnPortrait.classList.add('active');
            btnLandscape.classList.remove('active');
            var w = parseFloat(widthEl.value);
            var h = parseFloat(heightEl.value);
            if (w > h) {
                widthEl.value = h;
                heightEl.value = w;
                reloadIfNeeded();
            }
        });
        btnLandscape.addEventListener('click', function () {
            btnLandscape.classList.add('active');
            btnPortrait.classList.remove('active');
            var w = parseFloat(widthEl.value);
            var h = parseFloat(heightEl.value);
            if (h > w) {
                widthEl.value = h;
                heightEl.value = w;
                reloadIfNeeded();
            }
        });

        // Someone who chose inches before keeps inches.
        var savedUnit = null;
        try {
            savedUnit = localStorage.getItem('ld-units');
        } catch (e) {
            /* ignore */
        }
        if (savedUnit === 'in') {
            units.value = 'in';
            units.dispatchEvent(new Event('change'));
        } else {
            setMarginRange(currentUnit);
        }

        updatePixelReadout();

        window.addEventListener('resize', function () {
            fitCanvasToView();
        });
    }

    // ── Init ──
    function init() {
        setLoadingText('Setting up...');

        // Init GPU
        const gpuAvailable = GPUProcessor.init($('c-gpu'));
        if (!gpuAvailable) {
            $('opt-gpu').checked = false;
            $('opt-gpu').disabled = true;
        }

        setupPanelToggles();
        setupSliderValues();
        setupImageInput();
        setupBackgroundRemoval();
        setupImagePositioning();
        setupBackgroundOption();
        setupPatterns();
        setupRenderModeToggle();
        setupHatchingOption();
        setupPresets();
        setupToolbar();
        setupKeyboard();
        setupThemeSwitcher();
        setupDimensionControls();
        setupMobileSidebar();
        setupCleanup();
        setupPens();
        setupDecor();
        try {
            setupSvg();
        } catch (e) {
            console.error('SVG setup error:', e);
        }
        try {
            setupStack();
        } catch (e) {
            console.error('Pattern behind setup error:', e);
        }
        setupAutoGenerate();
        setupModeSwitch();

        // Disable generate until image loaded
        $('btn-generate').disabled = true;

        // Old links to Plotter studio arrive with #patterns.
        var startMode = 'photo';
        try {
            startMode = localStorage.getItem('ld-mode') || 'photo';
        } catch (e) {
            /* ignore */
        }
        if (/^#pattern/.test(location.hash)) startMode = 'pattern';
        setMode(startMode, { quiet: true });
        loadSample(new URLSearchParams(location.search).get('sample'));

        // Hide loading
        $('loading-overlay').classList.add('hidden');
        setTimeout(function () {
            hide($('loading-overlay'));
        }, 500);
    }

    // OpenCV is no longer needed to start; it loads when a photo is first traced.
    init();
})();
