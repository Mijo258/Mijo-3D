# Mijo 3D — Parametric Part Studio

Mijo 3D is a parametric part studio for lamp shades and other printable parts. It includes
a CAD/mesh importer, a photo reconstruction workspace, and binary STL export for studio parts.

## 1. Run it

Install the frontend with `npm ci` from the repository root. The app is served over HTTP
by the Python studio server. Follow the [local setup and reconstruction guide](README_3D_RECONSTRUCTION.md)
to install the server, add OpenMVS, and start the studio.

---

## 2. What was fixed

The original `app.js` was truncated in the middle of a JavaScript expression (it stopped
inside the `vAmp` slider lookup). That single syntax error prevented the **entire module**
from parsing: the renderer never started, and none of the slider listeners were ever
attached. The file has been rebuilt from scratch, so the viewport and every control now
initialize correctly.

---

## 3. Features

### Parametric design
- Six starter presets: **Pendant, Dome, Cone, Pleated, Vase, Planter**.
- Live controls for height, bottom/top radius, belly bulge, vertical ribs, rib depth,
  spiral twist, vertical waves, wall thickness, and support spokes.
- **Model scale** slider (20–400%) scales the complete design, including the bulb preview.
- Hollow-shell mode with a printable E26/E27, E14/E12, or LED-puck socket fitter and
  support spokes, or a single-surface **vase mode**.
- Optional closed bottom (vessel/planter) and closed top.

### Imported parts
- Add multiple parts at once; each gets its own scale slider (10–400%), visibility toggle,
  frame button, and remove button.
- Auto-fit normalizes each imported part to a target size (40–300 mm) or, when disabled,
  uses file units (auto / mm / cm / inch).
- 2D drawings can be laid flat on the print bed.

### Photo reconstruction

- Upload at least 12 distinct photos for local COLMAP and OpenMVS reconstruction.
- Inspect the textured model and calibrate its scale from a known physical measurement.
- Edit width, height, and depth independently in centimeters or inches and export a GLB.

### Viewport
- Orbit, pan, zoom, damped camera, fit view, reset view, auto-rotate, fullscreen.
- Wireframe, grid/print bed, soft shadows, and warm LED bulb preview toggles.
- Responsive layout with a mobile control drawer, safe-area support, high-DPI clamping,
  reduced-motion support, and render pausing when the tab is hidden.

### Export
- **Download print-ready .STL** writes one binary STL containing every visible mesh, in
  millimeters, with the current design scale and row layout applied.
- The grid, print bed, bulb preview, and DXF line drawings are excluded.
- Hide parts you do not want before exporting (the eye button in the Import list).

---

## 4. Supported file types

| Format | Support | Notes |
| --- | --- | --- |
| **STL** (binary/ASCII) | Full mesh import | Triangles only, as expected. |
| **OBJ** | Geometry | `.mtl` materials/textures are not read; the studio material is used. |
| **PLY** | Mesh/point data | Vertex colors are used when present. |
| **GLB / glTF** | Scene import | **GLB recommended.** A `.gltf` that references external `.bin`/textures cannot resolve those files from a file picker. |
| **3MF** | Geometry + colors | Slicer/printer settings are ignored. |
| **FBX** | Geometry | Embedded textures load; external files do not. |
| **DAE (Collada)** | Scene import | Embedded textures load; external files do not. |
| **DXF** | 2D drawing | ASCII DXF entities are drawn as editable line geometry. Text, dimensions, hatches, and unsupported blocks are skipped. |
| **STEP / IGES** | Solid/surface tessellation | Uses the OpenCascade WASM kernel, downloaded on first use (~10 MB). Internet required unless self-hosted. |
| **JPG / PNG / WEBP** | Photo reconstruction | 12 distinct photos minimum, 60 maximum per capture. |
| **DWG / DWF** | **Not parsed directly** | Proprietary binary. Convert once to DXF, then import the DXF. See below. |

CAD and mesh files up to **200 MB** are accepted. Very dense DXF drawings are capped at 450,000 line
segments to keep the viewport responsive.

### DWG / DWF → DXF

A browser cannot safely parse proprietary DWG/DWF binary. Convert the file once:

1. **From your CAD application** — `File → Save As → DXF`, choose **ASCII** and a recent
   release (R2013 or newer). Then drop the `.dxf` into the studio.
2. **Free ODA File Converter** —
   <https://www.opendesign.com/guestfiles/oda_file_converter>
   Select DWG/DWF input, DXF output, and convert.
3. **LibreDWG command line** (where available) uses `dwg2dxf "your-part.dwg" -o "your-part.dxf"`.

A DXF is usually a 2D drawing. If you need a solid for printing, export **STL**, **STEP**, or
**GLB** from your CAD tool instead.

---

## 5. Controls

- **Design tab** — presets and all parametric sliders.
- **Import tab** — add files, auto-fit, target size, units, per-part list.
- **Photos tab** adds captures, shows reconstruction progress, and edits calibrated dimensions.
- **View tab** — visibility, bulb, wireframe, grid, shadows, auto-rotate, camera, fullscreen.
- **Drag and drop** CAD/mesh files or photos anywhere on the viewport.
- Keyboard: <kbd>F</kbd> fit · <kbd>G</kbd> grid · <kbd>R</kbd> reset view ·
  <kbd>W</kbd> wireframe · <kbd>?</kbd> format guide.

If a file cannot be loaded, a dialog explains why and offers a **Choose a file** button for
the recommended replacement format (for example, `.dxf` after a DWG warning).

---

## 6. Offline / self-hosting

The local server supplies Three.js from the installed npm dependency. Photo reconstruction
runs on the host with COLMAP and OpenMVS, so the photo workflow works offline after installation.
The optional STEP/IGES importer downloads its OpenCascade WASM kernel on demand.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Blank viewport, sliders do nothing | Opened with `file://`. Serve over HTTP (section 1). |
| “WebGL could not start” | Enable hardware acceleration / update the browser. |
| STEP or IGES fails | The OCCT kernel could not be downloaded. Check internet access, try again, or export STL/OBJ/GLB from CAD. |
| glTF loads without textures/geometry | The `.gltf` references external files. Re-export as a single `.glb`. |
| DWG will not load | Expected. Convert to DXF (section 4). |
| Imported part is tiny or huge | Leave **Auto-fit** on, or disable it and set the correct **File units**. |
| STL export contains parts you did not want | Hide them first; export includes every visible mesh. |
| Export refuses a very dense scene | The limit is 4 million triangles for browser memory safety. Simplify the mesh. |

---

## 8. Files

- `index.html` and `style.css` contain the studio UI.
- `app.js` contains the parametric studio, CAD importers, and STL export.
- `src/app.js` handles the photo workflow and `src/viewer.js` renders and exports reconstructions.
- `server/app.py` provides the job API and `server/pipeline.py` runs the reconstruction worker.
- [README_3D_RECONSTRUCTION.md](README_3D_RECONSTRUCTION.md) covers setup, capture, calibration, and testing.
