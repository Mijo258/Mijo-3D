# Photo-to-3D reconstruction

Open the **Photos** tab to submit a capture, preview the textured reconstruction, calibrate it against a measured span, and export edited dimensions in a single GLB file.

## Run locally

1. Install 64-bit Python 3.11 and Node.js 20 or later. From the repository root, install Three.js with `npm ci`.
2. Create a virtual environment with `python -m venv .venv`. Install the worker packages on Windows with `./.venv/Scripts/python.exe -m pip install -r server/requirements.txt`. On macOS or Linux run `./.venv/bin/python -m pip install -r server/requirements.txt`.
3. Download OpenMVS **2.4.0** for your platform and unpack it. Use the Windows CPU ZIP for Windows x64. Leave its DLLs alongside the executables. On Windows the ZIP places them in `vc17/x64/Release`. Install the Microsoft Visual C++ 2015–2022 x64 Redistributable if the executables report missing runtime DLLs. [OpenMVS 2.4.0 releases](https://github.com/cdcseacave/openMVS/releases/tag/v2.4.0) · [Microsoft VC++ redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)
4. In the same shell, set `MIJO_OPENMVS_BIN` to the directory containing `InterfaceCOLMAP`, `DensifyPointCloud`, `ReconstructMesh`, and `TextureMesh`. In PowerShell run `$env:MIJO_OPENMVS_BIN = 'C:/tools/OpenMVS/vc17/x64/Release'` with your directory. In Bash or Zsh use `export MIJO_OPENMVS_BIN=/absolute/path/to/openmvs/bin`. If all four executables are already on `PATH`, skip the variable.
5. In PowerShell run `./.venv/Scripts/python.exe -m uvicorn server.app:app --host 127.0.0.1 --port 8000`. In Bash or Zsh run `./.venv/bin/python -m uvicorn server.app:app --host 127.0.0.1 --port 8000`. Keep one Uvicorn worker because jobs and results live in that process.
6. Open [http://localhost:8000](http://localhost:8000) in a current WebGL 2 browser. The photo workflow uses the local API and runs reconstruction on your machine.

The Windows CPU package and CPU feature matching require no CUDA GPU. Dense reconstruction can take several minutes and use multiple gigabytes of memory and temporary disk space, depending on the capture. The server allows one reconstruction at a time. Images and intermediate files are removed after processing, and up to eight results remain available for two hours or until the server stops. A tab can reopen its last job by selecting **Photos** again after a reload. Download the calibrated GLB before closing the tab to keep your scale and edits.

## Capture and validate

- Photograph one stationary, matte, visually textured object in even light. Walk the camera around it. Hold the camera upright and use the same lens and zoom. Include overlapping views around the full object and from different heights. Use 24–48 shots for better coverage where practical.
- Keep the object prominent in each frame and use a sparse background. Geometry visible in multiple photos, including nearby scenery or the support surface, can appear in the mesh. Thin, transparent, reflective, textureless, and occluded surfaces are harder to reconstruct.
- Drop or browse for 12–60 still JPEG, PNG, or WebP photos. Each photo can be up to 16 MiB and 30 megapixels, with both edges at least 256 pixels. A capture set can be up to 256 MiB.
- The browser decodes each photo, checks its format and size, and compares SHA-256 signatures for the source file and its rendered preview. Identical files count once across filenames. Re-encoding can change pixels, so submit a separate viewpoint for each photo. The counter shows exactly how many accepted photos are still needed. **Reconstruct 3D Model** stays disabled below 12 and while validation or processing is underway.
- The API independently decodes photos, corrects EXIF orientation, composites transparency on white, and hashes the full decoded RGB pixels plus their dimensions. Fewer than 12 distinct decoded images returns HTTP 422. To reach dense processing, a single camera component must register at least 12 images and 70% of the accepted set.

## Upload to GLB

| Phase | Processing |
| --- | --- |
| Validate | The browser sends a multipart upload to `POST /api/reconstructions`. Python validates the files and prepares EXIF-oriented JPEGs with a maximum edge of 2560 pixels. The accepted request returns a job ID. |
| Detect and align | COLMAP extracts SIFT features, matches image pairs, estimates camera intrinsics and poses, and triangulates a sparse point cloud with bundle adjustment. The worker puts Y up using the registered cameras and uses a registered view to choose heading. COLMAP then undistorts the photos. |
| Reconstruct | OpenMVS estimates and fuses per-view depth maps at up to 1920 pixels on the longest edge. It triangulates and cleans the resulting surface, with a target mesh budget of 450,000 faces. |
| Texture and preview | OpenMVS projects the photographs onto a texture atlas. The worker packages the atlas and mesh buffers into a self-contained binary glTF 2.0 file. The browser polls the job endpoint for processing stages and loads the returned URL with Three.js `GLTFLoader`. |
| Calibrate and export | Pick a known span on the preview and enter its measured length. The editor applies that uniform calibration and any per-axis edits to a new GLB, with one glTF unit per meter. |

The progress bar counts completed stages. Dense reconstruction and texturing can take substantially longer than the other stages. If alignment fails, improve viewpoint overlap, lighting, focus, or surface detail and retry. The service logs OpenMVS diagnostics to the server console on failure.

## Edit physical dimensions

1. Measure a straight-line distance between two easy-to-identify points on the actual object. Choose a long span that is visible and reconstructed clearly.
2. In **Model dimensions**, set centimeters or inches and enter the measured span. Click **Select endpoints**, then click or tap those same two points on the 3D surface. You can orbit or zoom between selections. Click **Apply scale** when both endpoints are selected.
3. Drag the Width, Height, and Depth sliders or type exact target values. The sliders cover 10–500% of each original calibrated dimension. **Reset dimensions** restores the calibrated proportions. **Recalibrate scale** starts a new measurement and restores the original proportions.
4. Click **Download GLB** to save the textured model with its edited dimensions. Use the Photos export for this model and the studio STL export for parts from Design and Import.

The worker recovers relative geometry from camera motion. The measured span supplies the missing absolute scale. Three.js computes a precise axis-aligned bounding box, normalizes the longest axis to one viewport unit, and raycasts the two selected points. The conversion factor is the measured length in meters divided by their viewport distance. Each dimension is the original normalized bounding-box extent times its axis scale times that conversion factor. The editor uses a parent transform to resize geometry without regenerating triangles or UVs, and the ground contact updates with height. OrbitControls provide a full horizontal turn, vertical orbit, damping, panning, and zoom. The GLB export applies the conversion factor to a copy of the model hierarchy while retaining materials and texture maps.

Camera roll and capture coverage affect axis orientation. Dimensions follow the reconstructed bounding box, which may include outliers or miss unsupported surfaces. Accuracy depends on the photos, optics, reconstructed surface, and endpoint selection. For a precision check, compare a second measured length independent of calibration.

## Test locally

1. Run `npm run check` for the JavaScript syntax check and `python -m unittest discover -s tests` in the Python virtual environment for API and GLB packaging tests. Install the test transport first with `python -m pip install httpx==0.28.1`.
2. Add 11 accepted photos. Confirm that the counter asks for one more and the reconstruct button is disabled. Re-add one photo under a different filename and confirm it is rejected as a duplicate. Add a distinct twelfth photo and confirm the button enables. Remove a photo and confirm it disables again.
3. Add a full capture and click **Reconstruct 3D Model**. Confirm that the stage list advances, the aligned-photo count appears, and the preview loads with textures. Rotate through a full turn, then check pan, zoom, and Fit.
4. Calibrate the object with a measured reference span, change one dimension, and verify that the other two stay the same. Switch to inches and check the 2.54 cm per inch conversion. Reset dimensions and check the initial calibrated values.
5. Download the GLB and open it in a glTF editor such as Blender. Verify that the textures are embedded and the measured bounding dimensions match the editor’s readouts after converting centimeters or inches to meters.
