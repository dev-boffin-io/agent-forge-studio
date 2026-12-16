"""TTS worker — real voiceover synthesis: Kokoro (offline) and edge-tts (online), see engines.py.

Runs as a tiny FastAPI service so the Node app stays zero-runtime-dependency and the
heavy audio stack lives in its own Python environment. Start it with:

    From the repository root:
    pip install -r workers/requirements.txt
    cd workers/tts
    uvicorn main:app --host 127.0.0.1 --port 8101

Endpoints:
    GET  /health   -> {"ok": true, "edgeTts": <bool>, "ffmpeg": <bool>, "engine": "auto", "engines": {...}, "routing": {"en": "kokoro", "bn": "edge", ...}}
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

Expressive voices (all optional on /synth, so old requests behave exactly as before):
    "gender": "male|female", "age": "child|young|adult|elder", "emotion": "happy|sad|angry|scared|whisper|...",
    "intensity": 0..2, "semitones": -8..9, "expressive": true (guess an emotion per sentence), and inline
    markup in the text: "[sad] ... [happy:0.6] ... [pause:0.8]".
    POST /dialogue  -> several speakers in one file: {"lines": [{"speaker", "text", "emotion"?, ...}],
                       "cast": {"dadu": {"gender": "male", "age": "elder"}}, "music": "auto"|{"mood","volume"}}
                       Returns {"audio", "duration", "lines": [{start, end, ...}], "music"?, "mix"?}.
    POST /music     -> {"mood": "sad", "seconds": 30} or {"sections": [{"mood","seconds"}]}: original background
                       music generated locally (no files, no API key).

Engines (env YT_TTS_ENGINE = auto | kokoro | edge, or "engine" in a request): `auto` (default) speaks the languages Kokoro
covers (en, es, fr, hi, it, ja, pt, zh) offline when it is installed, and everything else (Bengali ...) with edge-tts; a chunk
falls back to the other engine when one fails. `kokoro` never touches the network. `edge` is the old behaviour.
Kokoro files: YT_TTS_MODELS (default ~/.cache/ytforge/kokoro) with kokoro-v1.0.onnx + voices-v1.0.bin (python fetch_kokoro.py).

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

import engines
import langvoice
import musicgen
import voicecast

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
    gender: str | None = None     # male | female (picks a matching neural voice, pitch-shifts when none exists)
    age: str | None = None        # child | young | adult | elder
    emotion: str | None = None    # happy, sad, angry, scared, whisper, ... (see GET /voices)
    intensity: float | None = None  # 0..2, how strongly the emotion is played (default 1)
    semitones: float | None = None  # extra pitch shift for a custom character voice
    expressive: bool | None = None  # guess an emotion for every sentence from its words and punctuation
    music: dict | str | bool | None = None  # also write background music (see /dialogue)
    engine: str | None = None     # auto | kokoro | edge (default YT_TTS_ENGINE or auto)


class LineReq(BaseModel):
    text: str
    speaker: str | None = None
    emotion: str | None = None
    intensity: float | None = None
    gender: str | None = None
    age: str | None = None
    voice: str | None = None
    lang: str | None = None
    rate: str | None = None
    pitch: str | None = None
    volume: str | None = None
    semitones: float | None = None
    pause: float | None = None    # seconds of silence after this line (default `gap`)
    engine: str | None = None


class DialogueReq(BaseModel):
    lines: list[LineReq]
    cast: dict[str, dict] | None = None   # speaker -> {gender, age, voice, emotion, intensity, lang, rate, pitch, volume, semitones}
    lang: str | None = None
    expressive: bool | None = None
    gap: float | None = None              # silence between speakers, seconds (default 0.3)
    music: dict | str | bool | None = None  # true/"auto"/"sad"/{mood, volume, duck, sections}
    out: str | None = None
    engine: str | None = None             # auto | kokoro | edge


class MusicReq(BaseModel):
    mood: str | None = None
    text: str | None = None               # a script or idea: the mood is guessed from its words
    seconds: float | None = None          # default 30
    sections: list[dict] | None = None    # [{mood, seconds}] crossfaded one after another
    seed: int | None = None
    bpm: float | None = None
    crossfade: float | None = None
    out: str | None = None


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


def _target_path(req: TTSReq, prosody: dict, plan: str = "") -> Path:
    if req.out:
        p = Path(req.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        return p
    key = (f"{req.voice or 'auto'}\x00{req.lang or ''}\x00{prosody['rate']}\x00{prosody['pitch']}"
           f"\x00{prosody['volume']}\x00{plan}\x00{req.text}").encode()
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


_router = engines.Router(engines.EdgeEngine(retries=lambda: _RETRIES, timeout=lambda: _TIMEOUT), engines.KokoroEngine())


def _http(e: engines.SynthError) -> HTTPException:
    return HTTPException(status_code=e.status, detail=str(e))


def _chain(lang: str, *, explicit: str | None, mode: str | None, gender: str | None = None, variant: int = 0,
           edge_voice: str | None = None, edge_default: str | None = None) -> list:
    """The engines to try for one chunk, best first (see engines.Router.chain)."""
    try:
        return _router.chain(lang, explicit=explicit, mode=mode, gender=gender, variant=variant,
                             edge_voice=edge_voice, edge_default=edge_default)
    except engines.SynthError as e:
        raise _http(e)


async def _synth_routed(chain: list, chunk: dict, prosody: dict, part: Path, sem: asyncio.Semaphore, warnings: list) -> dict:
    """Synthesise one chunk with the first engine of `chain` that works -> {"engine", "voice"}."""
    try:
        return await _router.synth(chain, chunk, prosody, part, sem, warnings)
    except engines.SynthError as e:
        raise _http(e)


@app.get("/health")
def health() -> dict:
    out = {"ok": True, "edgeTts": _router.edge.installed(), "ffmpeg": bool(shutil.which("ffmpeg"))}
    out.update(_router.describe())
    return out


@app.get("/voices")
def voices() -> dict:
    """The built-in native voice per language (overridable with YT_TTS_VOICES / YT_TTS_VOICE)."""
    return {"voices": langvoice.VOICES, "byGender": voicecast.VOICE_TABLE,
            "emotions": sorted(voicecast.EMOTIONS), "ages": ["child", "young", "adult", "elder"],
            "moods": sorted(musicgen.MOODS), "engine": engines.normalize_mode(None), "kokoroVoices": engines.KOKORO_BY_GENDER,
            "routing": _router.routing()}


@app.post("/synth")
async def synth(req: TTSReq) -> dict:
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    if _wants_profile(req):
        return await _synth_expressive(req, text)
    chunks = langvoice.plan(text, req.lang)
    if not chunks:
        raise HTTPException(status_code=400, detail="text has nothing speakable (only punctuation?)")

    mode = engines.normalize_mode(req.engine)
    prosody = _prosody(req)
    warnings: list[str] = []
    segments: list[dict] = []
    chains: list[list] = []
    edge_explicit = None if _router.kokoro.owns_voice(req.voice) else req.voice
    for chunk in chunks:                                # deterministic, so also valid for cache hits
        voice, warn = langvoice.voice_for(chunk["lang"], edge_explicit)
        if warn and warn not in warnings:
            warnings.append(warn)
        default, _ = langvoice.voice_for(chunk["lang"], None)
        chain = _chain(chunk["lang"], explicit=req.voice, mode=mode, edge_voice=voice, edge_default=default)
        chains.append(chain)
        segments.append({"lang": chunk["lang"], "voice": chain[0][1], "engine": chain[0][0].name, "chars": len(chunk["text"])})

    plan = "|".join(f"{c[0][0].name}:{c[0][1]}" for c in chains)
    target = _target_path(req, prosody, plan)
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
                    *(_synth_routed(ch, c, prosody, p, sem, warnings) for ch, c, p in zip(chains, chunks, parts)),
                    return_exceptions=True,
                )
                for r in results:                       # all tasks are finished before the temp dir goes
                    if isinstance(r, BaseException):
                        raise r
                for seg, used in zip(segments, results):    # report what really spoke (a fallback may have taken over)
                    seg["voice"], seg["engine"] = used["voice"], used["engine"]
                merge_warning = await asyncio.to_thread(merge_mp3, parts, target)
                if merge_warning:
                    warnings.append(merge_warning)
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        duration = await asyncio.to_thread(_duration_seconds, target)    # ffprobe must not block the loop

    if not target.exists() or target.stat().st_size == 0:
        raise HTTPException(status_code=502, detail="the speech engines produced no audio")
    out = {"audio": str(target), "duration": duration, "segments": segments, "prosody": prosody,
           "engine": mode, "engines": sorted({s["engine"] for s in segments}), "cached": bool(cached), "stub": False}
    if warnings:
        out["warnings"] = warnings
    return out


# ============================================================================================ expressive voices
def _wants_profile(req: TTSReq) -> bool:
    if any([req.gender, req.age, req.emotion, req.expressive, req.semitones, req.music]):
        return True
    return any(seg["emotion"] or seg["pause"] for seg in voicecast.parse_markup(req.text or ""))


def _voice_info(voice: str) -> tuple[str | None, bool]:
    """(gender, is_child) of a voice that is in our table, else (None, False)."""
    for table in voicecast.VOICE_TABLE.values():
        for gender, names in table.items():
            if voice in names:
                return ("female" if gender == "child" else gender), gender == "child"
    return None, False


def _apply_af(path: Path, af: str) -> str | None:
    """Run the effect chain over an mp3 in place. Returns a warning when it could not be applied."""
    if not af:
        return None
    if not shutil.which("ffmpeg"):
        return "ffmpeg is missing, so age / emotion audio effects were skipped"
    staged = path.with_name(f".{path.stem}.fx.{uuid.uuid4().hex[:6]}.mp3")
    try:
        proc = subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", str(path), "-af", af, "-ar", "24000", "-ac", "1",
                               "-c:a", "libmp3lame", "-b:a", "48k", str(staged)], capture_output=True, text=True, timeout=300)
        if proc.returncode != 0 or not staged.exists() or staged.stat().st_size == 0:
            tail = (proc.stderr or "").strip().splitlines()[-1:] or ["no output"]
            return f"voice effects skipped ({tail[0]})"
        os.replace(staged, path)
        return None
    except subprocess.TimeoutExpired:
        return "voice effects timed out and were skipped"
    finally:
        staged.unlink(missing_ok=True)


def _silence(path: Path, seconds: float) -> None:
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono", "-t", f"{seconds:.3f}",
                    "-c:a", "libmp3lame", "-b:a", "48k", str(path)], capture_output=True, check=True, timeout=60)


def _kokoro_pitch_fx(prosody: dict, fx: dict) -> tuple[dict, dict]:
    """Kokoro has no pitch prosody: turn the requested pitch offset (Hz around ~160 Hz) into an ffmpeg semitone shift."""
    import math
    mt = re.match(r"^([+-]?\d{1,3})Hz$", str(prosody.get("pitch") or "+0Hz"))
    hz = int(mt.group(1)) if mt else 0
    if not hz:
        return prosody, fx
    fx = dict(fx)
    fx["semitones"] = float(fx.get("semitones") or 0.0) + 12.0 * math.log2(max(40.0, 160.0 + hz) / 160.0)
    return {**prosody, "pitch": "+0Hz"}, fx


async def _render_segment(spec: dict, tmp: Path, tag: str, sem, warnings: list) -> dict:
    chunks = langvoice.plan(spec["text"], spec.get("lang"))
    if not chunks:
        return {}
    gender, age = voicecast.norm_gender(spec.get("gender")), voicecast.norm_age(spec.get("age"))
    emotion = voicecast.norm_emotion(spec.get("emotion"))
    mode = engines.normalize_mode(spec.get("engine"))
    base = {"rate": spec.get("rate") or os.environ.get("YT_TTS_RATE", "-4%"),
            "pitch": spec.get("pitch") or os.environ.get("YT_TTS_PITCH", "+0Hz"),
            "volume": spec.get("volume") or os.environ.get("YT_TTS_VOLUME", "+0%")}
    explicit = spec.get("voice") if (spec.get("voice") and str(spec["voice"]).lower() != "auto") else None
    kokoro_voice = bool(explicit and _router.kokoro.owns_voice(explicit))
    parts: list[Path] = []
    used: list[dict] = []
    prosody_used: dict = {}
    for j, chunk in enumerate(chunks):
        default, _ = langvoice.voice_for(chunk["lang"], None)
        if explicit and not kokoro_voice:
            voice, warn = langvoice.voice_for(chunk["lang"], explicit)
            vgender, child = _voice_info(voice)
        else:
            voice, vgender, child, warn = voicecast.pick_voice(chunk["lang"], gender, age, default, spec.get("variant", 0))
        if warn and warn not in warnings:
            warnings.append(warn)
        chain = _chain(chunk["lang"], explicit=explicit, mode=mode, gender=gender, variant=int(spec.get("variant", 0) or 0),
                       edge_voice=voice, edge_default=default)
        first_engine, first_voice = chain[0]
        if first_engine.name == "kokoro":                # judge the voice by what will really speak
            vgender, child = ("female" if first_voice[1] == "f" else "male"), False
        prosody, fx = voicecast.shape(base, gender=gender, age=age, emotion=emotion, intensity=spec.get("intensity"),
                                      voice_gender=vgender, child_voice=child, semitones=spec.get("semitones") or 0.0)
        for key, rx, ex in (("rate", _RATE_RE, "-4%"), ("volume", _RATE_RE, "+0%"), ("pitch", _PITCH_RE, "+0Hz")):
            if not rx.match(prosody[key]):
                raise HTTPException(status_code=422, detail=f"invalid {key} {prosody[key]!r} (expected like {ex!r})")
        if first_engine.name == "kokoro":
            prosody, fx = _kokoro_pitch_fx(prosody, fx)
        part = tmp / f"{tag}c{j:03d}.mp3"
        got = await _synth_routed(chain, chunk, prosody, part, sem, warnings)
        w = await asyncio.to_thread(_apply_af, part, voicecast.audio_filter(fx))
        if w and w not in warnings:
            warnings.append(w)
        parts.append(part)
        used.append({"lang": chunk["lang"], "voice": got["voice"], "engine": got["engine"], "chars": len(chunk["text"])})
        prosody_used = prosody
    out = tmp / f"{tag}.mp3"
    mw = await asyncio.to_thread(merge_mp3, parts, out)
    if mw and mw not in warnings:
        warnings.append(mw)
    return {"path": out, "chunks": used, "prosody": prosody_used, "emotion": emotion or "neutral", "age": age, "gender": gender}


def _cast_variants(lines: list[dict], cast: dict) -> dict[str, int]:
    """Two speakers with the same gender and age get different voices of that kind."""
    seen: dict[tuple, list[str]] = {}
    for ln in lines:
        sp = ln.get("speaker") or ""
        prof = {**(cast.get(sp) or {}), **{k: v for k, v in ln.items() if v is not None}}
        key = (voicecast.norm_gender(prof.get("gender")), voicecast.norm_age(prof.get("age")))
        bucket = seen.setdefault(key, [])
        if sp not in bucket:
            bucket.append(sp)
    return {sp: bucket.index(sp) for bucket in seen.values() for sp in bucket}


def _music_plan(timeline: list[dict], total: float, hint: str, default_mood: str | None) -> list[dict]:
    """Follow the story: each line's emotion -> a mood; neutral lines keep the mood around them."""
    fallback = musicgen.resolve_mood(default_mood, hint)
    moods = [voicecast.EMOTION_TO_MOOD.get(t["emotion"]) for t in timeline]
    cur = next((m for m in moods if m), fallback)
    plan: list[dict] = []
    for t, m in zip(timeline, moods):
        cur = m or cur
        if plan and plan[-1]["mood"] == cur:
            plan[-1]["end"] = t["end"]
        else:
            plan.append({"mood": cur, "start": t["start"], "end": t["end"]})
    if not plan:
        return [{"mood": fallback, "seconds": total + 3.0}]
    plan[0]["start"] = 0.0
    plan[-1]["end"] = total + 3.0
    out = []
    for i, s in enumerate(plan):
        nxt = plan[i + 1]["start"] if i + 1 < len(plan) else s["end"]
        out.append({"mood": s["mood"], "seconds": round(max(3.0, nxt - s["start"]), 2)})
    return out


