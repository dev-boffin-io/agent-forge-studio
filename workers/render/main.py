"""Render worker — assembles the final video with ffmpeg (see core.py).

    From the repository root:
    pip install -r workers/requirements.txt     # also needs ffmpeg + ffprobe on PATH
    cd workers/render
    uvicorn main:app --host 127.0.0.1 --port 8102

Endpoints:
    GET  /health    -> {"ok": true, "ffmpeg": <bool>}
    POST /render    -> {"shots": [...], "audio": "<mp3>", "aspect": "16:9|9:16|1:1|4:5", "resolution": 1080,
                        "music": "<optional mp3>", "musicVolume": 0.12, "duckMusic": true}
                       returns {"video", "duration", "aspect", "width", "height", "segments",
                                "music", "musicDucked", "originalAudioMuted": true, "stub": false}
    POST /plan      -> {"shots": [...], "audio": "<mp3>"} -> {"cuts": [{id,file,start,dur,loop,frames,srcDuration}],
                        "total", "fps", "warnings", ...} — the automatic timeline WITHOUT encoding it
    POST /project   -> {"project": <editor snapshot>, "resolution": 720} -> layered editor timeline rendered
                       to MP4 with ffmpeg. POST /project/jobs starts it as a background job; poll/cancel
                       with /jobs/{id} and /jobs/{id}/cancel.
    GET  /frame     -> ?path=<clip>&at=<seconds>&w=<px> -> a JPEG thumbnail from that point
    POST /jobs      -> same body as /render; also accepts "cuts": [{file,start,dur}] to render an edited
                       timeline instead of the automatic plan. GET /jobs/{id} reports
                       {status, progress, stage, detail}; POST /jobs/{id}/cancel stops a job.
    POST /proxy     -> cached 360p H.264 preview {path, out?, shortSide?}
    POST /thumbs    -> cached thumbnail contact sheet {path, out?, count?, width?, columns?}
    POST /waveform  -> cached audio waveform PNG {path, out?, width?, height?, color?}
                       each also has /<name>/jobs + /<name>/jobs/{id}/cancel for progress/cancel
    POST /thumbnail -> draws a 1280x720 PNG from a title
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel

import core

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import jobs

app = FastAPI(title="youtube-forge render worker")

_JOBS = jobs.JobRegistry(
    "render",
    slots=max(1, int(os.environ.get("YT_RENDER_JOBS", "1"))),
    queue_wait=float(os.environ.get("YT_RENDER_QUEUE_WAIT", "900")),
)
_SYNC_WAIT = float(os.environ.get("YT_RENDER_WAIT", "3600"))
_MEDIA_JOBS = jobs.JobRegistry(
    "media",
    slots=max(1, int(os.environ.get("YT_MEDIA_JOBS", "2"))),
    queue_wait=float(os.environ.get("YT_MEDIA_QUEUE_WAIT", "900")),
)


class Shot(BaseModel):
    file: str | None = None
    start: float | None = None
    end: float | None = None
    query: str | None = None


class Cut(BaseModel):
    file: str
    start: float = 0.0
    dur: float
    fit: str | None = None          # cover (default) | contain
    motion: str | None = None       # auto (default) | none | zoomIn | zoomOut | panLeft | panRight (stills only)


class PlanReq(BaseModel):
    shots: list[Shot] | None = None
    audio: str | None = None


class RenderReq(BaseModel):
    shots: list[Shot] | None = None
    cuts: list[Cut] | None = None    # an explicit (edited) timeline; replaces the automatic plan
    audio: str | None = None
    out: str | None = None
    aspect: str | None = None       # 16:9 (default) | 9:16 | 1:1 | 4:5, or landscape/portrait/shorts
    resolution: int | None = None   # shorter edge in px (default 1080; use 720 on slow devices)
    music: str | None = None        # optional background-music file (looped under the voice)
    musicVolume: float | None = None # 0..1, default 0.12
    duckMusic: bool | None = None   # side-chain duck music under the voice (default true)
    fadeSeconds: float | None = None # music fade-in/out seconds (default 2)
    overlayAss: str | None = None    # .ass file with animated on-screen text, burned into the picture
    # Legacy fields kept so the old contract still validates.
    script: str | None = None
    captions: str | None = None


class ProjectReq(BaseModel):
    project: dict
    out: str | None = None
    resolution: int | None = None   # shorter edge in px (default: the project setting)


class ThumbReq(BaseModel):
    title: str
    subtitle: str | None = None
    out: str | None = None


class ProxyReq(BaseModel):
    path: str
    out: str | None = None
    shortSide: int | None = 360


class StripReq(BaseModel):
    path: str
    out: str | None = None
    count: int | None = 10
    width: int | None = 160
    columns: int | None = 5


class WaveformReq(BaseModel):
    path: str
    out: str | None = None
    width: int | None = 800
    height: int | None = 160
    color: str | None = None


def _unique(default_dir_name: str, stem: str, suffix: str) -> Path:
    return Path(tempfile.gettempdir()) / default_dir_name / f"{stem}-{uuid.uuid4().hex[:8]}{suffix}"


def _render_out(req: RenderReq) -> Path:
    """Explicit `out` (or YT_RENDER_OUT) is honoured as-is; otherwise every request gets its own
    file. Callers must read the path from the response's `video` field, not assume `out.mp4`."""
    if req.out:
        p = Path(req.out)
    elif os.environ.get("YT_RENDER_OUT"):
        p = Path(os.environ["YT_RENDER_OUT"])
    else:
        p = _unique("ytforge-render", "out", ".mp4")
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _media_out(req_out: str | None, stem: str, suffix: str) -> Path:
    out = Path(req_out) if req_out else _unique("ytforge-media", stem, suffix)
    out.parent.mkdir(parents=True, exist_ok=True)
    return out


