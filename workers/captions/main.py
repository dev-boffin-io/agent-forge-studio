from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import jobs

app = FastAPI(title="youtube-forge captions worker")

_JOBS = jobs.JobRegistry(
    "captions",
    slots=max(1, int(os.environ.get("YT_CAPTIONS_JOBS", "1"))),
    queue_wait=float(os.environ.get("YT_CAPTIONS_QUEUE_WAIT", "900")),
)
_SYNC_WAIT = float(os.environ.get("YT_CAPTIONS_WAIT", "1800"))
_TIMEOUT = float(os.environ.get("YT_CAPTIONS_TIMEOUT", "1800"))
_MODEL = os.environ.get("YT_CAPTIONS_MODEL", "base")
_WORD_TIMESTAMPS = os.environ.get("YT_CAPTIONS_WORD_TIMESTAMPS", "true").lower() in ("1", "true", "yes")


class CapReq(BaseModel):
    audio: str
    out: str | None = None
    lang: str | None = None
    model: str | None = None
    wordTimestamps: bool | None = None


class ActionError(Exception):
    def __init__(self, message: str, status_code: int = 500):
        super().__init__(message)
        self.status_code = status_code


def _binary() -> str | None:
    configured = os.environ.get("YT_CAPTIONS_BIN")
    candidates = [configured] if configured else ["whisper"]
    for candidate in candidates:
        if not candidate:
            continue
        found = shutil.which(candidate)
        if found:
            return found
    return None


def _out_paths(req: CapReq) -> tuple[Path, Path, Path]:
    if req.out:
        base = Path(req.out)
        return base.with_suffix(".srt"), base.with_suffix(".vtt"), base.with_suffix(".captions.json")
    root = Path(os.environ.get("YT_CAPTIONS_OUT_DIR") or tempfile.gettempdir()) / "ytforge-captions"
    stem = Path(req.audio).stem or "captions"
    token = uuid.uuid4().hex[:8]
    return root / f"{stem}-{token}.srt", root / f"{stem}-{token}.vtt", root / f"{stem}-{token}.captions.json"


def _atomic_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f".{dst.name}.{uuid.uuid4().hex[:8]}.part")
    try:
        shutil.copyfile(src, tmp)
        os.replace(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)


def _tail(text: str) -> str:
    return " ".join((text or "").split())[-2000:]


def _normalize(data: dict, model: str, language: str | None, words: bool) -> dict:
    segments = []
    for seg in data.get("segments") or []:
        item = {
            "start": float(seg.get("start") or 0),
            "end": float(seg.get("end") or 0),
            "text": str(seg.get("text") or "").strip(),
        }
        if words and seg.get("words"):
            item["words"] = [
                {
                    "start": float(w.get("start") or 0),
                    "end": float(w.get("end") or 0),
                    "word": str(w.get("word") or ""),
                }
                for w in seg["words"]
            ]
        segments.append(item)
    return {
        "text": str(data.get("text") or "").strip(),
        "language": data.get("language") or language,
        "model": model,
        "segments": segments,
        "wordTimestamps": bool(words),
        "stub": False,
    }


def _caption_job(req: CapReq, update) -> dict:
    audio = Path(req.audio)
    if not audio.is_file():
        raise ActionError(f"audio file not found: {audio}", 422)
    binary = _binary()
    if not binary:
        raise ActionError("whisper CLI not found; install openai-whisper or set YT_CAPTIONS_BIN", 503)
    model = req.model or _MODEL
    language = req.lang or os.environ.get("YT_CAPTIONS_LANG")
    words = req.wordTimestamps if req.wordTimestamps is not None else _WORD_TIMESTAMPS
    with tempfile.TemporaryDirectory(prefix="ytforge-captions-") as td:
        tmp = Path(td)
        cmd = [binary, str(audio), "--model", model, "--output_format", "all",
               "--output_dir", str(tmp), "--task", "transcribe", "--verbose", "False"]
        if language:
            cmd += ["--language", language]
        if words:
            cmd += ["--word_timestamps", "True"]
        update(0.15)
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=_TIMEOUT)
        except subprocess.TimeoutExpired as e:
            raise ActionError(f"whisper timed out after {_TIMEOUT:g}s", 504) from e
        if proc.returncode != 0:
            raise ActionError(f"whisper failed: {_tail(proc.stderr or proc.stdout)}", 502)
        update(0.85)
        stem = audio.stem
        sources = {
            "srt": tmp / f"{stem}.srt",
            "vtt": tmp / f"{stem}.vtt",
            "json": tmp / f"{stem}.json",
        }
        for key, path in sources.items():
            if not path.exists():
                fallback = next(iter(tmp.glob(f"*.{key}")), None)
                if fallback:
                    sources[key] = fallback
        missing = [key for key, path in sources.items() if not path.exists()]
        if missing:
            raise ActionError("whisper did not produce " + ", ".join(missing), 502)
        try:
            raw = json.loads(sources["json"].read_text(encoding="utf-8"))
        except Exception as e:
            raise ActionError(f"whisper JSON is unreadable: {e}", 502) from e
        normalized = _normalize(raw if isinstance(raw, dict) else {}, model, language, words)
        srt, vtt, out_json = _out_paths(req)
        _atomic_copy(sources["srt"], srt)
        _atomic_copy(sources["vtt"], vtt)
        out_json.parent.mkdir(parents=True, exist_ok=True)
        tmp_json = out_json.with_name(f".{out_json.name}.{uuid.uuid4().hex[:8]}.part")
        try:
            tmp_json.write_text(json.dumps(normalized, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp_json, out_json)
        finally:
            tmp_json.unlink(missing_ok=True)
        update(1)
        return {
            "srt": str(srt), "vtt": str(vtt), "json": str(out_json),
            "segments": len(normalized["segments"]),
            "words": sum(len(s.get("words") or []) for s in normalized["segments"]),
            "language": normalized["language"], "model": model, "stub": False,
        }


@app.get("/health")
def health() -> dict:
    return {"ok": True, "whisper": _binary(), "ffmpeg": bool(shutil.which("ffmpeg")), "jobs": _JOBS.snapshot()}


@app.post("/jobs", status_code=202)
def start_captions(req: CapReq) -> dict:
    return _JOBS.start(lambda update: _caption_job(req, update), "captions")


@app.get("/jobs/{job_id}")
def captions_job_status(job_id: str) -> dict:
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="unknown captions job")
    return job


@app.post("/generate")
def generate(req: CapReq) -> dict:
    started = _JOBS.start(lambda update: _caption_job(req, update), "captions")
    job = _JOBS.wait(started["jobId"], _SYNC_WAIT)
    if not job:
        raise HTTPException(status_code=404, detail="captions job disappeared")
    if job["status"] == "failed":
        raise HTTPException(status_code=job.get("statusCode") or 500, detail=job["error"] or "captions failed")
    return job["result"]
