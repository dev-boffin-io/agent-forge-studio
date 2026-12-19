"""youtube-forge graphics worker (port 8104).

Makes vector images (SVG) and converts them to PNG / JPG / JPEG / WEBP, or builds animated GIF / WEBP.
Same job API as the other workers: POST /jobs -> {jobId}, GET /jobs/{id}, POST /jobs/{id}/cancel, POST /generate (sync).
See core.py for the request fields.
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

app = FastAPI(title="youtube-forge graphics worker")

_JOBS = jobs.JobRegistry(
    "graphics",
    slots=max(1, int(os.environ.get("YT_GRAPHICS_JOBS", "2"))),
    queue_wait=float(os.environ.get("YT_GRAPHICS_QUEUE_WAIT", "900")),
)
_SYNC_WAIT = float(os.environ.get("YT_GRAPHICS_WAIT", "600"))


class GraphicsReq(BaseModel):
    svg: str | None = None              # inline SVG markup (may contain {{t}} / {{i}} / {{n}} / {{expr}} for animation)
    shapes: dict | None = None          # {width,height,background,shapes:[{type,...}]} -> built into SVG
    file: str | None = None             # path to an .svg or raster image to convert
    frames: list[str] | None = None     # SVG markup / .svg paths / raster paths -> animated gif/webp
    scene: dict | str | None = None     # high-level scene (see scene_kit.py; a JSON string is accepted) -> png/gif/webp/mp4/webm
    aspect: str | None = None           # scene picture shape: 16:9 (default) | 9:16 | 1:1 | 4:5 | portrait | square (with width or the default long side)
    recipe: str | None = None           # start from a ready-made scene (see GET /scene/info); keys in `scene` replace the recipe's
    at: float | None = None             # scene still: second to capture (default ~45% of duration)
    animate: bool | None = None         # scene + webp: animated instead of a still
    out: str | None = None              # output path (extension is fixed up to match `format`)
    format: str | None = None           # svg | png | jpg | jpeg | webp | gif (default: from `out`, else png)
    width: int | None = None
    height: int | None = None
    scale: float | None = None
    background: str | None = None       # fill behind transparency (jpg / non-transparent gif); default white
    transparent: bool | None = None     # gif only: keep 1-bit transparency
    quality: int | None = None          # jpg / webp
    fps: float | None = None            # animation
    duration: float | None = None       # animation seconds (with fps -> frame count)
    frameCount: int | None = None
    loop: int | None = None             # 0 = forever
    saveSvg: bool | None = None         # also keep the source .svg next to a raster output (default true)


def _job(req: GraphicsReq, update) -> dict:
    return core.run(req.model_dump(exclude_none=True), update)


@app.get("/scene/info")
def scene_info() -> dict:
    """Everything a scene may name: presets, props, poses, expressions, hair styles, outfits, accessories, effects, grades, recipes."""
    import scene_check
    import scene_kit

    return {"presets": scene_check.presets(), "props": sorted(scene_kit.PROPS), "poses": list(scene_kit.POSES), "expressions": list(scene_kit.EXPRESSIONS),
            "hairStyles": list(scene_kit.HAIR_STYLES), "outfits": list(scene_kit.OUTFITS), "accessories": list(scene_kit.ACCESSORIES),
            "effects": scene_check.effects(), "grades": list(scene_kit.GRADES), "recipes": scene_check.list_recipes(),
            "aspects": ["16:9", "9:16", "1:1", "4:5"]}


@app.post("/scene/validate")
def scene_validate(body: dict) -> dict:
    """Repair a model-written scene without rendering it -> {scene, warnings}."""
    import scene_check

    try:
        sc = body.get("scene", body)
        if body.get("recipe"):
            sc = scene_check.recipe(str(body["recipe"]), **(sc if isinstance(sc, dict) and sc is not body else {}))
        clean, warn = scene_check.validate_scene(sc, read_file=core._scene_file)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None
    return {"scene": clean, "warnings": warn}


@app.get("/health")
def health() -> dict:
    return {"ok": True, "renderers": core.available_renderers(), "formats": ["svg", *core.RASTER_FORMATS, *core.VIDEO_FORMATS],
            "maxPx": core.MAX_PX, "maxFrames": core.MAX_FRAMES, "jobs": _JOBS.snapshot()}


@app.post("/jobs", status_code=202)
def start_graphics(req: GraphicsReq) -> dict:
    return _JOBS.start(lambda update: _job(req, update), "graphics")


@app.get("/jobs/{job_id}")
def graphics_job_status(job_id: str) -> dict:
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown graphics job")
    return job


@app.post("/jobs/{job_id}/cancel")
def graphics_job_cancel(job_id: str) -> dict:
    job = _JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown graphics job")
    return job


@app.post("/generate")
def generate(req: GraphicsReq) -> dict:
    started = _JOBS.start(lambda update: _job(req, update), "graphics")
    job = _JOBS.wait(started["jobId"], _SYNC_WAIT)
    if not job:
        raise HTTPException(status_code=404, detail="graphics job disappeared")
    if job["status"] == "failed":
        raise HTTPException(status_code=job.get("statusCode") or 500, detail=job["error"] or "graphics failed")
    if job["status"] != "succeeded":
        raise HTTPException(status_code=504, detail="graphics job still running; poll /jobs/" + job["jobId"])
    return job["result"]