async def _dialogue(lines: list[dict], *, lang, expressive: bool, gap: float, cast: dict, target: Path, music, engine: str | None = None) -> dict:
    cast = cast or {}
    variants = _cast_variants(lines, cast)
    specs: list[dict] = []
    for li, ln in enumerate(lines):
        sp = ln.get("speaker") or ""
        prof = {**(cast.get(sp) or {}), **{k: v for k, v in ln.items() if v is not None and k not in ("text", "pause")}}
        for si, seg in enumerate(voicecast.expand(ln["text"], bool(expressive or prof.get("expressive")), langvoice.split_sentences)):
            spec = dict(prof)
            spec.update(text=seg["text"], lang=prof.get("lang") or lang, variant=variants.get(sp, 0), speaker=sp or None, line=li,
                        engine=prof.get("engine") or engine)
            if seg["emotion"]:
                spec["emotion"] = seg["emotion"]
            if seg["intensity"] is not None:
                spec["intensity"] = seg["intensity"]
            spec["pause_after"] = seg["pause"]
            spec["line_pause"] = ln.get("pause")
            specs.append(spec)
    if not specs:
        raise HTTPException(status_code=400, detail="no speakable text in any line")

    tmp = Path(tempfile.mkdtemp(prefix="ytforge-voice-"))
    warnings: list[str] = []
    try:
        sem = asyncio.Semaphore(_PARALLEL)
        results = await asyncio.gather(*(_render_segment(sp, tmp, f"s{i:04d}", sem, warnings) for i, sp in enumerate(specs)),
                                       return_exceptions=True)
        for r in results:
            if isinstance(r, BaseException):
                raise r
        order: list[Path] = []
        timeline: list[dict] = []
        clock = 0.0
        gaps: dict[int, Path] = {}
        for i, (sp, res) in enumerate(zip(specs, results)):
            if not res:
                continue
            dur = await asyncio.to_thread(_duration_seconds, res["path"])
            order.append(res["path"])
            nxt = next((s for s, r2 in zip(specs[i + 1:], results[i + 1:]) if r2), None)
            if nxt is None:
                pause = 0.0
            elif sp.get("pause_after") is not None:
                pause = float(sp["pause_after"])
            elif nxt["line"] != sp["line"]:
                pause = float(sp["line_pause"]) if sp.get("line_pause") is not None else gap
            else:
                pause = 0.12
            timeline.append({"line": sp["line"], "speaker": sp["speaker"], "text": sp["text"], "start": round(clock, 3),
                             "end": round(clock + dur, 3), "emotion": res["emotion"], "intensity": sp.get("intensity"),
                             "gender": res["gender"], "age": res["age"], "voice": res["chunks"][0]["voice"] if res["chunks"] else None,
                             "engine": res["chunks"][0]["engine"] if res["chunks"] else None, "prosody": res["prosody"]})
            clock += dur
            if pause > 0.01:
                ms = int(round(min(pause, 6.0) * 1000))
                if ms not in gaps:
                    gaps[ms] = tmp / f"gap{ms}.mp3"
                    await asyncio.to_thread(_silence, gaps[ms], ms / 1000.0)
                order.append(gaps[ms])
                clock += ms / 1000.0
        if not order:
            raise HTTPException(status_code=400, detail="no speakable text in any line")
        mw = await asyncio.to_thread(merge_mp3, order, target)
        if mw:
            warnings.append(mw)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    total = await asyncio.to_thread(_duration_seconds, target)
    out = {"audio": str(target), "duration": total, "lines": timeline, "warnings": warnings, "stub": False,
           "segments": [{"lang": None, "voice": t["voice"], "engine": t.get("engine"), "chars": len(t["text"])} for t in timeline],
           "engines": sorted({t["engine"] for t in timeline if t.get("engine")})}
    if music:
        out.update(await _make_music(music, timeline, total, target, " ".join(t["text"] for t in timeline)))
    if not out["warnings"]:
        out.pop("warnings")
    return out


