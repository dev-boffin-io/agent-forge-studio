"""Render core — ffmpeg only (no MoviePy), importable without FastAPI.

What it fixes compared with the old MoviePy worker:
  * clips are TRIMMED to the planned segment length (a 3-minute stock clip no longer becomes
    3 minutes of video),
  * every clip is scaled to *cover* the target frame and centre-cropped (no stretching, so the
    aspect ratio is always right: 16:9, 9:16, 1:1 or 4:5),
  * the video length follows the voiceover: clips are cycled/looped to fill the audio,
  * the original clip audio is always muted (-an), the voiceover is loudness-normalised, and
    optional background music is looped and side-chain ducked under the voice.
  * much lighter on RAM/CPU than MoviePy, which matters on Termux/proot ARM64.

Requires `ffmpeg` and `ffprobe` on PATH.
"""

from __future__ import annotations

import functools
import json
import math
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

ASPECTS = {"16:9": (16, 9), "9:16": (9, 16), "1:1": (1, 1), "4:5": (4, 5)}
DEFAULT_ASPECT = "16:9"
FPS = int(os.environ.get("YT_RENDER_FPS", "30"))
SEGMENT_SECONDS = float(os.environ.get("YT_RENDER_SEGMENT", "6"))   # b-roll cut length
MIN_SEGMENT = 1.5
PRESET = os.environ.get("YT_RENDER_PRESET", "veryfast")
CRF = os.environ.get("YT_RENDER_CRF", "23")

_ALIASES = {
    "landscape": "16:9", "horizontal": "16:9", "youtube": "16:9", "wide": "16:9",
    "portrait": "9:16", "vertical": "9:16", "shorts": "9:16", "reels": "9:16", "tiktok": "9:16",
    "square": "1:1",
}


class RenderError(Exception):
    def __init__(self, message: str, status: int = 502, returncode: int | None = None):
        super().__init__(message)
        self.status = status
        self.returncode = returncode     # negative = the process was killed by a signal (often OOM)


def parse_aspect(value) -> str:
    """Normalise 'landscape' / 'portrait' / 'shorts' / '16:9' / '9x16' to a key of ASPECTS."""
    raw = str(value or "").strip().lower()
    if raw in _ALIASES:
        return _ALIASES[raw]
    raw = raw.replace("x", ":").replace("/", ":")
    return raw if raw in ASPECTS else DEFAULT_ASPECT


def target_size(aspect: str, short_side: int | None = None) -> tuple[int, int]:
    """(width, height), both even. `short_side` is the shorter edge: 1080 → 1920x1080 / 1080x1920."""
    short = int(short_side or os.environ.get("YT_RENDER_SHORT_SIDE", 1080))
    short = max(240, min(short, 2160))
    aw, ah = ASPECTS[parse_aspect(aspect)]
    if aw >= ah:
        h, w = short, round(short * aw / ah)
    else:
        w, h = short, round(short * ah / aw)
    return w - w % 2, h - h % 2


def _run(cmd: list[str], what: str, timeout: int = 1800) -> None:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError:
        raise RenderError("ffmpeg is not installed (install ffmpeg: apt/pkg install ffmpeg)", 503)
    except subprocess.TimeoutExpired:
        raise RenderError(f"{what} timed out after {timeout}s", 504)
    if p.returncode != 0:
        tail = (p.stderr or "").strip().splitlines()[-4:]
        hint = ""
        if p.returncode < 0:      # SIGKILL from the OOM killer leaves stderr empty
            hint = (f" (killed by signal {-p.returncode}; probably out of memory — "
                    "lower `resolution` or run fewer renders at once)")
        raise RenderError(f"{what} failed (exit {p.returncode}){hint}: {' | '.join(tail)}",
                          returncode=p.returncode)


