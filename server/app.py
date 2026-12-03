"""Local studio HTTP API and reconstruction job lifecycle."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
import logging
import shutil
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from .pipeline import PipelineError, ingest, reconstruct, resolve_tools


ROOT = Path(__file__).resolve().parents[1]
MIN_PHOTOS = 12
MAX_PHOTOS = 60
MAX_PHOTO_BYTES = 16 * 1024**2
MAX_TOTAL_BYTES = 256 * 1024**2
RESULT_LIFETIME = 2 * 60 * 60
MAX_RESULTS = 8
LOGGER = logging.getLogger("uvicorn.error")


@dataclass
class Job:
    id: UUID
    directory: Path
    stage: str = "queued"
    error: str | None = None
    registered_photos: int | None = None
    finished: float | None = None


class Jobs:
    def __init__(self, root: Path):
        self.root = root
        self.records: dict[UUID, Job] = {}
        self.active: UUID | None = None
        self.lock = Lock()
        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="photogrammetry")

    def prune(self):
        with self.lock:
            completed = [job for job in self.records.values() if job.finished is not None]
            completed.sort(key=lambda job: job.finished, reverse=True)
            for index, job in enumerate(completed):
                if index >= MAX_RESULTS or monotonic() - job.finished >= RESULT_LIFETIME:
                    shutil.rmtree(job.directory, ignore_errors=True)
                    del self.records[job.id]

    def reserve(self) -> Job:
        with self.lock:
            if self.active is not None:
                raise HTTPException(409, "The reconstruction worker is busy. Try again when the current job finishes.")
            key = uuid4()
            job = Job(key, self.root / key.hex)
            (job.directory / "work" / "photos").mkdir(parents=True)
            self.records[key] = job
            self.active = key
            return job

    def discard(self, job: Job):
        shutil.rmtree(job.directory, ignore_errors=True)
        with self.lock:
            del self.records[job.id]
            self.active = None

    def snapshot(self, key: UUID) -> dict:
        with self.lock:
            job = self.records.get(key)
            if job is None:
                raise HTTPException(404, "This reconstruction has expired or the server was restarted.")
            return {
                "id": str(key),
                "stage": job.stage,
                "error": job.error,
                "registeredPhotos": job.registered_photos,
                "modelUrl": f"/api/reconstructions/{key}/model" if job.stage == "ready" else None,
            }

    def run(self, job: Job, tools: dict[str, str]):
        error = None
        registered = None

        def stage(value):
            with self.lock:
                job.stage = value

        try:
            registered = reconstruct(job.directory, tools, stage)
        except PipelineError as exc:
            LOGGER.warning("Reconstruction %s failed: %s", job.id, exc)
            error = str(exc)
        except Exception:
            LOGGER.exception("Unhandled failure in reconstruction %s", job.id)
            error = "The worker encountered an unexpected error. Check the server log and try again."
        finally:
            shutil.rmtree(job.directory / "work", ignore_errors=True)
            with self.lock:
                job.stage = "failed" if error else "ready"
                job.error = error
                job.registered_photos = registered
                job.finished = monotonic()
                self.active = None
            self.prune()


@asynccontextmanager
async def lifespan(app):
    with TemporaryDirectory(prefix="mijo-reconstruction-") as temporary:
        jobs = Jobs(Path(temporary))
        app.state.jobs = jobs

        async def expire():
            while True:
                await asyncio.sleep(60)
                await run_in_threadpool(jobs.prune)

        cleanup = asyncio.create_task(expire())
        try:
            yield
        finally:
            cleanup.cancel()
            with suppress(asyncio.CancelledError):
                await cleanup
            await run_in_threadpool(jobs.worker.shutdown, True)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/src", StaticFiles(directory=ROOT / "src"), name="source")
app.mount(
    "/vendor/three",
    StaticFiles(directory=ROOT / "node_modules" / "three", check_dir=False),
    name="three",
)


@app.get("/")
async def index():
    return FileResponse(ROOT / "index.html")


@app.get("/style.css")
async def stylesheet():
    return FileResponse(ROOT / "style.css")


@app.get("/app.js")
async def studio():
    return FileResponse(ROOT / "app.js", media_type="text/javascript")


@app.post("/api/reconstructions", status_code=202)
async def create_reconstruction(request: Request):
    if request.headers.get("X-Mijo-Request") != "reconstruct":
        raise HTTPException(403, "Submit photos from the studio or include the X-Mijo-Request header.")
    length = request.headers.get("content-length", "")
    if not length.isascii() or not length.isdecimal() or len(length) > 10:
        raise HTTPException(411, "The upload needs a valid Content-Length.")
    if int(length) > MAX_TOTAL_BYTES + 1024**2:
        raise HTTPException(413, "The photo set exceeds 256 MiB.")
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "multipart/form-data":
        raise HTTPException(415, "Send the photos as multipart form data.")

    jobs: Jobs = request.app.state.jobs
    job = jobs.reserve()
    submitted = False
    try:
        async with request.form(max_files=MAX_PHOTOS, max_fields=0) as form:
            files = form.getlist("photos")
            if len(files) != len(form.multi_items()) or any(not isinstance(file, UploadFile) for file in files):
                raise HTTPException(422, "Use the photos field for every file.")
            if len(files) < MIN_PHOTOS:
                raise HTTPException(422, "Add at least 12 distinct photos.")
            if any(file.size is None or file.size > MAX_PHOTO_BYTES for file in files):
                raise HTTPException(413, "Each photo must be 16 MiB or smaller.")
            if sum(file.size for file in files) > MAX_TOTAL_BYTES:
                raise HTTPException(413, "The photo set exceeds 256 MiB.")
            try:
                distinct = await run_in_threadpool(ingest, files, job.directory / "work" / "photos")
            except PipelineError as exc:
                raise HTTPException(422, str(exc)) from exc
            if distinct < MIN_PHOTOS:
                raise HTTPException(422, f"Only {distinct} distinct photos were found. Add at least 12.")
        try:
            tools = await run_in_threadpool(resolve_tools)
        except PipelineError as exc:
            raise HTTPException(503, str(exc)) from exc
        jobs.worker.submit(jobs.run, job, tools)
        submitted = True
        return jobs.snapshot(job.id)
    finally:
        if not submitted:
            jobs.discard(job)


@app.get("/api/reconstructions/{key}")
async def get_reconstruction(key: UUID, request: Request):
    return request.app.state.jobs.snapshot(key)


@app.get("/api/reconstructions/{key}/model")
async def get_model(key: UUID, request: Request):
    jobs: Jobs = request.app.state.jobs
    if jobs.snapshot(key)["stage"] != "ready":
        raise HTTPException(409, "The model is still unavailable.")
    path = jobs.root / key.hex / "model.glb"
    return FileResponse(path, media_type="model/gltf-binary", headers={"Cache-Control": "private, no-store"})
