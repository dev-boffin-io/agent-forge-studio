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
import hashlib
import json
import math
import os
import re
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
CACHE_MB = int(os.environ.get("YT_RENDER_CACHE_MB", "2048"))   # encoded-segment cache budget
MIN_CUT = 0.2                                                  # shortest cut a timeline may contain (s)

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


def _run(cmd: list[str], what: str, timeout: int = 1800, cancel=None) -> None:
    """Run ffmpeg. `cancel` is an optional () -> bool polled while the process runs; when it turns
    true the process is killed and RenderError(status=499) is raised."""
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    except FileNotFoundError:
        raise RenderError("ffmpeg is not installed (install ffmpeg: apt/pkg install ffmpeg)", 503)
    deadline = time.monotonic() + timeout
    while True:
        try:
            _, err = proc.communicate(timeout=0.25)
            break
        except subprocess.TimeoutExpired:
            if cancel and cancel():
                proc.kill()
                proc.communicate()
                raise RenderError("cancelled", 499)
            if time.monotonic() > deadline:
                proc.kill()
                proc.communicate()
                raise RenderError(f"{what} timed out after {timeout}s", 504)
    if proc.returncode != 0:
        tail = (err or "").strip().splitlines()[-4:]
        hint = ""
        if proc.returncode < 0:      # SIGKILL from the OOM killer leaves stderr empty
            hint = (f" (killed by signal {-proc.returncode}; probably out of memory — "
                    "lower `resolution` or run fewer renders at once)")
        raise RenderError(f"{what} failed (exit {proc.returncode}){hint}: {' | '.join(tail)}",
                          returncode=proc.returncode)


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


def frame(path: str | Path, at: float = 0.0, width: int = 320) -> bytes:
    src = Path(path)
    if not src.is_file():
        raise RenderError(f"clip not found: {path}", 404)
    width = max(80, min(int(width or 320), 640))
    seeks = [max(0.0, float(at or 0.0))]
    if seeks[0] > 0:
        seeks.append(0.0)
    for seek in seeks:
        try:
            p = subprocess.run(
                ["ffmpeg", "-v", "error", "-ss", f"{seek:.3f}", "-i", str(src),
                 "-frames:v", "1", "-vf", f"scale={width}:-2", "-f", "image2pipe",
                 "-vcodec", "mjpeg", "-q:v", "5", "-"],
                capture_output=True, timeout=30,
            )
        except FileNotFoundError:
            raise RenderError("ffmpeg is not installed (install ffmpeg)", 503)
        except subprocess.TimeoutExpired:
            continue
        if p.returncode == 0 and p.stdout:
            return p.stdout
    raise RenderError(f"could not read a thumbnail from {src.name}", 422)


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


def _encode_segment(cut: dict, w: int, h: int, out: Path, cancel=None) -> None:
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
    _run(cmd, f"encoding {Path(cut['file']).name}", timeout=900, cancel=cancel)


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


# ---------------------------------------------------------------------------------------------
# Encoded-segment cache. A timeline edit (trim one cut, swap one clip) then re-encodes only the cuts
# whose inputs changed; everything else is re-used, which is what makes edit → re-render fast on a
# phone. The key covers every input of the encode (source file identity, offset, frame count, loop,
# frame size, fps, preset, crf), so a stale hit is not possible.
# ---------------------------------------------------------------------------------------------

def _cache_dir() -> Path | None:
    raw = (os.environ.get("YT_RENDER_CACHE") or "").strip()
    if raw.lower() in ("off", "0", "false", "no"):
        return None
    d = Path(raw) if raw else Path(tempfile.gettempdir()) / "ytforge-render-cache"
    try:
        d.mkdir(parents=True, exist_ok=True)
    except OSError:
        return None
    return d


def segment_key(cut: dict, w: int, h: int) -> str:
    f = Path(cut["file"])
    st = f.stat()
    blob = json.dumps([str(f.resolve()), st.st_mtime_ns, st.st_size, round(float(cut["start"]), 3),
                       int(cut["frames"]), bool(cut["loop"]), w, h, FPS, PRESET, CRF, "seg-v1"])
    return hashlib.sha1(blob.encode()).hexdigest()[:24]


