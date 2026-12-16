"""agent-forge-studio Blender worker (port 8105).

Renders 3D story / cinematic / VFX shots with headless Blender and encodes them with ffmpeg.
Uses the GPU (Cycles: OPTIX, CUDA, HIP, METAL, ONEAPI) when Blender can see one, otherwise a tuned CPU profile.
Same job API as the other workers: POST /jobs -> {jobId}, GET /jobs/{id}, POST /jobs/{id}/cancel, POST /generate (sync).
GET /health shows the Blender binary/version and, with ?probe=1, the GPU devices Blender found. See core.py for the request fields.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import jobs  # noqa: E402

import core  # noqa: E402

app = FastAPI(title="agent-forge-studio blender worker")

# one render at a time by default: Cycles already uses every core / the whole GPU
_JOBS = jobs.JobRegistry(
    "blender",
    slots=max(1, int(os.environ.get("YT_BLENDER_JOBS", "1"))),
    queue_wait=float(os.environ.get("YT_BLENDER_QUEUE_WAIT", "7200")),
    ttl=float(os.environ.get("YT_BLENDER_JOB_TTL", "86400")),
)
_SYNC_WAIT = float(os.environ.get("YT_BLENDER_WAIT", "1800"))


class BlenderReq(BaseModel):
    scene: dict | None = None            # JSON scene spec (objects, lights, camera, orbit, keyframes, background, ground)
    script: str | None = None            # inline bpy script
    scriptFile: str | None = None        # path to a bpy script
    blendFile: str | None = None         # existing .blend to open (may be combined with script / scene)
    out: str | None = None               # absolute output path (extension follows `format`)
    format: str | None = None            # mp4 | webm | mov | png-seq | png | jpg | exr | tif
    mode: str | None = None              # "still" forces an image format
    engine: str | None = None            # auto | cycles | eevee | workbench
    device: str | None = None            # auto | gpu | cpu
    quality: str | None = None           # draft | balanced | high
    samples: int | None = None           # override the preset sample count
    budgetMinutes: float | None = None   # lower samples frame by frame so the job fits this time
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    duration: float | None = None        # seconds (with fps -> frame range)
    frameStart: int | None = None
    frameEnd: int | None = None
    frameStep: int | None = None
    frame: int | None = None             # still: which frame to render
    audio: str | None = None             # optional audio file muxed into the video
    transparent: bool | None = None      # film transparent (webm / mov prores / png)
    denoise: bool | None = None
    motionBlur: bool | None = None
    threads: int | None = None
    persistentData: bool | None = None
    look: str | None = None              # "cinematic" (default: AgX/Filmic) or "standard"
    saveBlend: bool | None = None        # keep the generated .blend beside the output (default true)
    keepFrames: bool | None = None       # keep the PNG frames in <out>-frames/
    preview: bool | None = None          # render one tiny frame first and refuse an empty one (default on; YT_BLENDER_PREVIEW=0 turns it off)
    autoLimit: bool | None = None        # CPU-only machines: cap resolution / clip length, add a time budget (default on; YT_BLENDER_AUTOLIMIT=0)


def _request(req: BlenderReq) -> dict:
    """The core request plus the API-level safeguards (kept out of core.run so direct callers stay explicit)."""
    d = req.model_dump(exclude_none=True)
    d.setdefault("preview", core._flag("YT_BLENDER_PREVIEW"))
    d.setdefault("autoLimit", core._flag("YT_BLENDER_AUTOLIMIT"))
    return d


def _job(req: BlenderReq, update) -> dict:
    return core.run(_request(req), update)


@app.get("/health")
def health(probe: int = 0) -> dict:
    body = core.health(probe=bool(probe))
    body["jobs"] = _JOBS.snapshot()
    return body


@app.post("/jobs", status_code=202)
def start_blender(req: BlenderReq) -> dict:
    # fail fast on a bad request instead of inside the background job
    try:
        core.normalize(_request(req))
    except jobs.JobError as e:
        raise HTTPException(status_code=e.status_code, detail=str(e))
    return _JOBS.start(lambda update: _job(req, update), "blender")


@app.get("/jobs/{job_id}")
def blender_job_status(job_id: str) -> dict:
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown blender job")
    return job


@app.post("/jobs/{job_id}/cancel")
def blender_job_cancel(job_id: str) -> dict:
    job = _JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown blender job")
    return job


@app.post("/generate")
def generate(req: BlenderReq) -> dict:
    started = start_blender(req)
    job = _JOBS.wait(started["jobId"], _SYNC_WAIT)
    if not job:
        raise HTTPException(status_code=404, detail="blender job disappeared")
    if job["status"] == "failed":
        raise HTTPException(status_code=job.get("statusCode") or 500, detail=job["error"] or "blender failed")
    if job["status"] != "succeeded":
        raise HTTPException(status_code=504, detail="blender job still running; poll /jobs/" + job["jobId"])
    return job["result"]