async def _make_music(spec, timeline: list[dict], total: float, voice_path: Path, hint: str) -> dict:
    opts: dict = {}
    if isinstance(spec, str) and spec.lower() not in ("auto", "true", "1"):
        opts = {"mood": spec}
    elif isinstance(spec, dict):
        opts = dict(spec)
    mood = opts.get("mood")
    if opts.get("sections"):
        plan = [{"mood": s.get("mood"), "seconds": s.get("seconds")} for s in opts["sections"]]
    elif mood and str(mood).lower() != "auto":
        plan = [{"mood": mood, "seconds": total + 3.0}]
    else:
        plan = _music_plan(timeline, total, hint, None)
    music_path = voice_path.with_name(voice_path.stem + ".music.mp3")
    mix_path = voice_path.with_name(voice_path.stem + ".mix.mp3")
    try:
        info = await asyncio.to_thread(musicgen.generate, music_path, sections=plan, seed=int(opts.get("seed") or 0))
        await asyncio.to_thread(musicgen.mix_under_voice, str(voice_path), str(music_path), str(mix_path),
                                float(opts.get("volume") or 0.16), opts.get("duck") is not False)
    except Exception as e:  # music is a bonus: the voice file is already complete
        return {"musicError": f"background music failed: {str(e)[:200]}"}
    return {"music": {"audio": str(music_path), "mood": info["mood"], "sections": info["sections"], "bpm": info["bpm"]}, "mix": str(mix_path)}