def _media_wait(started: dict) -> dict:
    job = _MEDIA_JOBS.wait(started["jobId"], _SYNC_WAIT)
    if not job:
        raise HTTPException(status_code=404, detail="media job disappeared")
    if job["status"] == "failed":
        raise HTTPException(status_code=job.get("statusCode") or 500, detail=job["error"] or "media job failed")
    return job["result"]


def _proxy_job(req: ProxyReq, update) -> dict:
    try:
        return core.proxy(req.path, _media_out(req.out, "proxy", ".mp4"),
                          short_side=req.shortSide or 360, on_progress=update,
                          cancel=getattr(update, "cancelled", None))
    except core.RenderError as e:
        raise jobs.JobError(str(e), e.status) from e


def _strip_job(req: StripReq, update) -> dict:
    try:
        return core.thumbnail_strip(req.path, _media_out(req.out, "thumbs", ".jpg"),
                                    count=req.count or 10, width=req.width or 160,
                                    columns=req.columns or 5, on_progress=update,
                                    cancel=getattr(update, "cancelled", None))
    except core.RenderError as e:
        raise jobs.JobError(str(e), e.status) from e


def _waveform_job(req: WaveformReq, update) -> dict:
    try:
        return core.waveform(req.path, _media_out(req.out, "waveform", ".png"),
                             width=req.width or 800, height=req.height or 160,
                             color=req.color, on_progress=update,
                             cancel=getattr(update, "cancelled", None))
    except core.RenderError as e:
        raise jobs.JobError(str(e), e.status) from e


def _usable(binary: str) -> bool:
    if not shutil.which(binary):
        return False
    try:
        return subprocess.run([binary, "-version"], capture_output=True, timeout=10).returncode == 0
    except Exception:
        return False


@app.get("/health")
def health() -> dict:
    return {"ok": True, "ffmpeg": _usable("ffmpeg") and _usable("ffprobe"),
            "jobs": _JOBS.snapshot(), "mediaJobs": _MEDIA_JOBS.snapshot()}