def probe(path: str | Path) -> dict | None:
    """{duration, width, height} for a playable video file, else None."""
    try:
        p = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height:format=duration", "-of", "json", str(path)],
            capture_output=True, text=True, timeout=30,
        )
        if p.returncode != 0:
            return None
        data = json.loads(p.stdout or "{}")
        stream = (data.get("streams") or [{}])[0]
        if not stream.get("width"):
            return None
        try:
            duration = float((data.get("format") or {}).get("duration"))
        except (TypeError, ValueError):
            duration = 0.0
        return {"duration": duration, "width": int(stream["width"]), "height": int(stream["height"])}
    except FileNotFoundError:
        raise RenderError("ffprobe is not installed (install ffmpeg)", 503)
    except Exception:
        return None


def probe_audio_duration(path: str | Path) -> float:
    try:
        p = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, text=True, timeout=30,
        )
        return float(p.stdout.strip()) if p.returncode == 0 else 0.0
    except Exception:
        return 0.0


def _loops(real: float, base: float) -> bool:
    """Loop the source when it is shorter than the cut — or when its length is unknown.

    An unknown length (ffprobe gave no duration, common for some webm/gif) used to be treated as
    "long enough"; a short clip then silently ended early and the video came out shorter than the
    voiceover. Looping is harmless when the clip is long enough because `-frames:v` bounds the cut."""
    return (not real) or real < base + 0.05


def _cuts_for_weight(c: dict, target: float, seg: float = SEGMENT_SECONDS) -> list[dict]:
    """Split one scene's target duration into cuts of about `seg` seconds, advancing through the clip."""
    seg = max(float(seg), MIN_SEGMENT)
    real = c.get("duration") or 0
    n = max(1, round(target / seg))
    while n > 1 and target / n < MIN_SEGMENT:
        n -= 1
    base = target / n
    cuts = []
    off = 0.0
    for _ in range(n):
        if real and off + base > real:
            off = 0.0
        cuts.append({"file": c["file"], "start": round(off, 3), "dur": base, "loop": _loops(real, base)})
        off += base
    return cuts


def plan_segments(clips: list[dict], total: float | None, seg: float = SEGMENT_SECONDS) -> list[dict]:
    """Turn the available clips into an ordered list of cuts.

    clips: [{"file", "duration" (real clip length, 0 if unknown), "want" (planned seconds or None)}]
    total: audio length. With audio and scene weights, each clip gets its proportional share so
           the b-roll follows the narration. A clip without a weight gets the average of the others
           (previously ONE missing weight silently disabled all weights). Without any weight, clips
           are cycled evenly. Without audio each clip is used once for its planned length.
    Returns [{"file", "start" (offset inside the clip), "dur", "loop"}].
    """
    if not clips:
        return []
    if not total or total <= 0:
        out = []
        for c in clips:
            real = c.get("duration") or 0
            dur = c.get("want") or min(real or seg * 2, seg * 2)
            if real:
                dur = min(dur, real)
            out.append({"file": c["file"], "start": 0.0, "dur": max(dur, MIN_SEGMENT), "loop": False})
        return out

    wants = [float(c.get("want") or 0) for c in clips]
    known = [w for w in wants if w > 0]
    if known:
        fill = sum(known) / len(known)
        wants = [w if w > 0 else fill for w in wants]
        wanted_total = sum(wants)
        cuts: list[dict] = []
        for c, want in zip(clips, wants):
            cuts.extend(_cuts_for_weight(c, total * (want / wanted_total), seg))
        made = sum(c["dur"] for c in cuts)
        if cuts and abs(made - total) > 0.001:
            cuts[-1]["dur"] += total - made
        return cuts

    n = max(1, round(total / seg))
    base = total / n
    used: dict[int, float] = {}
    cuts = []
    for k in range(n):
        i = k % len(clips)
        c = clips[i]
        real = c.get("duration") or 0
        off = used.get(i, 0.0)
        if real and off + base > real:      # ran out of footage in this clip → restart it
            off = 0.0
        cuts.append({"file": c["file"], "start": round(off, 3), "dur": base, "loop": _loops(real, base)})
        used[i] = off + base
    return cuts


@functools.lru_cache(maxsize=1)
def _amix_has_normalize() -> bool:
    """`amix` halves every input by default (normalize=1) — the voice came out ~6 dB quieter than
    the loudnorm target as soon as music was added. `normalize=0` needs ffmpeg >= 4.4."""
    try:
        p = subprocess.run(["ffmpeg", "-hide_banner", "-h", "filter=amix"],
                           capture_output=True, text=True, timeout=10)
        return "normalize" in (p.stdout or "")
    except Exception:
        return False


