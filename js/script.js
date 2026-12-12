/**
 * Line Drawing Studio — Main application controller.
 * Wires together UI, processing pipeline (LineRender), GPU module, and editor.
 */
(function () {
    'use strict';

    // ── State ──
    let imageLoaded = false;
    let processing = false;
    let lastRenderResult = null;
    // Size and DPI of the sheet the canvas was last set up for.
    let canvasDim = null;
    let autoGenTimer = null;
    let autoGenDelay = 300; // Adaptive delay for auto-generate
    let contentRect = null; // Area of the canvas covered by the photo, inside the margin
    let paperReady = false;

    // Background removal state
    let bgRemovalLibrary = null; // Lazy-loaded @imgly/background-removal
    let bgRemovalLoading = false;
    let originalImageSrc = null; // Store original before bg removal
    let bgRemovedImageSrc = null; // Store processed image

    // ── Presets ──
    const PRESETS = {
        sketch: {
            'opt-levels': 4,
            'opt-thresh-low': 30,
            'opt-thresh-high': 160,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 3.5,
            'opt-smooth-type': 'catmull-rom',
            'opt-tension': -0.5,
            'opt-stroke-width': 0.7,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': false,
            'opt-weight-var': 0.4
        },
        technical: {
            'opt-levels': 10,
            'opt-thresh-low': 15,
            'opt-thresh-high': 200,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 1,
            'opt-smooth-type': 'none',
            'opt-tension': 0,
            'opt-stroke-width': 0.5,
            'opt-edge-method': 'canny',
            'opt-hatch-enable': false,
            'opt-weight-var': 0
        },
        hatched: {
            'opt-levels': 3,
            'opt-thresh-low': 30,
            'opt-thresh-high': 150,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 2,
            'opt-smooth-type': 'catmull-rom',
            'opt-tension': -0.8,
            'opt-stroke-width': 0.6,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': true,
            'opt-hatch-type': 'cross',
            'opt-hatch-spacing': 6,
            'opt-hatch-angle': 45,
            'opt-hatch-brightness': 170,
            'opt-weight-var': 0
        },
        minimal: {
            'opt-levels': 2,
            'opt-thresh-low': 40,
            'opt-thresh-high': 120,
            'opt-simplify-method': 'visvalingam',
            'opt-tolerance': 6,
            'opt-smooth-type': 'geometric',
            'opt-tension': 0.5,
            'opt-stroke-width': 1,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': false,
            'opt-weight-var': 0
        },
        bold: {
            'opt-levels': 8,
            'opt-thresh-low': 10,
            'opt-thresh-high': 220,
            'opt-simplify-method': 'rdp',
            'opt-tolerance': 1.5,
            'opt-smooth-type': 'catmull-rom',
            'opt-tension': -0.6,
            'opt-stroke-width': 1.5,
            'opt-edge-method': 'threshold',
            'opt-hatch-enable': false,
            'opt-weight-var': 0.8
        }
    };

    // ── DOM refs (populated in init) ──
    const $ = (id) => document.getElementById(id);

    // ── Helpers ──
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
        fill.style.width = pct + '%';
        if (text) label.textContent = text;
    }

    function setLoadingText(msg) {
        const el = $('loading-text');
        if (el) el.textContent = msg;
    }

    // ── Canvas dimensions (inches + DPI) ──
    function getCanvasDimensions() {
        var w = parseFloat($('opt-width-in').value) || 8.5;
        var h = parseFloat($('opt-height-in').value) || 11;
        var dpi = parseInt(readOption('opt-dpi')) || 96;
        return {
            widthIn: w,
            heightIn: h,
            dpi: dpi,
            widthPx: Math.round(w * dpi),
            heightPx: Math.round(h * dpi)
        };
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
                originalImageSrc = src;
                bgRemovedImageSrc = null;
                $('opt-remove-bg').checked = false;
                updateBgRemovalStatus(null, false);
                show($('bg-removal-section'));
                show($('image-position-section'));

                setupCanvas();
            })
            .catch(function (error) {
                alert('⚠️ Image Error\n\n' + error.message + '\n\nPlease use a smaller image.');
                console.error('Image validation failed:', error);
                imageLoaded = false;
                // Reset to allow trying again
                img.src = '';
            });

        img.onerror = function () {
            console.error('Failed to load image');
            alert('Failed to load image. Please try a different file.');
            imageLoaded = false;
        };
    }

    // ── Canvas setup (called on load AND on dimension/margin changes) ──
    function setupCanvas(opts) {
        var img = $('source-img');
        if (!img.naturalWidth) return;

        var dim = getCanvasDimensions();
        var prevDim = canvasDim;
        var keptDrawing = false;

        // Draw to input canvas with selected fit mode
        var cInput = $('c-input');
        cInput.width = dim.widthPx;
        cInput.height = dim.heightPx;
        var ctx = cInput.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, dim.widthPx, dim.heightPx);

        var margin = (readOption('opt-margin') || 0) * dim.dpi;
        var drawW = dim.widthPx - margin * 2;
        var drawH = dim.heightPx - margin * 2;

        var fitMode = readOption('opt-image-fit') || 'cover';
        var scale, x, y;

        if (fitMode === 'contain') {
            // Fit entire image within canvas (letterbox/pillarbox if needed)
            scale = Math.min(drawW / img.naturalWidth, drawH / img.naturalHeight);
            x = margin + (drawW - img.naturalWidth * scale) / 2;
            y = margin + (drawH - img.naturalHeight * scale) / 2;
        } else if (fitMode === 'cover') {
            // Fill entire canvas (crop if needed)
            scale = Math.max(drawW / img.naturalWidth, drawH / img.naturalHeight);
            x = margin + (drawW - img.naturalWidth * scale) / 2;
            y = margin + (drawH - img.naturalHeight * scale) / 2;
        } else {
            // Manual mode - use scale and position sliders
            var scalePercent = (readOption('opt-image-scale') || 100) / 100;
            var baseScale = Math.max(drawW / img.naturalWidth, drawH / img.naturalHeight);
            scale = baseScale * scalePercent;

            var xOffset = ((readOption('opt-image-x') || 0) / 100) * drawW;
            var yOffset = ((readOption('opt-image-y') || 0) / 100) * drawH;

            x = margin + (drawW - img.naturalWidth * scale) / 2 + xOffset;
            y = margin + (drawH - img.naturalHeight * scale) / 2 + yOffset;
        }

        // Keep the photo inside the margin so nothing is traced in the plotter's safe area.
        var imgW = img.naturalWidth * scale;
        var imgH = img.naturalHeight * scale;
        ctx.save();
        ctx.beginPath();
        ctx.rect(margin, margin, drawW, drawH);
        ctx.clip();
        ctx.drawImage(img, x, y, imgW, imgH);
        ctx.restore();

        // The drawable area is where the photo and the margin box overlap.
        var cx0 = Math.max(margin, x);
        var cy0 = Math.max(margin, y);
        var cx1 = Math.min(margin + drawW, x + imgW);
        var cy1 = Math.min(margin + drawH, y + imgH);
        contentRect = { x: cx0, y: cy0, w: Math.max(0, cx1 - cx0), h: Math.max(0, cy1 - cy0) };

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
            onHistoryChange: updateHistoryButtons,
            onZoomChange: updateZoomLabel,
            onRestore: function () {
                updateLayers();
                updateStats();
            }
        });

        fitCanvasToView();

        $('btn-generate').disabled = false;

        if (keptDrawing) {
            updateLayers();
            updateStats();
            showNotice(
                'Drawing kept at the new DPI. Press Generate to trace it again in more detail.'
            );
        } else {
            // Show source image overlay by default (toggle button starts active)
            $('c-input').classList.remove('hide-source');
            $('btn-toggle-source').classList.add('active');
        }

        applyBackground();
    }

    // Scale every item of the drawing about the sheet's top-left corner, line widths
    // included, so it looks the same on the page at a new DPI.
    function scaleDrawing(f) {
        if (!f || f === 1) return;
        var layer = paper.project.activeLayer;
        var origin = new paper.Point(0, 0);
        layer.children.forEach(function (item) {
            item.scale(f, origin);
        });
        layer
            .getItems({
                match: function (item) {
                    return (
                        item instanceof paper.PathItem &&
                        !(item.parent instanceof paper.CompoundPath)
                    );
                }
            })
            .forEach(function (item) {
                if (item.strokeWidth) item.strokeWidth *= f;
            });
    }

    // ── Background Removal (lazy-loaded) ──
    async function loadBackgroundRemovalLibrary() {
        if (bgRemovalLibrary) return bgRemovalLibrary;
        if (bgRemovalLoading) {
            // Wait for existing load to complete
            while (bgRemovalLoading) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return bgRemovalLibrary;
        }

        bgRemovalLoading = true;
        updateBgRemovalStatus('Loading AI model (~40MB, one-time download)...', true);

        try {
            // Import from CDN - uses ES modules
            const module =
                await import('https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.4.5/dist/browser.mjs');
            bgRemovalLibrary = module.removeBackground;
            updateBgRemovalStatus('Model loaded! Processing image...', true);
            return bgRemovalLibrary;
        } catch (error) {
            console.error('Failed to load background removal library:', error);
            updateBgRemovalStatus('Failed to load model. Check console for details.', false);
            bgRemovalLoading = false;
            throw error;
        } finally {
            bgRemovalLoading = false;
        }
    }

    async function removeImageBackground(imageElement) {
        try {
            const removeBackground = await loadBackgroundRemovalLibrary();
            updateBgRemovalStatus('Removing background...', true);

            // Process the image
            const blob = await removeBackground(imageElement);
            const url = URL.createObjectURL(blob);

            updateBgRemovalStatus('Background removed!', false);
            return url;
        } catch (error) {
            console.error('Background removal failed:', error);
            updateBgRemovalStatus('Background removal failed. See console.', false);
            throw error;
        }
    }

    function updateBgRemovalStatus(message, isLoading) {
        const statusDiv = $('bg-removal-status');
        const messageSpan = $('bg-removal-message');
        if (!statusDiv || !messageSpan) return;

        if (message) {
            messageSpan.textContent = isLoading ? '⏳ ' + message : '✓ ' + message;
            show(statusDiv);
        } else {
            hide(statusDiv);
        }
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

        switch (bg) {
            case 'paper':
            case 'white':
                // Paper texture removed for plotter compatibility
                cOutput.style.backgroundColor = '#ffffff';
                break;
            case 'transparent':
                cOutput.style.backgroundColor = 'transparent';
                break;
            case 'custom':
                cOutput.style.backgroundColor = readOption('opt-bg-color');
                break;
        }
    }

    // ── Generation ──
    function generate() {
        if (!imageLoaded || processing) return;
        processing = true;
        $('btn-generate').disabled = true;
        setProgress(5, 'Processing...');

        // Regenerating can be undone back to the previous drawing.
        if (liveGroups().length) Editor.saveSnapshot();

        // Don't reset zoom/pan - preserve user's view state during regeneration

        // Collect options from UI
        var dim = getCanvasDimensions();
        var renderMode = readOption('opt-render-mode') || 'lines';

        const options = {
            inputCanvas: $('c-input'),
            margin: readOption('opt-margin'),
            dpi: dim.dpi,
            contentRect: contentRect,
            strokeColor: readOption('opt-stroke-color'),
            strokeWidth: readOption('opt-stroke-width'),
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
        } else if (renderMode === 'blind-contour') {
            // Blind contour now uses same parameters as lines mode
            options.levels = readOption('opt-levels');
            options.threshLow = readOption('opt-thresh-low');
            options.threshHigh = readOption('opt-thresh-high');
            options.minPoints = readOption('opt-min-points');
            options.edgeMethod = readOption('opt-edge-method');
            options.simplifyMethod = readOption('opt-simplify-method');
            options.tolerance = readOption('opt-tolerance');
            options.strokeWidth = readOption('opt-stroke-width');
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
            options.strokeWidth = readOption('opt-stroke-width');
            options.useGPU = readOption('opt-gpu');
            options.hatchEnabled = readOption('opt-hatch-enable');
            options.hatchType = readOption('opt-hatch-type');
            options.hatchSpacing = readOption('opt-hatch-spacing');
            options.hatchAngle = readOption('opt-hatch-angle');
            options.hatchBrightness = readOption('opt-hatch-brightness');
        }

        // Call appropriate renderer - all are async and yield to keep UI responsive
        var renderPromise;
        try {
            if (renderMode === 'stippling') {
                renderPromise = LineRender.renderStippling(options);
            } else if (renderMode === 'blind-contour') {
                renderPromise = LineRender.renderBlindContour(options);
            } else {
                renderPromise = LineRender.render(options);
            }
        } catch (e) {
            renderPromise = Promise.reject(e);
        }

        renderPromise
            .then(function (result) {
                lastRenderResult = result;
                var weightVar = readOption('opt-weight-var');
                if (weightVar > 0 && renderMode !== 'stippling') {
                    applyWeightVariation(
                        result,
                        $('c-input'),
                        readOption('opt-stroke-width'),
                        weightVar
                    );
                }
                updateStats(result);
                updateLayers(result);
                // Hide the photo overlay so the drawing itself is visible.
                $('c-input').classList.add('hide-source');
                $('btn-toggle-source').classList.remove('active');
                if (!result.totalPaths) {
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
                $('btn-generate').disabled = false;
                setProgress(0);
            });
    }

    // Short-lived message in the progress bar area, instead of silent failures.
    var noticeTimer = null;
    function showNotice(text) {
        var bar = $('progress-bar');
        var label = $('progress-text');
        if (!bar || !label) return;
        clearTimeout(noticeTimer);
        show(bar);
        $('progress-fill').style.width = '0%';
        label.textContent = text;
        noticeTimer = setTimeout(function () {
            if (!processing) hide(bar);
        }, 5000);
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
    }

    function updateLayers() {
        const list = $('layer-list');
        list.innerHTML = '';
        liveGroups().forEach(function (group, i) {
            const item = document.createElement('div');
            item.className = 'layer-item';
            const swatch = document.createElement('span');
            swatch.className = 'layer-color';
            swatch.style.background = readOption('opt-stroke-color') || '#313639';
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
        return (
            dim.widthIn.toString().replace('.', '_') +
            'x' +
            dim.heightIn.toString().replace('.', '_') +
            'in'
        );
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
     * Build a plotter-ready SVG: physical size in inches, a viewBox in canvas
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
                dim.widthIn +
                'in" height="' +
                dim.heightIn +
                'in" ' +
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
        var bg = readOption('opt-background');
        if (bg === 'transparent') return null;
        if (bg === 'custom') return readOption('opt-bg-color');
        return '#ffffff';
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
            /width="[^"]+in" height="[^"]+in"/,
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
                'Multi-colour export needs at least 2 layers. Increase Contour Levels or turn on hatching.'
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
        var heightMm = (dim.heightPx / dpi) * 25.4;
        // Canvas y runs down; machine Y runs up. Flip so the plot isn't mirrored.
        function mmX(px) {
            return ((px / dpi) * 25.4).toFixed(3);
        }
        function mmY(py) {
            return (heightMm - (py / dpi) * 25.4).toFixed(3);
        }
        var flattenTol = Math.max(0.25, dpi / 400);

        var g = [];
        g.push('; Line Drawing Studio G-code');
        g.push('; Page: ' + dim.widthIn + 'in x ' + dim.heightIn + 'in, origin bottom-left');
        g.push('; Pen up = M3 S0, pen down = M3 S1000 (servo pen lift). Adjust for your machine.');
        g.push('G21 ; millimetres');
        g.push('G90 ; absolute positioning');
        g.push('M3 S0 ; pen up');
        g.push('G0 X0 Y0');
        var paths = 0;

        liveGroups().forEach(function (group) {
            if (!group.visible) return;
            g.push('; ' + (group.name || 'Layer'));
            group.children.forEach(function (path) {
                if (!path.segments || path.segments.length < 2) return;
                // Flatten curves so smoothing survives in G-code, which only has straight moves.
                var flat = path.clone({ insert: false });
                flat.flatten(flattenTol);
                var segs = flat.segments;
                if (!segs.length) return;
                paths++;
                var s = segs[0].point;
                g.push('G0 X' + mmX(s.x) + ' Y' + mmY(s.y));
                g.push('M3 S1000 ; pen down');
                var line = [];
                for (var i = 1; i < segs.length; i++) {
                    var p = segs[i].point;
                    line.push('G1 X' + mmX(p.x) + ' Y' + mmY(p.y) + (i === 1 ? ' F3000' : ''));
                }
                if (flat.closed) line.push('G1 X' + mmX(s.x) + ' Y' + mmY(s.y));
                g.push.apply(g, line);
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
    }

    // ── Background removal toggle ──
    function setupBackgroundRemoval() {
        const checkbox = $('opt-remove-bg');
        const sourceImg = $('source-img');

        checkbox.addEventListener('change', async function () {
            if (!originalImageSrc) return;

            if (checkbox.checked) {
                // Enable background removal
                try {
                    // Check if we already processed this image
                    if (!bgRemovedImageSrc) {
                        bgRemovedImageSrc = await removeImageBackground(sourceImg);
                    }
                    // Apply background-removed version
                    sourceImg.src = bgRemovedImageSrc;
                    $('preview-img').src = bgRemovedImageSrc;
                    setupCanvas(); // Redraw canvas with new image
                } catch (error) {
                    // Revert checkbox on error
                    checkbox.checked = false;
                }
            } else {
                // Restore original image
                sourceImg.src = originalImageSrc;
                $('preview-img').src = originalImageSrc;
                updateBgRemovalStatus(null, false);
                setupCanvas(); // Redraw canvas with original
            }
        });
    }

    // ── Image positioning controls ──
    function setupImagePositioning() {
        const fitMode = $('opt-image-fit');
        const manualControls = $('manual-position-controls');

        // Show/hide manual controls based on fit mode
        function updateFitModeUI() {
            if (fitMode.value === 'manual') {
                show(manualControls);
            } else {
                hide(manualControls);
            }
        }

        fitMode.addEventListener('change', function () {
            updateFitModeUI();
            if (imageLoaded) setupCanvas();
        });

        // Wire up manual control sliders to redraw
        $('opt-image-scale').addEventListener('input', function () {
            if (imageLoaded && fitMode.value === 'manual') setupCanvas();
        });
        $('opt-image-x').addEventListener('input', function () {
            if (imageLoaded && fitMode.value === 'manual') setupCanvas();
        });
        $('opt-image-y').addEventListener('input', function () {
            if (imageLoaded && fitMode.value === 'manual') setupCanvas();
        });

        // Reset button
        $('btn-reset-position').addEventListener('click', function () {
            $('opt-image-scale').value = 100;
            $('opt-image-x').value = 0;
            $('opt-image-y').value = 0;
            // Update slider displays
            document.querySelector('.slider-value[data-for="opt-image-scale"]').textContent =
                '100%';
            document.querySelector('.slider-value[data-for="opt-image-x"]').textContent = '0%';
            document.querySelector('.slider-value[data-for="opt-image-y"]').textContent = '0%';
            if (imageLoaded) setupCanvas();
        });

        updateFitModeUI();
    }

    // ── Background option ──
    function setupBackgroundOption() {
        $('opt-background').addEventListener('change', function () {
            const bgRow = $('bg-color-row');
            if (this.value === 'custom') show(bgRow);
            else hide(bgRow);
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
            strokeWidth = 0.5;
        } else if (resolution > 1200) {
            strokeWidth = 0.7;
        } else {
            strokeWidth = 1.0;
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
        var name = prompt('Enter preset name:');
        if (!name || name.trim() === '') return;

        name = name.trim();

        // Don't allow overwriting built-in presets
        if (PRESETS[name.toLowerCase()]) {
            alert('Cannot overwrite built-in preset "' + name + '"');
            return;
        }

        var customPresets = loadCustomPresets();
        customPresets[name] = getCurrentSettings();
        saveCustomPresets(customPresets);

        updatePresetButtons();
        alert('Preset "' + name + '" saved!');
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
        saveBtn.textContent = '+ Save Current';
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
        if (!readOption('opt-auto-generate') || !imageLoaded || processing) return;
        clearTimeout(autoGenTimer);

        // Adaptive debounce: starts responsive (300ms), increases if user keeps adjusting
        autoGenTimer = setTimeout(function () {
            generate();
            autoGenDelay = 300; // Reset after generation completes
        }, autoGenDelay);

        // Increase delay for next adjustment (max 600ms) to reduce churn during rapid changes
        autoGenDelay = Math.min(600, autoGenDelay + 150);
    }

    function setupAutoGenerate() {
        document
            .querySelectorAll('#sidebar-left input, #sidebar-left select')
            .forEach(function (el) {
                if (el.id === 'opt-auto-generate' || el.id === 'file-input') return;
                var evt = el.type === 'range' ? 'input' : 'change';
                el.addEventListener(evt, function () {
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
    function setupRenderModeToggle() {
        var modeSelect = $('opt-render-mode');
        var stipplingOpts = $('stippling-options');

        function updateModeUI() {
            var mode = modeSelect.value;

            // Hide all mode-specific options first
            hide(stipplingOpts);

            var lineOnlyPanels = document.querySelectorAll(
                '#edge-detection-label, #panel-simplification, #panel-smoothing, #panel-hatching'
            );

            if (mode === 'stippling') {
                show(stipplingOpts);
                // Hide line-specific options
                lineOnlyPanels.forEach(function (el) {
                    if (el) hide(el);
                });
            } else if (mode === 'blind-contour') {
                // Blind contour now uses same processing controls as lines mode
                // Show edge detection and simplification, hide smoothing and hatching
                var el = document.querySelector('#edge-detection-label');
                if (el) show(el);
                el = document.querySelector('#panel-simplification');
                if (el) show(el);
                el = document.querySelector('#panel-smoothing');
                if (el) hide(el);
                el = document.querySelector('#panel-hatching');
                if (el) hide(el);
            } else {
                // Lines mode - show all line-specific options
                lineOnlyPanels.forEach(function (el) {
                    if (el) show(el);
                });
            }
        }

        modeSelect.addEventListener('change', function () {
            updateModeUI();
            scheduleAutoGenerate();
        });

        updateModeUI(); // Initialize on load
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

    // ── Theme Switcher ──
    function setupThemeSwitcher() {
        const themeButtons = document.querySelectorAll('.theme-btn');
        const currentTheme = localStorage.getItem('edex-theme') || 'tron';

        // Apply saved theme on load
        if (currentTheme !== 'tron') {
            document.body.className = 'theme-' + currentTheme;
        }

        // Update active button
        themeButtons.forEach(function (btn) {
            if (btn.dataset.theme === currentTheme) {
                btn.classList.add('active');
            }

            btn.addEventListener('click', function () {
                const theme = this.dataset.theme;

                // Remove all theme classes
                document.body.className = '';
                if (theme !== 'tron') {
                    document.body.classList.add('theme-' + theme);
                }

                // Update active state
                themeButtons.forEach(function (b) {
                    b.classList.remove('active');
                });
                this.classList.add('active');

                // Save preference
                localStorage.setItem('edex-theme', theme);

                // Removed glitch effect on theme change
            });
        });
    }

    // ── Dimension controls ──
    function setupDimensionControls() {
        var widthIn = $('opt-width-in');
        var heightIn = $('opt-height-in');
        var preset = $('opt-paper-preset');
        var dpi = $('opt-dpi');
        var btnPortrait = $('btn-portrait');
        var btnLandscape = $('btn-landscape');

        function reloadIfNeeded() {
            updatePixelReadout();
            if (imageLoaded) {
                setupCanvas();
            }
        }

        // Paper preset fills in width/height
        preset.addEventListener('change', function () {
            if (preset.value === 'custom') return;
            var parts = preset.value.split('x');
            var pw = parseFloat(parts[0]);
            var ph = parseFloat(parts[1]);
            // Respect current orientation
            if (btnLandscape.classList.contains('active') && ph > pw) {
                widthIn.value = ph;
                heightIn.value = pw;
            } else {
                widthIn.value = pw;
                heightIn.value = ph;
            }
            reloadIfNeeded();
        });

        // Manual width/height edits switch to Custom
        widthIn.addEventListener('change', function () {
            preset.value = 'custom';
            reloadIfNeeded();
        });
        heightIn.addEventListener('change', function () {
            preset.value = 'custom';
            reloadIfNeeded();
        });

        dpi.addEventListener('change', function () {
            updatePixelReadout();
            if (imageLoaded) setupCanvas({ keepDrawing: true });
        });

        // Margin change reloads image to re-draw with updated inset
        $('opt-margin').addEventListener('change', reloadIfNeeded);

        // Orientation buttons swap width/height
        btnPortrait.addEventListener('click', function () {
            btnPortrait.classList.add('active');
            btnLandscape.classList.remove('active');
            var w = parseFloat(widthIn.value);
            var h = parseFloat(heightIn.value);
            if (w > h) {
                widthIn.value = h;
                heightIn.value = w;
                reloadIfNeeded();
            }
        });
        btnLandscape.addEventListener('click', function () {
            btnLandscape.classList.add('active');
            btnPortrait.classList.remove('active');
            var w = parseFloat(widthIn.value);
            var h = parseFloat(heightIn.value);
            if (h > w) {
                widthIn.value = h;
                heightIn.value = w;
                reloadIfNeeded();
            }
        });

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
        setupRenderModeToggle();
        setupHatchingOption();
        setupPresets();
        setupToolbar();
        setupKeyboard();
        setupThemeSwitcher();
        setupDimensionControls();
        setupMobileSidebar();
        setupAutoGenerate();

        // Disable generate until image loaded
        $('btn-generate').disabled = true;

        // Hide loading
        $('loading-overlay').classList.add('hidden');
        setTimeout(function () {
            hide($('loading-overlay'));
        }, 500);
    }

    // Wait for OpenCV to load
    if (typeof cv !== 'undefined' && cv.onRuntimeInitialized !== undefined) {
        cv['onRuntimeInitialized'] = function () {
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', init);
            } else {
                init();
            }
        };
    } else {
        // OpenCV might already be loaded or loading will set it
        window.addEventListener('load', function checkCV() {
            if (typeof cv !== 'undefined' && cv.Mat) {
                init();
            } else {
                // Retry
                setTimeout(checkCV, 200);
            }
        });
    }
})();