def _render_job(req: RenderReq, update) -> dict:
    try:
        result = core.render(
            [s.model_dump() for s in (req.shots or [])], req.audio, _render_out(req),
            aspect=req.aspect, short_side=req.resolution,
            music=req.music, music_volume=req.musicVolume if req.musicVolume is not None else 0.12,
            duck_music=req.duckMusic if req.duckMusic is not None else True,
            fade_seconds=req.fadeSeconds if req.fadeSeconds is not None else 2.0,
            cuts=[c.model_dump() for c in req.cuts] if req.cuts else None,
            overlay_ass=req.overlayAss,
            on_progress=update, cancel=getattr(update, "cancelled", None),
        )
    except core.RenderError as e:
        raise jobs.JobError(str(e), e.status) from e
    return result


def _project_job(req: ProjectReq, update) -> dict:
    try:
        return core.render_project(
            req.project, _render_out(req), short_side=req.resolution,
            on_progress=update, cancel=getattr(update, "cancelled", None),
        )
    except core.RenderError as e:
        raise jobs.JobError(str(e), e.status) from e


@app.post("/proxy")
def proxy(req: ProxyReq) -> dict:
    return _media_wait(_MEDIA_JOBS.start(lambda update: _proxy_job(req, update), "proxy"))


@app.post("/proxy/jobs", status_code=202)
def start_proxy(req: ProxyReq) -> dict:
    return _MEDIA_JOBS.start(lambda update: _proxy_job(req, update), "proxy")


@app.get("/proxy/jobs/{job_id}")
def proxy_job_status(job_id: str) -> dict:
    job = _MEDIA_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown proxy job")
    return job


@app.post("/proxy/jobs/{job_id}/cancel")
def proxy_job_cancel(job_id: str) -> dict:
    job = _MEDIA_JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown proxy job")
    return job


@app.post("/thumbs")
def thumbs(req: StripReq) -> dict:
    return _media_wait(_MEDIA_JOBS.start(lambda update: _strip_job(req, update), "thumbs"))


@app.post("/thumbs/jobs", status_code=202)
def start_thumbs(req: StripReq) -> dict:
    return _MEDIA_JOBS.start(lambda update: _strip_job(req, update), "thumbs")


@app.get("/thumbs/jobs/{job_id}")
def thumbs_job_status(job_id: str) -> dict:
    job = _MEDIA_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown thumbnail-strip job")
    return job


@app.post("/thumbs/jobs/{job_id}/cancel")
def thumbs_job_cancel(job_id: str) -> dict:
    job = _MEDIA_JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown thumbnail-strip job")
    return job


@app.post("/waveform")
def waveform(req: WaveformReq) -> dict:
    return _media_wait(_MEDIA_JOBS.start(lambda update: _waveform_job(req, update), "waveform"))


@app.post("/waveform/jobs", status_code=202)
def start_waveform(req: WaveformReq) -> dict:
    return _MEDIA_JOBS.start(lambda update: _waveform_job(req, update), "waveform")


@app.get("/waveform/jobs/{job_id}")
def waveform_job_status(job_id: str) -> dict:
    job = _MEDIA_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown waveform job")
    return job


@app.post("/waveform/jobs/{job_id}/cancel")
def waveform_job_cancel(job_id: str) -> dict:
    job = _MEDIA_JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown waveform job")
    return job


@app.get("/media/jobs/{job_id}")
def media_job_status(job_id: str) -> dict:
    job = _MEDIA_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown media job")
    return job


@app.post("/media/jobs/{job_id}/cancel")
def media_job_cancel(job_id: str) -> dict:
    job = _MEDIA_JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown media job")
    return job


@app.post("/plan")
def plan(req: PlanReq) -> dict:
    try:
        return core.plan([s.model_dump() for s in (req.shots or [])], req.audio)
    except core.RenderError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@app.get("/frame")
def frame(path: str, at: float = 0.0, w: int = 320) -> Response:
    try:
        data = core.frame(path, at, w)
    except core.RenderError as e:
        raise HTTPException(status_code=e.status, detail=str(e))
    return Response(content=data, media_type="image/jpeg", headers={"cache-control": "public, max-age=3600"})


@app.post("/jobs", status_code=202)
def start_render(req: RenderReq) -> dict:
    return _JOBS.start(lambda update: _render_job(req, update), "render")


@app.get("/jobs/{job_id}")
def render_job_status(job_id: str) -> dict:
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown render job")
    return job