def build_audio_filter(total: float, *, music: bool = False, duck: bool = True,
                       music_volume: float = 0.12, fade: float = 2.0) -> str:
    """ffmpeg filtergraph: normalise the voice and optionally duck looped music under it."""
    fade = max(0.0, min(float(fade or 0), total / 2.0))
    fade_out = max(0.0, total - fade)
    voice = "[1:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11[voice]"
    if not music:
        return f"{voice};[voice]anull[a]"
    vol = max(0.0, min(float(music_volume), 1.0))
    music_chain = (
        f"[2:a]aresample=48000,volume={vol:.4f},"
        f"afade=t=in:st=0:d={fade:.3f},afade=t=out:st={fade_out:.3f}:d={fade:.3f}[music]"
    )
    mix = "amix=inputs=2:duration=first:dropout_transition=0" + (":normalize=0" if _amix_has_normalize() else "")
    if duck:
        return (
            f"{voice};{music_chain};[voice]asplit=2[voice_main][voice_sc];"
            "[music][voice_sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[ducked];"
            f"[voice_main][ducked]{mix},alimiter=limit=0.98[a]"
        )
    return f"{voice};{music_chain};[voice][music]{mix},alimiter=limit=0.98[a]"


def _assign_frames(cuts: list[dict], total: float | None, fps: int = FPS) -> None:
    """Give every cut an exact frame count from *cumulative* boundaries.

    Encoding each cut with `-t <seconds>` rounds every segment on its own; over 60-100 segments the
    error piles up and the video ends a second or more before the voiceover. Cumulative rounding
    keeps the total within one frame, and the last boundary is rounded UP so the video is never
    shorter than the audio."""
    cum, prev = 0.0, 0
    for i, cut in enumerate(cuts):
        cum += cut["dur"]
        end = math.ceil(cum * fps - 1e-6) if i == len(cuts) - 1 else round(cum * fps)
        cut["frames"] = max(1, end - prev)
        prev = end


def _encode_segment(cut: dict, w: int, h: int, out: Path) -> None:
    frames = cut.get("frames") or max(1, round(cut["dur"] * FPS))
    # tpad clones the last frame if a source still runs dry, so the cut always reaches `frames`.
    vf = (f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},"
          f"setsar=1,fps={FPS},tpad=stop=-1:stop_mode=clone,format=yuv420p")
    cmd = ["ffmpeg", "-y", "-v", "error"]
    if cut["loop"]:
        cmd += ["-stream_loop", "-1"]
    cmd += ["-ss", f"{cut['start']:.3f}", "-i", cut["file"], "-frames:v", str(frames),
            "-an", "-vf", vf, "-c:v", "libx264", "-preset", PRESET, "-crf", CRF,
            "-pix_fmt", "yuv420p", str(out)]
    _run(cmd, f"encoding {Path(cut['file']).name}", timeout=900)


def _settled(path: Path, tries: int = 8, delay: float = 0.25) -> None:
    """Wait until a file stops growing — the TTS step may still be flushing the mp3."""
    last = -1
    for _ in range(tries):
        size = path.stat().st_size
        if size == last:
            return
        last = size
        time.sleep(delay)


def _check_audio(audio: str | None) -> float | None:
    """Voiceover length, or None when no audio was requested.

    A requested-but-missing / unreadable voiceover used to be ignored, producing a SILENT video
    with a 200 response. That is a request error, so fail loudly."""
    if not audio:
        return None
    p = Path(audio)
    if not p.is_file():
        raise RenderError(f"audio file not found: {audio}", 400)
    _settled(p)
    dur = probe_audio_duration(p)
    if dur <= 0:
        raise RenderError(f"audio file is empty or unreadable (still being written?): {audio}", 422)
    return dur