def _segment(cut: dict, w: int, h: int, tmpd: Path, index: int, cache: Path | None,
             cancel=None) -> tuple[Path, bool]:
    """Encode one cut (or re-use it from the cache). Returns (path, cache_hit)."""
    if cache is None:
        path = tmpd / f"seg{index:04d}.mp4"
        _encode_segment(cut, w, h, path, cancel)
        return path, False
    path = cache / f"{segment_key(cut, w, h)}.mp4"
    try:
        if path.is_file() and path.stat().st_size > 0:
            os.utime(path, None)          # most-recently-used, so pruning keeps it
            return path, True
    except OSError:
        pass
    part = cache / f".{path.stem}.{uuid.uuid4().hex[:8]}.part.mp4"
    try:
        _encode_segment(cut, w, h, part, cancel)
        os.replace(part, path)
    finally:
        part.unlink(missing_ok=True)
    return path, False


def _prune_cache(cache: Path | None, keep: set[Path], max_bytes: int | None = None,
                 min_age: float = 900.0) -> None:
    """Drop least-recently-used segments beyond the budget. Never touches this render's own
    segments, nor anything younger than `min_age` seconds (a concurrent render may be using it)."""
    if cache is None:
        return
    limit = (CACHE_MB * 1024 * 1024) if max_bytes is None else max_bytes
    try:
        files = []
        now = time.time()
        for f in cache.iterdir():
            try:
                st = f.stat()
            except OSError:
                continue
            if f.name.startswith(".") and now - st.st_mtime > 3600:
                f.unlink(missing_ok=True)          # abandoned .part from a crashed render
                continue
            if f.suffix == ".mp4" and not f.name.startswith("."):
                files.append((st.st_mtime, st.st_size, f))
        total = sum(sz for _, sz, _ in files)
        for mtime, size, f in sorted(files):
            if total <= limit:
                break
            if f in keep or now - mtime < min_age:
                continue
            f.unlink(missing_ok=True)
            total -= size
    except OSError:
        pass


# ---------------------------------------------------------------------------------------------
# Editor media helpers: proxy, thumbnail strip, waveform
# ---------------------------------------------------------------------------------------------

def _media_cache(env_name: str, default_name: str) -> Path | None:
    raw = (os.environ.get(env_name) or os.environ.get("YT_MEDIA_CACHE") or "").strip()
    if raw.lower() in ("off", "0", "false", "no"):
        return None
    d = Path(raw) if raw else Path(tempfile.gettempdir()) / default_name
    try:
        d.mkdir(parents=True, exist_ok=True)
    except OSError:
        return None
    return d


def _source_key(path: Path, extra: list) -> str:
    st = path.stat()
    blob = json.dumps([str(path.resolve()), st.st_mtime_ns, st.st_size, *extra, "media-v1"])
    return hashlib.sha1(blob.encode()).hexdigest()[:24]


def _copy_atomic(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f".{dst.stem}.{uuid.uuid4().hex[:8]}.part{dst.suffix}")
    try:
        shutil.copyfile(src, tmp)
        os.replace(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)


def _cache_copy(cache_path: Path, out: Path) -> None:
    try:
        _copy_atomic(cache_path, out)
    except OSError:
        pass


def _proxy_size(info: dict, short_side: int) -> tuple[int, int]:
    short = max(120, min(int(short_side or 360), 1080))
    w, h = int(info.get("width") or 0), int(info.get("height") or 0)
    if not w or not h:
        return short, short
    if w >= h:
        nw, nh = round(short * w / h), short
    else:
        nw, nh = short, round(short * h / w)
    nw, nh = max(2, nw - nw % 2), max(2, nh - nh % 2)
    return nw, nh


def proxy(path: str | Path, out: str | Path, short_side: int = 360, on_progress=None, cancel=None) -> dict:
    """Create a small H.264 preview proxy (default 360 px on the short edge), cached by source identity."""
    def report(v, stage, detail=""):
        if on_progress:
            on_progress(v, stage, detail)

    src = Path(path)
    if not src.is_file():
        raise RenderError(f"clip not found: {src}", 404)
    info = probe(src)
    if not info:
        raise RenderError(f"unreadable video: {src}", 400)
    w, h = _proxy_size(info, short_side)
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    cache = _media_cache("YT_PROXY_CACHE", "ytforge-proxy-cache")
    cached = False
    cache_path = None
    if cache:
        cache_path = cache / f"{_source_key(src, [w, h, 'proxy'])}.mp4"
        try:
            if cache_path.is_file() and cache_path.stat().st_size > 0:
                _copy_atomic(cache_path, out)
                cached = True
        except OSError:
            cache_path = None
    if not cached:
        report(0.1, "proxy", f"{src.name} -> {w}x{h}")
        part = out.with_name(f".{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix or '.mp4'}")
        try:
            _run(["ffmpeg", "-y", "-v", "error", "-i", str(src),
                  "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
                  "-vf", f"scale={w}:{h}:flags=bicubic",
                  "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
                  "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", str(part)],
                 "creating the proxy", cancel=cancel)
            os.replace(part, out)
        finally:
            part.unlink(missing_ok=True)
        if cache_path:
            try:
                _copy_atomic(out, cache_path)
            except OSError:
                pass
    report(1.0, "done", str(out))
    return {
        "proxy": str(out), "width": w, "height": h, "duration": round(float(info.get("duration") or 0), 3),
        "cached": cached, "source": str(src),
    }