@app.post("/jobs/{job_id}/cancel")
def render_job_cancel(job_id: str) -> dict:
    job = _JOBS.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown render job")
    return job


@app.post("/project/jobs", status_code=202)
def start_project_render(req: ProjectReq) -> dict:
    return _JOBS.start(lambda update: _project_job(req, update), "project")


@app.post("/project")
def project_render(req: ProjectReq) -> dict:
    started = _JOBS.start(lambda update: _project_job(req, update), "project")
    job = _JOBS.wait(started["jobId"], _SYNC_WAIT)
    if not job:
        raise HTTPException(status_code=404, detail="render job disappeared")
    if job["status"] == "failed":
        raise HTTPException(status_code=job.get("statusCode") or 500, detail=job["error"] or "render failed")
    return job["result"]


@app.post("/render")
def render(req: RenderReq) -> dict:
    started = _JOBS.start(lambda update: _render_job(req, update), "render")
    job = _JOBS.wait(started["jobId"], _SYNC_WAIT)
    if not job:
        raise HTTPException(status_code=404, detail="render job disappeared")
    if job["status"] == "failed":
        raise HTTPException(status_code=job.get("statusCode") or 500, detail=job["error"] or "render failed")
    return job["result"]


_FONT_CANDIDATES = (
    "DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/system/fonts/Roboto-Bold.ttf",
)


def _font(size: int):
    """A scalable font if one exists. The old fallback was PIL's fixed ~10 px bitmap font, which made
    the thumbnail text microscopic on machines without DejaVu (Termux/proot)."""
    from PIL import ImageFont
    for name in _FONT_CANDIDATES:
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size=size)      # Pillow >= 10.1: scalable built-in font
    except TypeError:
        return ImageFont.load_default()


def _wrap(draw, text: str, font, max_width: int, max_lines: int) -> list[str]:
    lines: list[str] = []
    cur = ""
    for word in text.split():
        trial = f"{cur} {word}".strip()
        if cur and draw.textlength(trial, font=font) > max_width:
            lines.append(cur)
            cur = word
        else:
            cur = trial
    if cur:
        lines.append(cur)
    if len(lines) > max_lines:
        lines = lines[:max_lines]
        lines[-1] = lines[-1].rstrip(" .,") + "…"
    return lines


@app.post("/thumbnail")
def thumbnail(req: ThumbReq) -> dict:
    try:
        from PIL import Image, ImageDraw
    except ImportError as e:  # pragma: no cover - depends on the worker env
        raise HTTPException(status_code=503, detail=f"pillow is not installed: {e}")

    if req.out:
        out = Path(req.out)
    elif os.environ.get("YT_THUMB_OUT"):
        out = Path(os.environ["YT_THUMB_OUT"])
    else:
        out = _unique("ytforge-render", "thumbnail", ".png")
    out.parent.mkdir(parents=True, exist_ok=True)

    img = Image.new("RGB", (1280, 720), (31, 111, 235))
    draw = ImageDraw.Draw(img)
    # a simple diagonal sheen so the thumbnail is not a flat block
    for i in range(720):
        draw.line([(0, i), (1280, i - 200)], fill=(20 + i % 40, 90 + i % 30, 200))

    margin = 64
    text = " ".join((req.title or "").split()) or "Auto-Forge"
    size, lines = 96, []
    while size >= 48:                       # shrink until the title fits in 3 lines
        font = _font(size)
        lines = _wrap(draw, text, font, 1280 - 2 * margin, 3)
        if all(draw.textlength(l, font=font) <= 1280 - 2 * margin for l in lines):
            break
        size -= 8
    line_h = int(size * 1.2)
    y = max(margin, (720 - line_h * len(lines)) // 2 - 20)
    for line in lines:
        draw.text((margin, y), line, fill=(255, 255, 255), font=font)
        y += line_h
    if req.subtitle:
        draw.text((margin, 620), req.subtitle[:80], fill=(255, 255, 255), font=_font(36))

    tmp = out.with_name(f".{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix or '.png'}")
    try:
        img.save(tmp, "PNG")
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    return {"thumbnail": str(out), "format": "png", "stub": False}
