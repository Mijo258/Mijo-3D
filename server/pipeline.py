"""Image validation, COLMAP structure from motion, and OpenMVS mesh export."""

from collections.abc import Callable
from hashlib import sha256
from pathlib import Path
import logging
import math
import os
import shutil
import struct
import subprocess
from time import monotonic
import warnings

import numpy as np
import pycolmap
from PIL import Image, ImageOps

from .glb import bundle_glb


LOGGER = logging.getLogger("uvicorn.error")
IMAGE_FORMATS = {"JPEG", "PNG", "WEBP"}
MAX_PIXELS = 30_000_000
MIN_EDGE = 256
IMAGE_EDGE = 2560
DENSE_EDGE = 1920
MAX_THREADS = min(8, os.cpu_count() or 1)
JOB_SECONDS = 45 * 60
COMMANDS = ("InterfaceCOLMAP", "DensifyPointCloud", "ReconstructMesh", "TextureMesh")


class PipelineError(Exception):
    pass


def ingest(uploads, destination: Path) -> int:
    """Decode and fingerprint normalized pixels before saving COLMAP input images."""
    seen = set()
    for index, upload in enumerate(uploads, start=1):
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(upload.file) as source:
                    if source.format not in IMAGE_FORMATS or getattr(source, "is_animated", False):
                        raise PipelineError(f"Photo {index} must be a still JPEG, PNG, or WebP image.")
                    if min(source.size) < MIN_EDGE or math.prod(source.size) > MAX_PIXELS:
                        raise PipelineError(f"Photo {index} needs both sides ≥ 256 pixels and at most 30 megapixels.")
                    oriented = ImageOps.exif_transpose(source)
                    exif = oriented.getexif().tobytes()
                    if "A" in oriented.getbands() or "transparency" in oriented.info:
                        foreground = oriented.convert("RGBA")
                        image = Image.new("RGB", foreground.size, "white")
                        image.paste(foreground, mask=foreground.getchannel("A"))
                    else:
                        image = oriented.convert("RGB")
                    digest = sha256(struct.pack("<II", *image.size))
                    digest.update(image.tobytes())
                    signature = digest.digest()
                    if signature in seen:
                        continue
                    seen.add(signature)
                    image.thumbnail((IMAGE_EDGE, IMAGE_EDGE), Image.Resampling.LANCZOS)
                    image.save(destination / f"{index:04}.jpg", quality=96, subsampling=0, exif=exif)
        except (
            OSError, ValueError, SyntaxError, struct.error,
            Image.DecompressionBombError, Image.DecompressionBombWarning,
        ) as exc:
            raise PipelineError(f"Photo {index} could not be decoded as a valid image.") from exc
    return len(seen)


def resolve_tools() -> dict[str, str]:
    directory = os.environ.get("MIJO_OPENMVS_BIN")
    tools = {}
    for name in COMMANDS:
        location = shutil.which(name, path=directory)
        if location is None:
            raise PipelineError(f"OpenMVS tool {name} is missing. Set MIJO_OPENMVS_BIN or add OpenMVS 2.4 to PATH.")
        tools[name] = str(Path(location).resolve())
    return tools


def align_upright(model):
    images = sorted((model.images[image_id] for image_id in model.reg_image_ids()), key=lambda image: image.name)
    poses = [image.cam_from_world().rotation.matrix() for image in images]
    up = -np.sum([pose[1] for pose in poses], axis=0)
    if np.linalg.norm(up) < 0.1 * len(poses):
        return
    up /= np.linalg.norm(up)
    for pose in poses:
        front = -pose[2] + np.dot(pose[2], up) * up
        if np.linalg.norm(front) > 0.1:
            front /= np.linalg.norm(front)
            right = np.cross(up, front)
            rotation = pycolmap.Rotation3d(np.stack([right, up, front]))
            model.transform(pycolmap.Sim3d(1.0, rotation, np.zeros(3)))
            return


def camera_mode(paths):
    profiles = set()
    for path in paths:
        with Image.open(path) as image:
            exif = image.getexif()
            optics = exif.get_ifd(34665)
            profiles.add((
                image.size, str(exif.get(271)), str(exif.get(272)),
                str(optics.get(37386)), str(optics.get(41989)), str(optics.get(42036)),
            ))
    return pycolmap.CameraMode.SINGLE if len(profiles) == 1 else pycolmap.CameraMode.AUTO