async def _cached_or_build(key_obj, req_out: str | None, build):
    import json
    key = hashlib.sha1(json.dumps(key_obj, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()[:16]
    target = Path(req_out) if req_out else _out_dir() / f"x{key}.mp3"
    target.parent.mkdir(parents=True, exist_ok=True)
    lock = _locks.get(str(target)) or _locks.setdefault(str(target), asyncio.Lock())
    async with lock:
        sidecar = target.with_suffix(".json")
        if not req_out and await asyncio.to_thread(_valid_audio, target) and sidecar.exists():
            try:
                body = json.loads(sidecar.read_text(encoding="utf-8"))
                if Path(body.get("audio", "")).exists():
                    body["cached"] = True
                    return body
            except (OSError, ValueError):
                pass
        body = await build(target)
        body["cached"] = False
        if not req_out:
            try:
                sidecar.write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
            except OSError:
                pass
        return body


async def _synth_expressive(req: TTSReq, text: str) -> dict:
    line = {"text": text, "emotion": req.emotion, "intensity": req.intensity, "gender": req.gender, "age": req.age,
            "voice": req.voice, "lang": req.lang, "rate": req.rate, "pitch": req.pitch, "volume": req.volume, "semitones": req.semitones}
    key = {"line": line, "expressive": bool(req.expressive), "music": req.music, "engine": engines.normalize_mode(req.engine),
           "routing": _router.routing(req.engine)}

    async def build(target: Path) -> dict:
        body = await _dialogue([line], lang=req.lang, expressive=bool(req.expressive), gap=0.3, cast={}, target=target, music=req.music,
                               engine=req.engine)
        body["prosody"] = body["lines"][0]["prosody"] if body["lines"] else {}
        return body
    return await _cached_or_build(key, req.out, build)


@app.post("/dialogue")
async def dialogue(req: DialogueReq) -> dict:
    lines = [ln.model_dump() if hasattr(ln, "model_dump") else ln.dict() for ln in req.lines]
    lines = [ln for ln in lines if (ln.get("text") or "").strip()]
    if not lines:
        raise HTTPException(status_code=400, detail="lines is required")
    if len(lines) > 400:
        raise HTTPException(status_code=413, detail="at most 400 lines per request")
    key = {"lines": lines, "cast": req.cast or {}, "lang": req.lang, "expressive": bool(req.expressive), "gap": req.gap, "music": req.music,
           "engine": engines.normalize_mode(req.engine), "routing": _router.routing(req.engine)}

    async def build(target: Path) -> dict:
        return await _dialogue(lines, lang=req.lang, expressive=bool(req.expressive), gap=float(0.3 if req.gap is None else req.gap),
                               cast=req.cast or {}, target=target, music=req.music, engine=req.engine)
    return await _cached_or_build(key, req.out, build)


@app.post("/music")
async def music(req: MusicReq) -> dict:
    seconds = float(req.seconds or 30)
    if not req.sections and not (3 <= seconds <= 600):
        raise HTTPException(status_code=422, detail="seconds must be between 3 and 600")
    if req.sections:
        if len(req.sections) > 40:
            raise HTTPException(status_code=422, detail="at most 40 sections")
        planned = 0.0
        for sec in req.sections:
            try:
                planned += max(3.0, min(300.0, float(sec.get("seconds") or 10)))
            except (TypeError, ValueError):
                raise HTTPException(status_code=422, detail="each section needs numeric seconds")
        if planned > 600:
            raise HTTPException(status_code=422, detail="sections must add up to at most 600 seconds")
    key = {"mood": req.mood, "text": req.text, "seconds": seconds, "sections": req.sections, "seed": req.seed, "bpm": req.bpm, "cf": req.crossfade}

    async def build(target: Path) -> dict:
        try:
            return await asyncio.to_thread(musicgen.generate, target, mood=req.mood, seconds=seconds, seed=int(req.seed or 0), bpm=req.bpm,
                                           sections=req.sections, text=req.text, crossfade=float(2.0 if req.crossfade is None else req.crossfade))
        except RuntimeError as e:
            raise HTTPException(status_code=503, detail=str(e))
    return await _cached_or_build(key, req.out, build)