def thumbnail_strip(path: str | Path, out: str | Path, count: int = 10, width: int = 160,
                    columns: int = 5, on_progress=None, cancel=None) -> dict:
    """A contact sheet of evenly-spaced frames (one JPEG, row-major)."""
    def report(v, stage, detail=""):
        if on_progress:
            on_progress(v, stage, detail)

    src = Path(path)
    if not src.is_file():
        raise RenderError(f"clip not found: {src}", 404)
    info = probe(src)
    if not info:
        raise RenderError(f"unreadable video: {src}", 400)
    duration = float(info.get("duration") or 0)
    if duration <= 0:
        raise RenderError("cannot make a thumbnail strip for a clip with no duration", 400)
    count = max(1, min(int(count or 10), 60))
    width = max(64, min(int(width or 160), 640))
    width -= width % 2
    columns = max(1, min(int(columns or 5), 10))
    rows = math.ceil(count / columns)
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    cache = _media_cache("YT_STRIP_CACHE", "ytforge-strip-cache")
    cached = False
    cache_path = None
    if cache:
        cache_path = cache / f"{_source_key(src, [count, width, columns, 'strip'])}.jpg"
        try:
            if cache_path.is_file() and cache_path.stat().st_size > 0:
                _copy_atomic(cache_path, out)
                cached = True
        except OSError:
            cache_path = None
    if not cached:
        report(0.1, "thumbnails", f"{count} frames from {src.name}")
        fps = count / duration
        vf = f"fps={fps:.6f},scale={width}:-2,tile={columns}x{rows}"
        part = out.with_name(f".{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix or '.jpg'}")
        try:
            _run(["ffmpeg", "-y", "-v", "error", "-i", str(src), "-vf", vf,
                  "-frames:v", "1", "-q:v", "3", "-an", str(part)],
                 "creating the thumbnail strip", cancel=cancel)
            os.replace(part, out)
        finally:
            part.unlink(missing_ok=True)
        if cache_path:
            try:
                _copy_atomic(out, cache_path)
            except OSError:
                pass
    report(1.0, "done", str(out))
    return {
        "strip": str(out), "count": count, "columns": columns, "rows": rows, "width": width,
        "duration": round(duration, 3), "cached": cached, "source": str(src),
    }


def waveform(path: str | Path, out: str | Path, width: int = 800, height: int = 160,
             color: str | None = None, on_progress=None, cancel=None) -> dict:
    """Render an audio waveform PNG for the editor timeline."""
    def report(v, stage, detail=""):
        if on_progress:
            on_progress(v, stage, detail)

    src = Path(path)
    if not src.is_file():
        raise RenderError(f"audio not found: {src}", 404)
    duration = probe_audio_duration(src)
    if duration <= 0:
        raise RenderError(f"unreadable audio: {src}", 400)
    width = max(64, min(int(width or 800), 4000))
    height = max(32, min(int(height or 160), 1000))
    raw = str(color or "").strip()
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", raw):
        raw = "#4ade80"
    col = "0x" + raw[1:]
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    cache = _media_cache("YT_WAVEFORM_CACHE", "ytforge-waveform-cache")
    cached = False
    cache_path = None
    if cache:
        cache_path = cache / f"{_source_key(src, [width, height, col, 'wave'])}.png"
        try:
            if cache_path.is_file() and cache_path.stat().st_size > 0:
                _copy_atomic(cache_path, out)
                cached = True
        except OSError:
            cache_path = None
    if not cached:
        report(0.1, "waveform", src.name)
        part = out.with_name(f".{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix or '.png'}")
        try:
            _run(["ffmpeg", "-y", "-v", "error", "-i", str(src),
                  "-filter_complex", f"aformat=channel_layouts=mono,showwavespic=s={width}x{height}:colors={col}",
                  "-frames:v", "1", "-an", str(part)],
                 "creating the waveform", cancel=cancel)
            os.replace(part, out)
        finally:
            part.unlink(missing_ok=True)
        if cache_path:
            try:
                _copy_atomic(out, cache_path)
            except OSError:
                pass
    report(1.0, "done", str(out))
    return {
        "waveform": str(out), "width": width, "height": height,
        "duration": round(duration, 3), "cached": cached, "source": str(src),
    }


