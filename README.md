# Line Drawing Studio

A browser-based tool for pen plotter drawings. **Photo mode** turns a photograph into a plottable line drawing: contours, hand-drawn sketches, ripple rings, color layers, one-line drawings and stippling. **Pattern mode** generates drawings from scratch: flow fields, ridgelines, moiré rings, harmonographs, Truchet tiles, coral-like growth and single-stroke lettering. Sizes are in millimeters (or inches), drawings can be split across up to four pens, and everything runs in the browser with no server.

Plotter studio, which used to be a separate tool, now lives here as Pattern mode.

[Try it out](https://adworetzky.github.io/Line-Drawing/)

## Example output

Made on the live site from the sample photos in `assets/`, on A4, mostly with default settings.

| | | |
|:-:|:-:|:-:|
| ![Sketch, Clean contour](examples/sketch-clean-contour.png) | ![Sketch of the Bradbury Building](examples/sketch-building.png) | ![Ripple](examples/ripple.png) |
| **Sketch**, Clean contour, Remove background on | **Sketch**, Clean contour, Bradbury Building | **Ripple**, one center on the mouth |
| ![Color layers](examples/color-layers-photo-pens.png) | ![Pattern behind](examples/pattern-behind.png) | ![Ridgelines](examples/pattern-ridgelines.png) |
| **Color layers**, four pens picked from the photo | **Pattern behind**, Flow field (Dense current) on its own pen | **Pattern mode**, Ridgelines |

## Getting started

Any modern browser works (Chrome, Firefox, Edge, Safari). WebGL is used when it is there.

To run it locally, serve the folder over HTTP:

```bash
git clone https://github.com/adworetzky/Line-Drawing.git
cd Line-Drawing
python3 -m http.server 8000   # or: npx serve .
```

Then open `http://localhost:8000`. Opening `index.html` straight from disk (`file://`) won't work, because the browser blocks the OpenCV WebAssembly module there.

### Basic workflow

1. **Choose Photo or Pattern** at the top of the settings. In Pattern mode, pick a pattern, a preset and a seed, then skip to Generate.
2. **Load a photo** by dropping it on the source panel or clicking to browse. It shows faintly on the canvas so you can line up the composition. **Remove background (AI)** cuts the subject out of its background.
3. **Frame and adjust it** in the Frame and adjust panel: fill the paper or fit the whole photo, zoom, rotate (Rotate 90° for sideways photos), mirror, and move it with the sliders or by dragging it on the paper with **Move photo** on. Under **Look**, set brightness, contrast, midtones, black and white points (or **Auto levels**), saturation, sharpness (below zero softens) and invert. Every render mode draws from the framed, adjusted photo.
4. **Pick a preset** or a render mode, then tune the settings.
5. **Generate**, or turn on **Auto** to redraw whenever a setting changes.
6. **Edit** individual strokes with the toolbar.
7. **Export** as SVG, PNG, G-code or a multi-color SVG.

### Sample photos

No photo handy? **Or try a sample** under Source image (or **Try a sample** on the empty page) loads one of three photos from `samples/`. A link does the same, which is handy for testing:

- [?sample=portrait](https://adworetzky.github.io/Line-Drawing/?sample=portrait)
- [?sample=laughing](https://adworetzky.github.io/Line-Drawing/?sample=laughing)
- [?sample=building](https://adworetzky.github.io/Line-Drawing/?sample=building)

Credits: laughing portrait by [Michael Dam](https://unsplash.com/photos/mEZ3PoFGs_k) on Unsplash (Unsplash License); Bradbury Building, Los Angeles, by Carol M. Highsmith, Library of Congress (public domain); portrait from the repo's original test image (`assets/testimage.jpg`, source not recorded). The samples are 1600 px copies of the photos in `assets/`.

## Photo mode

### Render modes

| Mode | What it draws |
|------|---------------|
| **Contour lines** | Lines along brightness levels or edges (brightness threshold, Canny edges or adaptive threshold), with optional hatching for tone |
| **Sketch (hand-drawn)** | Drawings that read as done by hand (see below). The mode a photo starts in |
| **Ripple (rings from points)** | Topographic rings spreading from points you place on the photo; lines bunch up in the darks |
| **Mosaic (patchwork of styles)** | The photo cut into Voronoi cells or triangles, each piece drawn in its own style: hatching, stippling or contour rings |
| **Depth contours (topographic)** | Level lines over the photo's guessed depth, like a contour map, so lines wrap around the real shape |
| **Color layers** | Each pen draws warped rows of lines only where its color sits in the photo |
| **Blind contour (one line)** | The whole picture as a single continuous line |
| **Stippling (dots)** | Dots, weighted toward the darks or spread evenly, or joined into one unbroken line (see below) |
| **Squiggle (one line)** | Rows of wiggles joined into one line, wiggling more in the darks |
| **Spiral (one line)** | One spiral line, like a record groove, that wiggles more in the darks |

### Presets

Sketch, Soft, Technical, Hatched, Minimal and Bold set up the photo settings in one click. Changing any setting afterwards switches the preset back to Custom, and you can save your own presets in the browser.

### Contour lines

- **Edge detection:** brightness threshold, Canny edges or adaptive threshold, with the number of contour levels, low and high thresholds and minimum contour size. **Auto settings** and **Auto-tune coverage** pick values from the photo.
- **Line optimization:** Ramer-Douglas-Peucker, Visvalingam-Whyatt or radial distance simplification, then Catmull-Rom, geometric, continuous or no smoothing.
- **Hatching:** parallel, cross-hatch or triple-hatch lines that only fill areas darker than the cutoff, with spacing and angle controls. Set **Direction** to **Follow the form** and the lines bend with the photo's edges and curves, so shading wraps around a face like a pen drawing; Angle then sets the direction only where the photo is flat. These lines take about three times as many points as straight hatching.
- **GPU acceleration:** grayscale, thresholding, Sobel edges and blur run as WebGL shaders, with a CPU fallback.

### Sketch

A small neural network trained to draw from photos (Informative Drawings, run in your browser) first decides which lines an artist would put down. Sketch then judges those lines: it keeps long, confident ones and the small dark marks that carry a likeness (eyes, mouth), and suggests texture such as hair or brickwork with a few lines instead of all of them. Busy photos such as a facade are cut down to their long, structural lines. Each kept line is redrawn by hand: simplified, wobbling a little and overshooting at its ends and corners.

Line weight is plotted, not just previewed. The outer silhouette gets two or three passes hugging the line so the pen lays down one bold, tapering stroke, main lines get one, and fine inner detail stays a single light line. Choosing Sketch sets the pen width to 0.5 mm, like a felt-tip, unless you've already changed it.

- **Styles:** Loose sketch (AI), Clean contour (AI) and Flow (strokes along the photo's flow, no download).
- **Controls:** Detail, Simplicity, Looseness, Line weight, Passes, Declutter, Hatching, plus Stroke length and Flow detail for the Flow style.
- **Pens:** with 2 or more pens and "By layer", main lines, fine lines and shading each get their own pen.

Each AI style downloads a 9.3 MB model the first time it's used. Drawing takes about 10 seconds on a laptop.

### Ripple

Tap the drawing to add a ring center, drag one to move it, and tap it to remove it. Rings are packed tightly in the dark parts of the photo and spread out in the light parts. Controls: line spacing in darks (0.8 mm by default), spacing in lights, contrast, leave lights blank, soften photo, wobble, and drop strokes under a set length. Ripple works with Pattern behind.

### Mosaic

Cuts the photo into pieces and draws each one in a different style, for a patchwork look. Every style follows the photo's tone, so the picture still reads through the pieces.

- **Pieces:** Voronoi cells, or triangles from a jittered grid.
- **Styles:** hatch, stipple and contour; hatch and contour; or hatch only. Hatch pieces each get their own angle and cross-hatch in the darks. Stipple pieces are tiny dots. Contour pieces are rings that echo the piece's outline.
- **Hatch follows the form:** on by default. Hatch pieces bend their lines with the photo's edges and curves, the same as Hatching > Direction > Follow the form, each piece starting from its own angle. Turn it off for straight hatching.
- **Smaller pieces at details:** puts more, smaller pieces where the photo is busy (faces, edges) and fewer, larger ones in flat areas.
- Also: number of pieces, line spacing (1 mm by default), leave lights blank, gap between pieces and an outline around each piece. Reshuffle gives new pieces and styles.

Each style is its own layer, so with two or more pens, **Split between pens: By layer** gives hatch, stipple, contour and outlines their own pens.

![Mosaic: Voronoi pieces in hatch, stipple and contour, three pens split by layer](examples/mosaic.png)

*Default settings, three pens, Split between pens: By layer.*

### Depth contours

A small depth model (Depth Anything V2 Small, run in your browser) guesses how near each part of the photo is, and the drawing is the level lines of that depth, like a topographic map of the subject. A slow wobble keeps the lines from looking machine-made, and every fifth level is gone over twice, like the darker main lines on a hand-drawn map.

- **Depth detail:** Fast, Standard or Fine. Fine sees more but takes longer.
- **Levels:** how many lines from nearest to farthest. **Even out the spacing** spreads them over the subject instead of letting them crowd where the depth changes fast.
- **Light shapes the lines:** mixes in the photo's light and dark so eyes and mouths show. Turn it down for buildings and other flat, busy surfaces.
- **Closest lines:** where the surface is steep, such as a jaw or the edge of a figure, lines that would crowd into a blot are thinned out.
- Also: soften, wobble, index line every, leave far background blank, leave lights blank and drop short strokes.

Contours and index lines are separate layers, so with two pens, **Split between pens: By layer** draws the index lines in their own pen. The depth model is a 27 MB download from Hugging Face the first time it's used, then a portrait takes about 5 seconds; moving a slider redraws in under a second.

![Depth contours: a portrait as level lines over its depth](examples/depth-contours.png)

*Default settings, one pen.*

### One-line stipple

Under **Stippling (dots)**, turn on **One line**. The dots are spread by darkness, then joined into a single line that never crosses itself, so one pen goes down once and comes up once. Dark areas get tightly packed line, light areas a loose one, and clean white areas stay empty.

- **Dots in the line:** 2,000 to 60,000. More dots give a closer likeness and a longer plot. If that many would run together at your pen width and paper size, fewer are used and a note says so.
- **With 2 or more pens**, each pen draws its own line, shared out by **Split between pens**, and lifts only to skip another pen's area. **Take turns** keeps one unbroken line per pen. Changing the pens joins the dots again.
- **Text knockout** and **Your SVG** cut the line where they cross it, so the pen lifts there.

### Color layers

The look of PlotMaker (2021): every pen draws rows of lines across the photo, warped by noise, and each pen's lines only run where the photo has that pen's color, so the drawing breaks into flat fields of color.

- **Separate by:** ink channels (CMYK), match pen colors, or light to dark.
- **Coverage:** a band around each color (as in PlotMaker) or fill above a level.
- **Controls:** band width, level, keep light areas blank, line spacing, warp and warp scale, lift, pen drift, angle and smoothing.
- Switching to color layers sets the pens to pure CMYK inks.

## Pattern mode

Generators: **Flow field**, **Ridgelines**, **Moiré rings**, **Harmonograph**, **Truchet tiles**, **Lettering** (single-stroke type), **Growth**, **Squiggle** and **Spiral**. Each has its own settings, a set of presets (such as Contour drift, Low hills, Moiré pair, Rose knot, Chord maze, Brain coral and Poster type) and a seed. **New seed** gives a fresh variation with the same settings.

**Growth** grows one line that folds like coral (differential growth) until it fills the sheet, and it never crosses itself, so each starting point plots as one closed stroke. You watch it grow; a full A4 sheet takes about half a minute. Controls: line spacing, starting points, spacing variation, folding, and grow until full (stop early for a half-grown look). With **Text knockout** on, it grows inside the letters or around them, and under **Pattern behind** it grows around the figure or inside its cut-out.

## Pens and style

- **Appearance:** light or dark interface.
- **Pen width** in mm, used for the preview and the exports.
- **Pens:** 1 to 4. Pick colors by hand, take them **from the photo**, **shuffle** them, or set **CMYK**.
- **Split between pens:** take turns, top to bottom bands, soft regions (the default), or by layer.
- **Weight variation** thickens strokes where the photo is darker.
- **Background:** white, cream, kraft or black paper, transparent, or a custom color. **Ink preview** shows how the pen colors will look on that paper.

## Pattern behind

A pattern from Pattern mode sits behind the photo drawing, and its lines stop at the figure so the figure reads as solid, like the "occult" plugin for vpype.

- **Figure shape:** the cut-out from Remove background, or the outline of the drawing itself. It works best with Remove background on.
- **Where:** behind the figure (the default), or inside it, so the pattern fills the figure instead.
- **Gap around the figure** in mm, and an optional **outline** of the figure.
- **Pen:** the pen the pattern is drawn with. **Keep this pen for the pattern only** (on by default) stops the figure's strokes from landing on that pen, so the pattern's color never shows up inside the figure. This applies when the drawing has 2 or more pens, outside color layers.

## Text and label

- **Text knockout:** big type over the drawing. Lines can stop at the letters, run only inside them, or be outlined. Fonts include Anton, Archivo Black, DM Serif Display, Space Mono, Inter and Georgia, with size, position, rotation, line spacing and gap controls.
- **Plot label:** a small hand-lettered label in a corner or up the right side, drawn with the darkest pen or one you pick. `{title}`, `{date}`, `{size}`, `{pens}` and `{seed}` fill themselves in.

## Your SVG

Drop in your own lettering, logo or drawing as an SVG (works in both modes). Its stroked lines plot as they are, filled shapes are hatched and outlined (or just one of the two), and the drawing underneath stops at its edges, with a gap you set. Size, position and rotation are sliders. It can go on its own pen, kept for the SVG alone. White fills hide the drawing without being drawn. Text inside the SVG has to be turned into outlines first; embedded pictures are left out.

## Plot cleanup

On by default. Before you export, it drops tiny specks, joins strokes whose ends touch, lets strokes draw in either direction and reorders them to cut pen travel. Strokes only join others on the same pen, width and color, so pen layers stay separate. The statistics show the plot time before cleanup next to the time after.

## Output

- **Paper presets** from A5 to 18 x 24 in, plus custom sizes, in millimeters or inches, portrait or landscape.
- **Margin** in mm keeps a clean border for the plotter's safe area.
- **DPI** sets the screen and PNG resolution: 72, 96, 150 or 300.

### Export

| Button | What you get |
|--------|--------------|
| **SVG** | A plotter-ready SVG at its real size in mm. Each pen or layer is its own Inkscape layer, so the AxiDraw extension, vpype and Saxi can plot and swap pens per layer. |
| **PNG** | The full page at the chosen DPI, on the paper color. |
| **G-code** | Pen-up and pen-down moves in mm, with curves flattened to straight moves. |
| **Multi-color** | One SVG with the drawing's layers spread over up to three pen layers (light, mid, dark). |

### Statistics

After generating, the statistics panel shows total paths and points, render time, estimated plot time (at 40 mm/s drawing, 150 mm/s travel and 0.2 s per pen lift), draw and travel distance, and the number of pen lifts.

## Editing

| Tool | Shortcut | What it does |
|------|----------|--------------|
| **Select** | `V` | Click strokes to select them, drag to move them, `Delete` to remove them |
| **Pan** | `H` | Drag to move around the canvas |
| **Eraser** | `E` | Click or drag over strokes to delete them |
| **Undo / Redo** | `Ctrl+Z` / `Ctrl+Y` | Up to 50 steps |
| **Zoom** | `+` / `-` / `0` | Zoom in, zoom out, fit to view |

The Layers panel lists each layer with a visibility toggle.

## Screen sizes

| Width | Layout |
|-------|--------|
| **Over 1100 px** | Settings on the left, canvas, layers and statistics on the right |
| **768 to 1100 px** | Settings and canvas; the right sidebar is hidden |
| **Under 768 px** | Settings slide out as a drawer from the menu button; two-row toolbar |
| **Under 480 px** | Full-width drawer; pinch to zoom instead of the zoom buttons |

## Project structure

```
Line-Drawing/
├── index.html          # Layout and UI
├── styles.css          # Light and dark responsive styles
├── js/
│   ├── script.js       # Main controller: UI, presets, pens, image loading, export
│   ├── LineRender.js   # Contours, hatching, simplification, rendering, plot time estimate
│   ├── patterns.js     # Pattern generators, presets and pen splits
│   ├── sketch.js       # Sketch style
│   ├── photo.js        # Photo look: levels, contrast, saturation, sharpness, invert
│   ├── lineart.js      # Runs the line-art models in models/ and the depth model
│   ├── ripple.js       # Ripple rings and the ring-center tool
│   ├── growth.js       # Growth pattern (differential growth, runs in a Web Worker)
│   ├── mosaic.js       # Mosaic pieces and their styles
│   ├── depth.js        # Depth contours
│   ├── colorlayers.js  # Color layers and pen palettes
│   ├── stack.js        # Pattern behind: figure mask and hidden lines
│   ├── decor.js        # Text knockout and plot label
│   ├── svgimport.js    # Your SVG: read, place, hatch fills, hide the drawing underneath
│   ├── cleanup.js      # Plot cleanup pass
│   ├── editor.js       # Select, pan, erase, undo and redo
│   ├── gpu.js          # WebGL image processing with CPU fallback
│   ├── simplify.js     # Ramer-Douglas-Peucker (third-party)
│   └── opencv.js       # OpenCV WebAssembly loader (third-party)
├── models/             # Informative Drawings line-art models (ONNX)
├── assets/             # Original sample images and paper texture
├── samples/            # Web-size sample photos (portrait, laughing, building), loaded by ?sample=
├── examples/           # README example images
└── output/             # Older example output images
```

## Technology

- **[Paper.js](http://paperjs.org/)** for vector drawing and SVG export
- **[OpenCV.js](https://docs.opencv.org/4.x/d5/d10/tutorial_js_root.html)** for contour detection (WebAssembly, loaded the first time a photo is traced)
- **[ONNX Runtime Web](https://onnxruntime.ai/)** for Sketch's line-art models and the depth model
- **[@imgly/background-removal](https://github.com/imgly/background-removal-js)** for Remove background (downloaded on first use)
- **[Simplify.js](https://mourner.github.io/simplify-js/)** for polyline simplification
- **WebGL** shaders for image processing
- Vanilla JS, HTML and CSS, with no build step

## License

This project is provided as-is for educational and personal use.

### Credits

Sketch's line-art models are from *Learning to generate line drawings that convey geometry and semantics* (Caroline Chan, Frédo Durand, Phillip Isola, CVPR 2022; [code](https://github.com/carolineec/informative-drawings), MIT licence), as ONNX exports by [Kazuhito00/Informative-Drawings-ONNX-Sample](https://github.com/Kazuhito00/Informative-Drawings-ONNX-Sample) (MIT licence). The copies in `models/` were changed to accept any image size and to store weights in half precision. Faces are found with UltraFace RFB-320 from [Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB](https://github.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB) (MIT licence), and each of the two largest gets a closer run with the paper's third style (anime), whose faces look most like the person, so the eyes, nose and mouth read clearly.

Depth contours use Depth Anything V2 Small (Lihe Yang and others, 2024; [code](https://github.com/DepthAnything/Depth-Anything-V2), Apache 2.0 licence for the Small model), as the 8-bit ONNX export from [onnx-community/depth-anything-v2-small](https://huggingface.co/onnx-community/depth-anything-v2-small), loaded from Hugging Face on first use.
