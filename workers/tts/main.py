"""TTS worker — real voiceover synthesis via edge-tts.

Runs as a tiny FastAPI service so the Node app stays zero-runtime-dependency and the
heavy audio stack lives in its own Python environment. Start it with:

    pip install -r requirements.txt
    uvicorn main:app --host 127.0.0.1 --port 8101

Endpoints:
    GET  /health   -> {"ok": true, "edgeTts": <bool>, "ffmpeg": <bool>}
    POST /synth    -> {"text", "lang"?: "bn", "voice"?: "...", "rate"?: "-4%",
                       "pitch"?: "+0Hz", "volume"?: "+0%", "out"?: "<abs .mp3>"}
                      The language of every sentence is detected from its script and spoken with a
                      native voice (Bengali, Hindi, Arabic, Japanese, ... and mixed text). `lang` is only
                      needed to pick the language of Latin-script text (es, fr, de...). Returns
                      {"audio": "<abs path>", "duration": <seconds>, "segments": [...],
                       "prosody": {...}, "cached": <bool>, "stub": false}

The output path defaults to <YT_TTS_OUT_DIR or a temp dir>/<sha1(text)>.mp3 so repeated
requests for the same text are served from the cache. Pass an explicit "out" to control the location.
The file only ever appears at its final path once it is complete (written aside, then renamed), so a
reader — the render worker — can never open a half-written mp3.

Tuning (env): YT_TTS_PARALLEL (chunks synthesised at once, default 3), YT_TTS_RETRIES (default 3),
YT_TTS_TIMEOUT (seconds per attempt, default 90).
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import random
import re
import shutil
import subprocess
import tempfile
import uuid
import weakref
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

import langvoice

app = FastAPI(title="youtube-forge tts worker")

_PARALLEL = max(1, int(os.environ.get("YT_TTS_PARALLEL", "3")))
_RETRIES = max(1, int(os.environ.get("YT_TTS_RETRIES", "3")))
_TIMEOUT = float(os.environ.get("YT_TTS_TIMEOUT", "90"))
_RATE_RE = re.compile(r"^[+-]\d{1,3}%$")
_PITCH_RE = re.compile(r"^[+-]\d{1,3}Hz$")
# one lock per output file: two identical requests share one synthesis instead of racing on the file
_locks: "weakref.WeakValueDictionary[str, asyncio.Lock]" = weakref.WeakValueDictionary()


class TTSReq(BaseModel):
    text: str
    voice: str | None = None  # optional; "auto"/omitted = pick a native voice per language
    lang: str | None = None   # optional hint for Latin-script text, e.g. "es"
    rate: str | None = None   # edge-tts prosody, e.g. "-4%" (default YT_TTS_RATE or -4%)
    pitch: str | None = None  # e.g. "+0Hz" (default YT_TTS_PITCH or +0Hz)
    volume: str | None = None # e.g. "+0%" (default YT_TTS_VOLUME or +0%)
    out: str | None = None    # absolute path for the .mp3; omit to use the cache dir


def _prosody(req: TTSReq) -> dict:
    p = {
        "rate": req.rate or os.environ.get("YT_TTS_RATE", "-4%"),
        "pitch": req.pitch or os.environ.get("YT_TTS_PITCH", "+0Hz"),
        "volume": req.volume or os.environ.get("YT_TTS_VOLUME", "+0%"),
    }
    # edge-tts rejects anything else with a bare ValueError — report it as the request error it is
    for key, rx, example in (("rate", _RATE_RE, "-4%"), ("volume", _RATE_RE, "+0%"), ("pitch", _PITCH_RE, "+0Hz")):
        if not rx.match(p[key]):
            raise HTTPException(status_code=422, detail=f"invalid {key} {p[key]!r} (expected like {example!r})")
    return p


def _out_dir() -> Path:
    d = Path(os.environ.get("YT_TTS_OUT_DIR", os.path.join(tempfile.gettempdir(), "ytforge-tts")))
    d.mkdir(parents=True, exist_ok=True)
    return d


def _target_path(req: TTSReq, prosody: dict) -> Path:
    if req.out:
        p = Path(req.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        return p
    key = (f"{req.voice or 'auto'}\x00{req.lang or ''}\x00{prosody['rate']}\x00{prosody['pitch']}"
           f"\x00{prosody['volume']}\x00{req.text}").encode()
    return _out_dir() / f"{hashlib.sha1(key).hexdigest()[:16]}.mp3"


def _probe_duration(path: Path) -> float | None:
    try:
        proc = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, text=True, timeout=15,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return round(float(proc.stdout.strip()), 3)
    except Exception:  # ffprobe missing or failed
        pass
    return None


def _duration_seconds(path: Path) -> float:
    """Duration via ffprobe when available; otherwise estimate from the MP3 size/bitrate
    (edge-tts writes 24 kHz mono MP3 at 48 kbps, so bytes*8/48000 is a close estimate)."""
    d = _probe_duration(path)
    if d is not None:
        return d
    try:
        return round(path.stat().st_size * 8 / 48000.0, 3)
    except Exception:
        return 0.0


def _valid_audio(path: Path) -> bool:
    """A cache hit must be a complete, decodable file — not a leftover of a crashed run."""
    try:
        if not path.is_file() or path.stat().st_size == 0:
            return False
    except OSError:
        return False
    if shutil.which("ffprobe"):
        return bool(_probe_duration(path))
    return True


def merge_mp3(parts: list[Path], target: Path) -> str | None:
    """Join the per-language MP3 chunks into `target`, atomically. Returns a warning or None."""
    staged = target.with_name(f".{target.stem}.{uuid.uuid4().hex[:8]}.part.mp3")
    warning = None
    try:
        if len(parts) == 1:
            shutil.copyfile(parts[0], staged)
        else:
            merged = False
            if shutil.which("ffmpeg"):
                listing = parts[0].parent / "concat.txt"      # in the temp dir, not next to the output
                listing.write_text("".join(
                    f"file '{str(p).replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'\n" for p in parts))
                try:
                    proc = subprocess.run(
                        ["ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(listing),
                         "-c:a", "libmp3lame", "-ar", "24000", "-ac", "1", "-b:a", "48k", str(staged)],
                        capture_output=True, text=True, timeout=600,
                    )
                    merged = proc.returncode == 0 and staged.exists() and staged.stat().st_size > 0
                    if not merged:
                        tail = (proc.stderr or "").strip().splitlines()[-1:] or ["no output"]
                        warning = f"ffmpeg could not merge the chunks ({tail[0]}); joined them without re-encoding"
                except subprocess.TimeoutExpired:
                    warning = "ffmpeg merge timed out; joined the chunks without re-encoding"
                finally:
                    listing.unlink(missing_ok=True)
            if not merged:
                with open(staged, "wb") as out:          # MP3 frames can simply be concatenated
                    for p in parts:
                        out.write(p.read_bytes())
        if not staged.exists() or staged.stat().st_size == 0:
            raise HTTPException(status_code=502, detail="edge-tts produced no audio")
        os.replace(staged, target)
    finally:
        staged.unlink(missing_ok=True)
    return warning


async def _synth_chunk(edge_tts, chunk: dict, voice: str, prosody: dict, part: Path, sem: asyncio.Semaphore) -> None:
    """One edge-tts request with a timeout and retries.

    edge-tts talks to a Microsoft websocket; timeouts, dropped sockets and 'no audio received' happen
    now and then. Without retries each of those failed the whole voiceover ("sometimes it breaks")."""
    last: BaseException | None = None
    async with sem:
        for attempt in range(1, _RETRIES + 1):
            try:
                await asyncio.wait_for(edge_tts.Communicate(chunk["text"], voice, **prosody).save(str(part)), _TIMEOUT)
                if part.exists() and part.stat().st_size > 0:
                    return
                last = RuntimeError("empty audio file")
            except ValueError as e:                     # bad voice/prosody: retrying cannot help
                raise HTTPException(status_code=422, detail=f"edge-tts rejected {voice}: {e}")
            except Exception as e:                      # timeout, websocket, NoAudioReceived, ...
                last = e
            part.unlink(missing_ok=True)
            if attempt < _RETRIES:
                await asyncio.sleep(min(8.0, 1.5 ** attempt) + random.random() * 0.5)
    raise HTTPException(
        status_code=502,
        detail=f"edge-tts failed for {chunk['lang']} text with {voice} after {_RETRIES} attempts: "
               f"{type(last).__name__}: {last}".rstrip(": "),
    )


@app.get("/health")
def health() -> dict:
    try:
        import edge_tts  # noqa: F401
        have_edge = True
    except ImportError:
        have_edge = False
    return {"ok": True, "edgeTts": have_edge, "ffmpeg": bool(shutil.which("ffmpeg"))}


@app.get("/voices")
def voices() -> dict:
    """The built-in native voice per language (overridable with YT_TTS_VOICES / YT_TTS_VOICE)."""
    return {"voices": langvoice.VOICES}


@app.post("/synth")
async def synth(req: TTSReq) -> dict:
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    chunks = langvoice.plan(text, req.lang)
    if not chunks:
        raise HTTPException(status_code=400, detail="text has nothing speakable (only punctuation?)")

    try:
        import edge_tts
    except ImportError as e:  # pragma: no cover - depends on the worker env
        raise HTTPException(status_code=503, detail=f"edge-tts is not installed: {e}")

    prosody = _prosody(req)
    target = _target_path(req, prosody)
    warnings: list[str] = []
    segments: list[dict] = []
    voices_for: list[str] = []
    for chunk in chunks:                                # deterministic, so also valid for cache hits
        voice, warn = langvoice.voice_for(chunk["lang"], req.voice)
        if warn and warn not in warnings:
            warnings.append(warn)
        voices_for.append(voice)
        segments.append({"lang": chunk["lang"], "voice": voice, "chars": len(chunk["text"])})

    key = str(target)
    lock = _locks.get(key) or _locks.setdefault(key, asyncio.Lock())
    async with lock:
        cached = not req.out and await asyncio.to_thread(_valid_audio, target)
        if not cached:
            tmp = Path(tempfile.mkdtemp(prefix="ytforge-tts-"))
            try:
                sem = asyncio.Semaphore(_PARALLEL)
                parts = [tmp / f"part{i:04d}.mp3" for i in range(len(chunks))]
                results = await asyncio.gather(
                    *(_synth_chunk(edge_tts, c, v, prosody, p, sem) for c, v, p in zip(chunks, voices_for, parts)),
                    return_exceptions=True,
                )
                for r in results:                       # all tasks are finished before the temp dir goes
                    if isinstance(r, BaseException):
                        raise r
                merge_warning = await asyncio.to_thread(merge_mp3, parts, target)
                if merge_warning:
                    warnings.append(merge_warning)
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        duration = await asyncio.to_thread(_duration_seconds, target)    # ffprobe must not block the loop

    if not target.exists() or target.stat().st_size == 0:
        raise HTTPException(status_code=502, detail="edge-tts produced no audio")
    out = {"audio": str(target), "duration": duration, "segments": segments, "prosody": prosody,
           "cached": bool(cached), "stub": False}
    if warnings:
        out["warnings"] = warnings
    return out