# ---------------------------------------------------------------------------------------------
# Planning and explicit timelines
# ---------------------------------------------------------------------------------------------

def _prepare_clips(shots: list[dict]) -> tuple[list[dict], list[str], list[str]]:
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
    return clips, skipped, missing


def _leftout_warnings(skipped: list[str], missing: list[str]) -> list[str]:
    out = []
    if missing:
        out.append(f"{len(missing)} shot file(s) not found and left out")
    if skipped:
        out.append(f"{len(skipped)} shot file(s) unreadable and left out")
    return out


def _public_cut(i: int, cut: dict, src: dict[str, float]) -> dict:
    return {"id": i, "file": cut["file"], "start": round(float(cut["start"]), 3),
            "dur": round(float(cut["dur"]), 3), "loop": bool(cut["loop"]),
            "frames": cut.get("frames"), "srcDuration": round(src.get(cut["file"], 0.0), 3)}


def plan(shots: list[dict], audio: str | None, seg: float = SEGMENT_SECONDS) -> dict:
    """Plan the timeline WITHOUT encoding anything. This is what a UI/agent edits, then passes back
    to render(cuts=...). Fast: only ffprobe runs."""
    clips, skipped, missing = _prepare_clips(shots)
    warnings = _leftout_warnings(skipped, missing)
    if not clips:
        raise RenderError("no playable shot files were provided", 400)
    total = _check_audio(audio)
    cuts = plan_segments(clips, total, seg)
    _assign_frames(cuts, total)
    src = {c["file"]: float(c["duration"] or 0) for c in clips}
    return {"cuts": [_public_cut(i, c, src) for i, c in enumerate(cuts)],
            "total": round(total, 3) if total else None, "fps": FPS,
            "skipped": skipped, "missing": missing, "warnings": warnings}


def normalize_cuts(raw: list[dict], total: float | None) -> tuple[list[dict], list[str], dict[str, float]]:
    """Validate an explicit timeline ([{file,start,dur}]) and give every cut its own frame count.

    Unlike plan_segments() the frame counts are NOT cumulative: a cut's frames depend only on its
    own duration, so editing one cut never changes the frames (and therefore the cache key) of any
    other cut. Only the tail adapts to the voiceover — a timeline longer than the audio is trimmed,
    a shorter one has its last cut extended — so the video is still never shorter than the audio."""
    warnings: list[str] = []
    probed: dict[str, dict | None] = {}
    src: dict[str, float] = {}
    cuts: list[dict] = []
    for n, c in enumerate(raw or []):
        f = c.get("file")
        if not f:
            warnings.append(f"cut {n + 1}: no file, left out")
            continue
        if not Path(f).is_file():
            warnings.append(f"cut {n + 1}: file not found, left out ({Path(str(f)).name})")
            continue
        if f not in probed:
            probed[f] = probe(f)
        info = probed[f]
        if not info:
            warnings.append(f"cut {n + 1}: unreadable media, left out ({Path(f).name})")
            continue
        real = float(info["duration"] or 0)
        src[f] = real
        try:
            dur = float(c.get("dur"))
            start = max(0.0, float(c.get("start") or 0.0))
        except (TypeError, ValueError):
            warnings.append(f"cut {n + 1}: bad start/dur, left out")
            continue
        if dur < MIN_CUT:
            warnings.append(f"cut {n + 1}: shorter than {MIN_CUT}s, left out")
            continue
        if real and start >= real:
            warnings.append(f"cut {n + 1}: start is past the end of the clip; restarted at 0")
            start = 0.0
        cuts.append({"file": f, "start": round(start, 3), "dur": dur,
                     "loop": (not real) or (start + dur > real + 0.05),
                     "frames": max(1, round(dur * FPS))})
    if not cuts:
        raise RenderError("the timeline has no playable cuts", 400)
    if total:
        target = math.ceil(total * FPS - 1e-6)
        fitted, acc = [], 0
        for k, cut in enumerate(cuts):
            if acc >= target:
                warnings.append(f"{len(cuts) - k} cut(s) after the end of the voiceover were dropped")
                break
            if acc + cut["frames"] > target:
                cut = dict(cut, frames=target - acc)
                cut["dur"] = cut["frames"] / FPS
                warnings.append("the last cut was trimmed to the voiceover length")
            fitted.append(cut)
            acc += cut["frames"]
        if acc < target:
            last = fitted[-1]
            last["frames"] += target - acc
            last["dur"] = last["frames"] / FPS
            last["loop"] = True
            warnings.append(f"the timeline is {(target - acc) / FPS:.1f}s shorter than the voiceover; "
                            "the last cut was extended")
        cuts = fitted
    return cuts, warnings, src