def render(shots: list[dict], audio: str | None, out: str | Path,
           aspect: str | None = None, short_side: int | None = None,
           music: str | None = None, music_volume: float = 0.12,
           duck_music: bool = True, fade_seconds: float = 2.0) -> dict:
    """Build the final MP4. `shots` is [{"file", "start", "end"}] (timeline hints)."""
    aspect = parse_aspect(aspect)
    w, h = target_size(aspect, short_side)
    warnings: list[str] = []

    clips, skipped, missing = [], [], []
    for s in shots or []:
        f = s.get("file")
        if not f:
            continue
        if not Path(f).exists():
            missing.append(f)
            continue
        info = probe(f)
        if not info:
            skipped.append(f)
            continue
        want = None
        if s.get("end") is not None and s.get("start") is not None:
            want = max(0.0, float(s["end"]) - float(s["start"])) or None
        clips.append({"file": f, "duration": info["duration"], "want": want})
    if missing:
        warnings.append(f"{len(missing)} shot file(s) not found and left out")
    if skipped:
        warnings.append(f"{len(skipped)} shot file(s) unreadable and left out")
    if not clips:
        raise RenderError("no playable shot files were provided", 400)

    total = _check_audio(audio)
    cuts = plan_segments(clips, total)
    _assign_frames(cuts, total)

    music_file = None
    if music:
        if Path(music).is_file():
            music_file = music
        else:
            warnings.append(f"music file not found, rendered without music: {music}")

    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    # Render to a private temp name and rename at the end: a crash, a timeout or a second request
    # can no longer leave (or serve) a half-written video at `out`.
    part = out.with_name(f".{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix or '.mp4'}")
    used_music = bool(music_file) and bool(total)
    used_duck = used_music and duck_music
    try:
        with tempfile.TemporaryDirectory(prefix="ytforge-render-") as tmp:
            tmpd = Path(tmp)
            parts = []
            for i, cut in enumerate(cuts):
                seg_path = tmpd / f"seg{i:04d}.mp4"
                _encode_segment(cut, w, h, seg_path)
                parts.append(seg_path)
            listing = tmpd / "list.txt"
            listing.write_text("".join(
                f"file '{str(p).replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'\n" for p in parts))
            silent = tmpd / "video.mp4"
            _run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(listing),
                  "-c", "copy", str(silent)], "joining segments")
            if total:
                def attach_audio(duck: bool) -> None:
                    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(silent), "-i", str(audio)]
                    if music_file:
                        cmd += ["-stream_loop", "-1", "-i", str(music_file)]
                    cmd += ["-filter_complex", build_audio_filter(
                                total, music=bool(music_file), duck=duck,
                                music_volume=music_volume, fade=fade_seconds),
                            "-map", "0:v:0", "-map", "[a]", "-c:v", "copy",
                            "-c:a", "aac", "-b:a", "192k", "-t", f"{total:.3f}",
                            "-movflags", "+faststart", str(part)]
                    _run(cmd, "adding the voiceover" + (" and music" if music_file else ""))
                try:
                    attach_audio(used_duck)
                except RenderError as e:
                    # some old ffmpeg builds lack sidechaincompress — retry without ducking, but
                    # never for a killed process (that would just burn the same memory twice)
                    if not used_duck or (e.returncode is not None and e.returncode < 0):
                        raise
                    used_duck = False
                    warnings.append("ffmpeg could not duck the music; mixed it without ducking")
                    attach_audio(False)
            else:
                _run(["ffmpeg", "-y", "-v", "error", "-i", str(silent), "-c", "copy",
                      "-movflags", "+faststart", str(part)], "finalising the video")
        if not part.exists() or part.stat().st_size == 0:
            raise RenderError("render produced no file")
        os.replace(part, out)
    finally:
        part.unlink(missing_ok=True)

    final = probe(out) or {}
    return {
        "video": str(out), "duration": round(final.get("duration") or total or 0, 3),
        "aspect": aspect, "width": w, "height": h, "segments": len(cuts),
        "skipped": skipped, "missing": missing, "warnings": warnings,
        "music": str(music_file) if used_music else None,
        "musicDucked": used_duck,
        "originalAudioMuted": True, "stub": False,
    }
