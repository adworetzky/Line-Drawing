# CLAUDE.md — Project Context for Claude Code

## Project Overview

Line Drawing Studio is a browser-based tool for pen plotter drawings. Photo mode turns
photographs into line drawings; Pattern mode (formerly the separate Plotter studio repo)
generates flow fields, ridgelines, moiré rings, harmonographs, Truchet tiles and lettering.
All processing runs client-side with no server or build step. Output sizes are in millimeters
(pixels = mm x DPI / 25.4).

## Tech Stack

- **Vanilla JavaScript** (ES6, no framework, no build tools)
- **HTML5 / CSS3** — single-page app in `index.html` + `styles.css`
- **Paper.js 0.12.15** — vector graphics rendering & SVG export (loaded via CDN)
- **OpenCV.js** — image processing via WebAssembly (`js/opencv.js`, loaded lazily by
  `ensureOpenCV()` the first time a photo is traced)
- **Simplify.js** — polyline simplification (third-party, `js/simplify.js`)
- **WebGL** — GPU-accelerated image processing with GLSL shaders (`js/gpu.js`)

## File Structure

```
index.html          — Full application layout and UI
styles.css          — Light/dark responsive CSS (tokens in :root, dark overrides on body.dark)
js/
  script.js         — Main app controller: UI wiring, presets, image loading, export
  patterns.js       — Pattern generators (pure functions returning mm polylines), pen splits
  sketch.js         — Sketch style: vectorizes a line-art map into judged, hand-drawn strokes
                      (or, in the Flow style, strokes along the photo's flow); registered as the
                      photo generator `sketch` in Patterns (load after patterns.js)
  mosaic.js         — Mosaic style: Voronoi or triangle pieces, each hatched, stippled or ringed;
                      registered as the photo generator `mosaic` in Patterns (load after patterns.js)
  growth.js         — Growth pattern: differential growth (one non-crossing loop per start), run in a
                      Web Worker (the same file); registered as the pattern `growth`; masks via _mask
  depth.js          — Depth contours: level lines over a depth map; registered as the photo
                      generator `depth` in Patterns (load after ripple.js)
  oneline.js        — One-line stipple (the One line switch under Stippling): relaxed dots joined by a
                      short tour with no crossings, one line per pen, in a Web Worker (the same file)
  photo.js          — Photo look (levels, contrast, saturation, sharpness, invert) applied to
                      the photo before any style; script.js photoSource() also mirrors and turns
                      it and hands styles a canvas that stands in for the <img> (load before script.js)
  svgimport.js      — Your SVG: sanitizes and reads an SVG with paper.js, places it in mm,
                      hatches fills (scanline, nonzero/even-odd) and masks the drawing under it
  lineart.js        — Runs the line-art models in models/ with onnxruntime-web and caches
                      the ink maps Sketch draws from; depthMap() runs Depth Anything V2 Small,
                      fetched from Hugging Face (load before script.js)
models/             — Informative Drawings ONNX models (fp16 weights, dynamic size, ~9.3 MB each),
                      plus face_rfb320.onnx (UltraFace face detector, 1.3 MB); face close-ups are drawn by
                      anime_style.onnx (the third Informative Drawings style) for both Sketch styles
  LineRender.js     — Processing pipeline: contour extraction, simplification, hatching, rendering
  editor.js         — Interactive editing: select/pan/erase tools, undo/redo history
  gpu.js            — WebGL shader programs (grayscale, threshold, Sobel, blur) with CPU fallback
  simplify.js       — Third-party RDP simplification algorithm (do not modify)
  opencv.js         — OpenCV WASM loader (do not modify)
assets/             — Original sample images and paper texture
samples/            — Web-size sample photos, loaded by ?sample=name or the sample buttons
output/             — Example output images
```

## Architecture

All JS modules use the IIFE (Immediately Invoked Function Expression) pattern:
- `script.js` is the main controller wrapped in `(function() { ... })()` (anonymous)
- `LineRender` is exposed as `const LineRender = (function() { ... })()`
- `Editor` is exposed as `const Editor = (function() { ... })()`
- `GPUProcessor` is exposed as `const GPUProcessor = (function() { ... })()`
- `Patterns` is exposed as `const Patterns = (function() { ... })()`
- `Sketch` is exposed as `const Sketch = (function() { ... })()` and adds itself to `Patterns.GENERATORS`

Global dependencies available at runtime: `paper` (Paper.js), `cv` (OpenCV), `simplify` (Simplify.js).

Script load order matters — see `<script>` tags in `index.html`.

## Running Locally

Must be served over HTTP (not `file://`) due to OpenCV WASM CORS restrictions:

```bash
npx serve .            # or: python3 -m http.server 8000
# then open http://localhost:8000
```

## Development Commands

```bash
npm install            # Install dev dependencies (ESLint, Prettier)
npm run lint           # Run ESLint on js/ files (excludes opencv.js and simplify.js)
npm run lint:fix       # Auto-fix ESLint issues
npm run format         # Run Prettier on all source files
npm run format:check   # Check formatting without writing
npm run serve          # Start local dev server on port 8000
```

## Linting & Formatting

- **ESLint** validates JavaScript in `js/script.js`, `js/LineRender.js`, `js/editor.js`, `js/gpu.js`
- **Prettier** formats JS, CSS, and HTML
- `js/opencv.js` and `js/simplify.js` are third-party and excluded from linting/formatting
- Run `npm run lint` to verify changes before committing

## Key Conventions

- No build step — all files are served directly to the browser
- No module bundler — dependencies loaded via `<script>` tags
- CSS uses custom properties (variables) defined in `:root` in `styles.css`; dark mode
  overrides them on `body.dark` (saved as `ld-appearance` in localStorage)
- UI copy is sentence case, in US English
- UI elements are referenced by ID using `document.getElementById()`
- Responsive breakpoints: 1100px (hide right sidebar), 768px (mobile drawer), 480px (full-width)
- The `assets/` and `output/` directories contain large binary files — avoid modifying

## Testing

No automated test suite. To manually verify changes:
1. Serve the app with `npm run serve`
2. Open the page with `?sample=portrait`, `?sample=laughing` or `?sample=building` to load a
   photo from `samples/` (no file upload needed; same path as an upload)
3. Try different presets (Sketch, Technical, Hatched, Minimal, Bold)
4. Adjust processing parameters and click Generate
5. Test editor tools (Select, Pan, Erase) and undo/redo
6. Export as PNG and SVG

## Browser Requirements

Chrome 90+, Firefox 90+, Edge 90+, Safari 15+. WebGL required for GPU acceleration
(falls back to CPU automatically).