def render(shots: list[dict], audio: str | None, out: str | Path,
           aspect: str | None = None, short_side: int | None = None,
           music: str | None = None, music_volume: float = 0.12,
           duck_music: bool = True, fade_seconds: float = 2.0,
           cuts: list[dict] | None = None, on_progress=None, cancel=None) -> dict:
    """Build the final MP4. `shots` is [{"file", "start", "end"}] (timeline hints); `cuts`
    ([{"file", "start", "dur"}], usually from plan() after an edit) replaces the automatic plan.

    on_progress(value 0..1, stage, detail) is called as the render advances; cancel() -> bool is
    polled between steps and while ffmpeg runs (a true value raises RenderError(status=499))."""
    def report(value, stage, detail=""):
        if on_progress:
            on_progress(value, stage, detail)

    def check():
        if cancel and cancel():
            raise RenderError("cancelled", 499)

    aspect = parse_aspect(aspect)
    w, h = target_size(aspect, short_side)
    warnings: list[str] = []
    skipped: list[str] = []
    missing: list[str] = []

    report(0.05, "probing", "reading clips")
    total = None
    if cuts:
        total = _check_audio(audio)
        cuts, cut_warnings, _src = normalize_cuts(cuts, total)
        warnings += cut_warnings
    else:
        clips, skipped, missing = _prepare_clips(shots)
        warnings += _leftout_warnings(skipped, missing)
        if not clips:
            raise RenderError("no playable shot files were provided", 400)
        total = _check_audio(audio)
        cuts = plan_segments(clips, total)
        _assign_frames(cuts, total)
    check()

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
    cache = _cache_dir()
    keep: set[Path] = set()
    hits = 0
    try:
        with tempfile.TemporaryDirectory(prefix="ytforge-render-") as tmp:
            tmpd = Path(tmp)
            parts = []
            n = len(cuts)
            for i, cut in enumerate(cuts):
                check()
                report(0.10 + 0.75 * i / n, "encoding", f"segment {i + 1}/{n} · {Path(cut['file']).name}")
                seg_path, hit = _segment(cut, w, h, tmpd, i, cache, cancel)
                hits += 1 if hit else 0
                keep.add(seg_path)
                parts.append(seg_path)
            check()
            report(0.87, "joining", f"{n} segments ({hits} from cache)")
            listing = tmpd / "list.txt"
            listing.write_text("".join(
                f"file '{str(p).replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'\n" for p in parts))
            silent = tmpd / "video.mp4"
            _run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(listing),
                  "-c", "copy", str(silent)], "joining segments", cancel=cancel)
            if total:
                report(0.92, "audio", "mixing voiceover" + (" and music" if music_file else ""))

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
                    _run(cmd, "adding the voiceover" + (" and music" if music_file else ""), cancel=cancel)
                try:
                    attach_audio(used_duck)
                except RenderError as e:
                    # some old ffmpeg builds lack sidechaincompress — retry without ducking, but
                    # never for a killed process (that would just burn the same memory twice)
                    # and never for a cancel
                    if not used_duck or e.status == 499 or (e.returncode is not None and e.returncode < 0):
                        raise
                    used_duck = False
                    warnings.append("ffmpeg could not duck the music; mixed it without ducking")
                    attach_audio(False)
            else:
                _run(["ffmpeg", "-y", "-v", "error", "-i", str(silent), "-c", "copy",
                      "-movflags", "+faststart", str(part)], "finalising the video", cancel=cancel)
        if not part.exists() or part.stat().st_size == 0:
            raise RenderError("render produced no file")
        os.replace(part, out)
    finally:
        part.unlink(missing_ok=True)
        _prune_cache(cache, keep)

    final = probe(out) or {}
    report(1.0, "done", str(out))
    src_len = {c["file"]: (probe(c["file"]) or {}).get("duration", 0.0) for c in cuts}
    return {
        "video": str(out), "duration": round(final.get("duration") or total or 0, 3),
        "aspect": aspect, "width": w, "height": h, "segments": len(cuts), "cached": hits,
        "cuts": [_public_cut(i, c, src_len) for i, c in enumerate(cuts)],
        "skipped": skipped, "missing": missing, "warnings": warnings,
        "music": str(music_file) if used_music else None,
        "musicDucked": used_duck,
        "originalAudioMuted": True, "stub": False,
    }