def run_openmvs(executable: str, args: list[str], work: Path, deadline: float, error: str):
    name = Path(executable).stem
    log_file = work / f"{name}.output.txt"
    try:
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(executable, JOB_SECONDS)
        with log_file.open("wb") as log:
            subprocess.run(
                [executable, *args], cwd=work, stdin=subprocess.DEVNULL,
                stdout=log, stderr=subprocess.STDOUT, timeout=remaining, check=True,
            )
    except subprocess.TimeoutExpired as exc:
        raise PipelineError("Reconstruction exceeded the 45-minute worker limit during OpenMVS processing.") from exc
    except (OSError, subprocess.CalledProcessError) as exc:
        native_log = max(work.glob(f"{name}-*.log"), key=lambda path: path.stat().st_mtime, default=None)
        for path in (log_file, native_log):
            if path is None or not path.is_file() or path.stat().st_size == 0:
                continue
            with path.open("rb") as log:
                log.seek(max(0, path.stat().st_size - 8192))
                LOGGER.error("%s output:\n%s", path.name, log.read().decode("utf-8", "replace"))
        raise PipelineError(error) from exc


def reconstruct(directory: Path, tools: dict[str, str], stage: Callable[[str], None]) -> int:
    work = directory / "work"
    photos = work / "photos"
    database = work / "features.db"
    paths = list(photos.glob("*.jpg"))
    count = len(paths)
    deadline = monotonic() + JOB_SECONDS

    stage("features")
    extraction = pycolmap.FeatureExtractionOptions()
    extraction.num_threads = MAX_THREADS
    extraction.sift.max_num_features = 8192
    pycolmap.extract_features(
        database, photos, camera_mode=camera_mode(paths), camera_model="SIMPLE_RADIAL",
        extraction_options=extraction, device=pycolmap.Device.cpu,
    )

    stage("poses")
    matching = pycolmap.FeatureMatchingOptions()
    matching.num_threads = MAX_THREADS
    pycolmap.match_exhaustive(database, matching_options=matching, device=pycolmap.Device.cpu)
    sparse = work / "models"
    sparse.mkdir()
    options = pycolmap.IncrementalPipelineOptions()
    options.num_threads = MAX_THREADS
    models = pycolmap.incremental_mapping(database, photos, sparse, options=options)
    model = max(models.values(), key=lambda item: item.num_reg_images(), default=None)
    minimum = max(12, math.ceil(0.7 * count))
    registered = model.num_reg_images() if model is not None else 0
    if registered < minimum:
        raise PipelineError(
            f"Camera alignment was insufficient ({registered}/{count} photos registered, "
            f"at least {minimum} required). Capture overlapping views with sharp surface details."
        )
    if model.num_points3D() < 100:
        raise PipelineError("The aligned photos contain too few reliable surface features. Retake sharper, overlapping views.")
    align_upright(model)
    aligned = work / "aligned"
    aligned.mkdir()
    model.write(aligned)
    undistorted = work / "undistorted"
    pycolmap.undistort_images(undistorted, aligned, photos, output_type="COLMAP")

    def execute(name, args, error):
        run_openmvs(tools[name], args, work, deadline, error)

    stage("dense")
    execute("InterfaceCOLMAP", [
        "--input-file", str(undistorted), "--output-file", "scene.mvs",
        "--image-folder", str(undistorted / "images"),
    ], "OpenMVS could not import the aligned COLMAP images.")
    threads = ["--max-threads", str(MAX_THREADS)]
    execute("DensifyPointCloud", [
        "--input-file", "scene.mvs", "--output-file", "dense.mvs",
        "--resolution-level", "0", "--max-resolution", str(DENSE_EDGE), *threads,
    ], "Dense reconstruction could not recover enough matching surface detail.")

    stage("mesh")
    execute("ReconstructMesh", [
        "--input-file", "dense.mvs", "--output-file", "surface.mvs",
        "--target-face-num", "450000", *threads,
    ], "OpenMVS could not triangulate the dense reconstruction.")
    if not (work / "surface.ply").is_file():
        raise PipelineError("The reconstruction contains no usable surface.")

    stage("texture")
    execute("TextureMesh", [
        "--input-file", "dense.mvs", "--mesh-file", "surface.ply",
        "--output-file", "textured.mvs", "--export-type", "glb",
        "--max-texture-size", "4096", *threads,
    ], "OpenMVS could not texture and export the mesh.")
    glb = work / "textured.glb"
    if not glb.is_file():
        raise PipelineError("The texturing tool did not produce a GLB. Use OpenMVS 2.4.")
    try:
        bundle_glb(glb, directory / "model.glb")
    except (OSError, ValueError, KeyError, IndexError, TypeError, struct.error) as exc:
        raise PipelineError("The worker could not package a self-contained textured GLB.") from exc
    return registered
