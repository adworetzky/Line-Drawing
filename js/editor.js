/**
 * Editor — Interactive editing tools for the Paper.js canvas.
 * Provides select/move, pan, erase tools, and undo/redo history.
 */
const Editor = (function () {
    'use strict';

    let currentTool = 'select';
    let selectedItem = null;
    let undoStack = [];
    let redoStack = [];
    const MAX_HISTORY = 50;
    let _initialized = false;

    // Paper.js tools
    let selectTool, panTool, eraseTool;

    // Zoom state
    let zoomLevel = 1;
    const MIN_ZOOM = 0.1;
    const MAX_ZOOM = 10;

    // Callbacks
    let onSelectionChange = null;
    let onHistoryChange = null;
    let onZoomChange = null;
    let onRestore = null;

    // Snapshots use Paper's JSON format, which round-trips groups, names, stroke
    // widths and visibility exactly. (SVG round-trips wrapped everything in an
    // extra group and broke layers and exports after an undo.)
    function snapshot() {
        return paper.project.activeLayer.exportJSON();
    }

    function saveState() {
        const svgData = snapshot();
        undoStack.push(svgData);
        if (undoStack.length > MAX_HISTORY) undoStack.shift();
        redoStack = [];
        if (onHistoryChange) onHistoryChange();
    }

    function restoreState(json) {
        clearSelection();
        const layer = paper.project.activeLayer;
        layer.removeChildren();
        layer.importJSON(json);
        paper.view.draw();
        if (onRestore) onRestore();
    }

    function clearSelection() {
        if (selectedItem) {
            selectedItem.selected = false;
            selectedItem = null;
        }
        if (onSelectionChange) onSelectionChange(null);
    }

    function initTools() {
        // Select tool
        selectTool = new paper.Tool();
        selectTool.name = 'select';

        let dragOffset = null;

        // Mouse handlers
        let moveSaved = false;
        selectTool.onMouseDown = function (event) {
            moveSaved = false;
            const hitResult = paper.project.hitTest(event.point, {
                stroke: true,
                tolerance: 12 / zoomLevel, // constant on-screen size at any zoom
                fill: false
            });
            clearSelection();
            if (hitResult && hitResult.item) {
                let item = hitResult.item;
                // Walk up to a Path (skip compound paths, etc.)
                while (
                    item.parent &&
                    !(item instanceof paper.Path) &&
                    item.parent !== paper.project.activeLayer
                ) {
                    item = item.parent;
                }
                selectedItem = item;
                selectedItem.selected = true;
                dragOffset = event.point.subtract(selectedItem.position);
                if (onSelectionChange) onSelectionChange(selectedItem);
            }
        };

        selectTool.onMouseDrag = function (event) {
            if (selectedItem && dragOffset) {
                if (!moveSaved) {
                    // Moves are undoable too.
                    saveState();
                    moveSaved = true;
                }
                selectedItem.position = event.point.subtract(dragOffset);
            }
        };

        selectTool.onMouseUp = function () {
            dragOffset = null;
        };

        // Pan tool
        panTool = new paper.Tool();
        panTool.name = 'pan';

        let panStart = null;
        let viewStart = null;

        panTool.onMouseDown = function (event) {
            panStart = event.point;
            viewStart = paper.view.center;
        };

        panTool.onMouseDrag = function (event) {
            if (panStart && viewStart) {
                const delta = panStart.subtract(event.point);
                paper.view.center = viewStart.add(delta);
            }
        };

        // Erase tool
        eraseTool = new paper.Tool();
        eraseTool.name = 'erase';

        // One undo step per erase stroke, saved only once something is actually erased.
        let eraseSaved = false;
        function eraseAt(point) {
            const hitResult = paper.project.hitTest(point, {
                stroke: true,
                tolerance: 12 / zoomLevel, // constant on-screen size at any zoom
                fill: false
            });
            if (hitResult && hitResult.item instanceof paper.Path) {
                if (!eraseSaved) {
                    saveState();
                    eraseSaved = true;
                }
                hitResult.item.remove();
                paper.view.draw();
                if (onRestore) onRestore();
            }
        }

        eraseTool.onMouseDown = function (event) {
            eraseSaved = false;
            eraseAt(event.point);
        };

        eraseTool.onMouseDrag = function (event) {
            eraseAt(event.point);
        };

        eraseTool.onMouseUp = function () {
            eraseSaved = false;
        };

        // Add native touch event support for better mobile UX
        // Paper.js doesn't handle touch well by default
        const canvas = document.getElementById('c-output');
        if (canvas) {
            // Prevent default touch behaviors
            canvas.style.touchAction = 'none';

            // Touch event handlers
            let touchStartPoint = null;
            let isTouching = false;
            let isPinching = false;
            let initialPinchDistance = null;
            let initialPinchZoom = null;
            let pinchCenter = null;

            // Calculate distance between two touches
            function getTouchDistance(touch1, touch2) {
                const dx = touch2.clientX - touch1.clientX;
                const dy = touch2.clientY - touch1.clientY;
                return Math.sqrt(dx * dx + dy * dy);
            }

            // Calculate midpoint between two touches
            function getTouchMidpoint(touch1, touch2, rect) {
                const x = (touch1.clientX + touch2.clientX) / 2 - rect.left;
                const y = (touch1.clientY + touch2.clientY) / 2 - rect.top;
                return new paper.Point(x, y);
            }

            canvas.addEventListener(
                'touchstart',
                function (e) {
                    e.preventDefault();

                    if (e.touches.length === 2) {
                        // Two-finger pinch gesture
                        isPinching = true;
                        isTouching = false;
                        initialPinchDistance = getTouchDistance(e.touches[0], e.touches[1]);
                        initialPinchZoom = zoomLevel;
                        const rect = canvas.getBoundingClientRect();
                        pinchCenter = paper.view.viewToProject(
                            getTouchMidpoint(e.touches[0], e.touches[1], rect)
                        );
                    } else if (e.touches.length === 1) {
                        // Single-finger tool gesture
                        isTouching = true;
                        isPinching = false;
                        const touch = e.touches[0];
                        const rect = canvas.getBoundingClientRect();
                        const point = new paper.Point(
                            touch.clientX - rect.left,
                            touch.clientY - rect.top
                        );
                        touchStartPoint = paper.view.viewToProject(point);

                        // Trigger appropriate tool handler
                        const activeTool = paper.tools.find((t) => t === paper.tool);
                        if (activeTool && activeTool.onMouseDown) {
                            activeTool.onMouseDown({ point: touchStartPoint });
                        }
                    }
                },
                { passive: false }
            );

            canvas.addEventListener(
                'touchmove',
                function (e) {
                    e.preventDefault();

                    if (isPinching && e.touches.length === 2) {
                        // Pinch-to-zoom
                        const currentDistance = getTouchDistance(e.touches[0], e.touches[1]);
                        const scale = currentDistance / initialPinchDistance;
                        const newZoom = initialPinchZoom * scale;

                        // Apply zoom clamped to min/max
                        const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, newZoom));

                        // Zoom centered on pinch center point
                        const oldZoom = zoomLevel;
                        zoomLevel = clampedZoom;

                        const beta = oldZoom / zoomLevel;
                        const offset = pinchCenter.subtract(paper.view.center);
                        const newCenter = pinchCenter.subtract(offset.multiply(beta));

                        paper.view.zoom = zoomLevel;
                        paper.view.center = newCenter;

                        if (onZoomChange) onZoomChange(zoomLevel);
                    } else if (isTouching && e.touches.length === 1) {
                        // Single-finger drag
                        const touch = e.touches[0];
                        const rect = canvas.getBoundingClientRect();
                        const point = new paper.Point(
                            touch.clientX - rect.left,
                            touch.clientY - rect.top
                        );
                        const touchPoint = paper.view.viewToProject(point);

                        // Trigger appropriate tool handler
                        const activeTool = paper.tools.find((t) => t === paper.tool);
                        if (activeTool && activeTool.onMouseDrag) {
                            activeTool.onMouseDrag({ point: touchPoint });
                        }
                        paper.view.draw();
                    }
                },
                { passive: false }
            );

            canvas.addEventListener(
                'touchend',
                function (e) {
                    e.preventDefault();

                    if (e.touches.length === 0) {
                        // All fingers lifted
                        if (isTouching) {
                            // End single-finger gesture
                            const activeTool = paper.tools.find((t) => t === paper.tool);
                            if (activeTool && activeTool.onMouseUp) {
                                activeTool.onMouseUp();
                            }
                        }
                        isTouching = false;
                        isPinching = false;
                        touchStartPoint = null;
                        initialPinchDistance = null;
                        initialPinchZoom = null;
                        pinchCenter = null;
                    } else if (e.touches.length === 1 && isPinching) {
                        // One finger lifted during pinch — transition to single-touch mode
                        isPinching = false;
                        initialPinchDistance = null;
                        initialPinchZoom = null;
                        pinchCenter = null;

                        // Activate single-touch so the remaining finger can use tools
                        isTouching = true;
                        const remainingTouch = e.touches[0];
                        const rect = canvas.getBoundingClientRect();
                        const point = new paper.Point(
                            remainingTouch.clientX - rect.left,
                            remainingTouch.clientY - rect.top
                        );
                        touchStartPoint = paper.view.viewToProject(point);

                        // Trigger tool's mouseDown for the remaining finger
                        const activeTool = paper.tools.find((t) => t === paper.tool);
                        if (activeTool && activeTool.onMouseDown) {
                            activeTool.onMouseDown({ point: touchStartPoint });
                        }
                    }
                },
                { passive: false }
            );

            canvas.addEventListener(
                'touchcancel',
                function (e) {
                    e.preventDefault();
                    isTouching = false;
                    isPinching = false;
                    touchStartPoint = null;
                    initialPinchDistance = null;
                    initialPinchZoom = null;
                    pinchCenter = null;
                },
                { passive: false }
            );
        }
    }

    return {
        init: function (callbacks) {
            // Only initialize once - prevent duplicate event listeners
            if (_initialized) {
                // Just update callbacks if already initialized
                if (callbacks) {
                    onSelectionChange = callbacks.onSelectionChange || onSelectionChange;
                    onHistoryChange = callbacks.onHistoryChange || onHistoryChange;
                    onZoomChange = callbacks.onZoomChange || onZoomChange;
                    onRestore = callbacks.onRestore || onRestore;
                }
                return;
            }

            if (callbacks) {
                onSelectionChange = callbacks.onSelectionChange || null;
                onHistoryChange = callbacks.onHistoryChange || null;
                onZoomChange = callbacks.onZoomChange || null;
                onRestore = callbacks.onRestore || null;
            }
            initTools();
            this.enableMouseWheelZoom();
            _initialized = true;
            this.setTool('select');
        },

        get initialized() {
            return _initialized;
        },

        setTool: function (toolName) {
            currentTool = toolName;
            clearSelection();
            switch (toolName) {
                case 'select':
                    selectTool.activate();
                    break;
                case 'pan':
                    panTool.activate();
                    break;
                case 'erase':
                    eraseTool.activate();
                    break;
            }
            // Update cursor
            const canvas = document.getElementById('c-output');
            if (canvas) {
                switch (toolName) {
                    case 'select':
                        canvas.style.cursor = 'crosshair';
                        break;
                    case 'pan':
                        canvas.style.cursor = 'grab';
                        break;
                    case 'erase':
                        canvas.style.cursor = 'pointer';
                        break;
                }
            }
        },

        get currentTool() {
            return currentTool;
        },

        saveSnapshot: function () {
            saveState();
        },

        undo: function () {
            if (undoStack.length === 0) return;
            redoStack.push(snapshot());
            const prevState = undoStack.pop();
            restoreState(prevState);
            if (onHistoryChange) onHistoryChange();
        },

        redo: function () {
            if (redoStack.length === 0) return;
            undoStack.push(snapshot());
            const nextState = redoStack.pop();
            restoreState(nextState);
            if (onHistoryChange) onHistoryChange();
        },

        get canUndo() {
            return undoStack.length > 0;
        },
        get canRedo() {
            return redoStack.length > 0;
        },

        clearHistory: function () {
            undoStack = [];
            redoStack = [];
            if (onHistoryChange) onHistoryChange();
        },

        // Zoom - keeps the artboard centered
        zoom: function (factor) {
            const oldZoom = zoomLevel;
            zoomLevel = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomLevel * factor));

            // Calculate the canvas center (artboard center)
            const canvas = paper.view.element;
            const canvasCenter = new paper.Point(canvas.width / 2, canvas.height / 2);

            // Zoom while keeping canvas center in view
            const beta = oldZoom / zoomLevel;
            const offset = canvasCenter.subtract(paper.view.center);
            const newCenter = canvasCenter.subtract(offset.multiply(beta));

            paper.view.zoom = zoomLevel;
            paper.view.center = newCenter;

            if (onZoomChange) onZoomChange(zoomLevel);
        },

        zoomTo: function (level) {
            zoomLevel = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, level));
            paper.view.zoom = zoomLevel;
            if (onZoomChange) onZoomChange(zoomLevel);
        },

        fitToView: function () {
            const bounds = paper.project.activeLayer.bounds;
            const view = paper.view;

            // If there's no content, fit to canvas size
            if (!bounds || bounds.width === 0) {
                // Get canvas dimensions from the canvas element
                const canvas = view.element;
                const canvasArea = document.getElementById('canvas-area');
                if (canvasArea) {
                    const areaW = canvasArea.clientWidth - 40;
                    const areaH = canvasArea.clientHeight - 40;
                    const zw = areaW / canvas.width;
                    const zh = areaH / canvas.height;
                    zoomLevel = Math.min(zw, zh, 1);
                    view.zoom = zoomLevel;
                    view.center = new paper.Point(canvas.width / 2, canvas.height / 2);
                }
            } else {
                // Fit to content bounds
                const zw = view.viewSize.width / bounds.width;
                const zh = view.viewSize.height / bounds.height;
                zoomLevel = Math.min(zw, zh) * 0.9;
                view.zoom = zoomLevel;
                view.center = bounds.center;
            }
            if (onZoomChange) onZoomChange(zoomLevel);
        },

        get zoomLevel() {
            return zoomLevel;
        },

        getSelection: function () {
            return selectedItem;
        },

        deleteSelection: function () {
            if (selectedItem) {
                saveState();
                selectedItem.remove();
                clearSelection();
                paper.view.draw();
                if (onRestore) onRestore();
            }
        },

        getStats: function () {
            let paths = 0;
            let points = 0;
            paper.project.activeLayer.children.forEach((item) => {
                if (item instanceof paper.Group) {
                    item.children.forEach((child) => {
                        if (child instanceof paper.Path) {
                            paths++;
                            points += child.segments.length;
                        }
                    });
                } else if (item instanceof paper.Path) {
                    paths++;
                    points += item.segments.length;
                }
            });
            return { paths, points };
        },

        // Enable mouse wheel zoom
        enableMouseWheelZoom: function () {
            const canvas = document.getElementById('c-output');
            if (!canvas) return;

            canvas.addEventListener(
                'wheel',
                function (e) {
                    e.preventDefault();
                    const delta = e.deltaY;
                    const zoomFactor = delta > 0 ? 0.9 : 1.1;

                    // Get mouse position in view coordinates
                    const rect = canvas.getBoundingClientRect();
                    const mousePoint = new paper.Point(e.clientX - rect.left, e.clientY - rect.top);
                    const viewPoint = paper.view.viewToProject(mousePoint);

                    // Zoom centered on mouse position
                    const oldZoom = zoomLevel;
                    zoomLevel = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomLevel * zoomFactor));

                    const beta = oldZoom / zoomLevel;
                    const offset = viewPoint.subtract(paper.view.center);
                    const newCenter = viewPoint.subtract(offset.multiply(beta));

                    paper.view.zoom = zoomLevel;
                    paper.view.center = newCenter;

                    if (onZoomChange) onZoomChange(zoomLevel);
                },
                { passive: false }
            );
        }
    };
})();
