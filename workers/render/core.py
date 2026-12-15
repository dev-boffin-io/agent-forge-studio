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

# Still pictures (png/jpg/webp...) get a slow Ken Burns move by default; a bare still looks frozen.
# YT_STILL_MOTION=off turns the default off (a cut can still ask for a move with "motion").
STILL_MOTION = os.environ.get("YT_STILL_MOTION", "auto").strip().lower()
STILL_ZOOM = float(os.environ.get("YT_STILL_ZOOM", "1.18"))          # end zoom of a move (1.0 = none)
STILL_SUPERSAMPLE = float(os.environ.get("YT_STILL_SUPERSAMPLE", "1.5"))  # zoompan source scale (less jitter)
_STILL_EXT = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}
MOTIONS = ("zoomIn", "panRight", "zoomOut", "panLeft")
MOTION_NAMES = set(MOTIONS) | {"auto", "none"}


def _is_still(path) -> bool:
    return Path(str(path or "")).suffix.lower() in _STILL_EXT


def _apply_motion(cuts: list[dict]) -> None:
    """Give every cut its final `motion`: stills cycle through MOTIONS (or keep the one asked for);
    video clips and fit=contain cuts never move. Idempotent."""
    n = 0
    for cut in cuts:
        asked = str(cut.get("motion") or "auto")
        if not _is_still(cut.get("file")) or cut.get("fit") == "contain":
            cut["motion"] = "none"
            continue
        if asked == "auto":
            if STILL_MOTION in ("off", "0", "false", "no", "none"):
                cut["motion"] = "none"
                continue
            asked = MOTIONS[n % len(MOTIONS)]
            n += 1
        cut["motion"] = asked if asked in MOTION_NAMES else "none"


def _even(v: float) -> int:
    return max(2, int(round(v / 2.0)) * 2)


def _motion_filter(motion: str, frames: int, w: int, h: int) -> str:
    """zoompan chain: the still is cover-cropped to a slightly larger canvas, then moved over `frames`."""
    n = max(2, int(frames))
    bw, bh = _even(w * STILL_SUPERSAMPLE), _even(h * STILL_SUPERSAMPLE)
    z = max(1.02, STILL_ZOOM)
    cx, cy = "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"
    if motion == "zoomOut":
        zx, x, y = f"{z:.4f}-{z - 1:.4f}*on/{n}", cx, cy
    elif motion == "panRight":
        zx, x, y = f"{z:.4f}", f"(iw-iw/zoom)*on/{n}", cy
    elif motion == "panLeft":
        zx, x, y = f"{z:.4f}", f"(iw-iw/zoom)*(1-on/{n})", cy
    else:  # zoomIn
        zx, x, y = f"1+{z - 1:.4f}*on/{n}", cx, cy
    return (f"scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},setsar=1,"
            f"zoompan=z='{zx}':x='{x}':y='{y}':d=1:s={w}x{h}:fps={FPS},"
            f"setsar=1,format=yuv420p")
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


STALL_SECONDS = int(os.environ.get("YT_RENDER_STALL_SECONDS", "300"))
_OUT_TIME = re.compile(r"out_time_(?:us|ms)=(\d+)")


def _progress_seconds(path: Path) -> float | None:
    """Encoded seconds so far, from the tail of ffmpeg's `-progress` file (None until it has written any)."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 4096))
            tail = f.read().decode("utf-8", "replace")
    except OSError:
        return None
    hits = _OUT_TIME.findall(tail)
    return int(hits[-1]) / 1_000_000 if hits else None      # out_time_ms is microseconds too (a long-standing ffmpeg quirk)


def _run(cmd: list[str], what: str, timeout: int = 1800, cancel=None,
         expected: float | None = None, tick=None) -> None:
    """Run ffmpeg. `cancel` is an optional () -> bool polled while the process runs; when it turns
    true the process is killed and RenderError(status=499) is raised.

    With `expected` (seconds of output) and `tick(fraction)`, ffmpeg's own progress is polled so a long
    encode shows a moving bar, and an encode that makes NO progress for STALL_SECONDS is stopped with a
    clear message instead of silently waiting for the full timeout."""
    watch = None
    if tick and expected and expected > 0 and cmd and cmd[0] == "ffmpeg":
        fd, name = tempfile.mkstemp(prefix="ytforge-prog-", suffix=".txt")
        os.close(fd)
        watch = Path(name)
        cmd = [cmd[0], "-progress", str(watch), "-nostats", *cmd[1:]]
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    except FileNotFoundError:
        if watch:
            watch.unlink(missing_ok=True)
        raise RenderError("ffmpeg is not installed (install ffmpeg: apt/pkg install ffmpeg)", 503)
    started = time.monotonic()
    deadline = started + timeout
    last_t, last_move, last_poll = -1.0, started, 0.0
    try:
        while True:
            try:
                _, err = proc.communicate(timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                if cancel and cancel():
                    proc.kill()
                    proc.communicate()
                    raise RenderError("cancelled", 499)
                now = time.monotonic()
                if now > deadline:
                    proc.kill()
                    proc.communicate()
                    raise RenderError(f"{what} timed out after {timeout}s", 504)
                if watch and now - last_poll >= 1.0:
                    last_poll = now
                    t = _progress_seconds(watch)
                    if t is not None and t > last_t:
                        last_t, last_move = t, now
                        try:
                            tick(max(0.0, min(1.0, t / expected)))
                        except Exception:
                            pass                                    # a bad listener must not break the encode
                    elif now - last_move > STALL_SECONDS:
                        proc.kill()
                        proc.communicate()
                        raise RenderError(f"{what} made no progress for {STALL_SECONDS}s and was stopped "
                                          "(first run with text animation can spend minutes building the font cache — "
                                          "run it once more; or lower `resolution`)", 504)
    finally:
        if watch:
            watch.unlink(missing_ok=True)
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
    cmd = ["ffmpeg", "-y", "-v", "error"]
    motion = cut.get("motion") or "none"
    if motion != "none" and _is_still(cut["file"]) and cut.get("fit") != "contain":
        # a picture with a camera move: loop the single frame and let zoompan walk over it
        cmd += ["-loop", "1", "-framerate", str(FPS), "-i", cut["file"], "-frames:v", str(frames), "-an",
                "-vf", _motion_filter(motion, frames, w, h)]
        cmd += ["-c:v", "libx264", "-preset", PRESET, "-crf", CRF, "-pix_fmt", "yuv420p", str(out)]
        _run(cmd, f"encoding {Path(cut['file']).name} ({motion})", timeout=900, cancel=cancel)
        return
    if cut["loop"]:
        cmd += ["-stream_loop", "-1"]
    cmd += ["-ss", f"{cut['start']:.3f}", "-i", cut["file"], "-frames:v", str(frames), "-an"]
    if cut.get("fit") == "contain":
        # Keep the whole source frame (cartoon scenes are authored 16:9) and fill the target frame
        # with a blurred, cropped copy of the same clip instead of cutting the characters away.
        fc = (f"[0:v]split=2[bg][fg];"
              f"[bg]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},"
              f"boxblur=luma_radius=24:luma_power=2[bg2];"
              f"[fg]scale={w}:{h}:force_original_aspect_ratio=decrease[fg2];"
              f"[bg2][fg2]overlay=(W-w)/2:(H-h)/2:format=auto,setsar=1,fps={FPS},"
              f"tpad=stop=-1:stop_mode=clone,format=yuv420p[v]")
        cmd += ["-filter_complex", fc, "-map", "[v]"]
    else:
        vf = (f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},"
              f"setsar=1,fps={FPS},tpad=stop=-1:stop_mode=clone,format=yuv420p")
        cmd += ["-vf", vf]
    cmd += ["-c:v", "libx264", "-preset", PRESET, "-crf", CRF, "-pix_fmt", "yuv420p", str(out)]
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
                       int(cut["frames"]), bool(cut["loop"]), cut.get("fit") or "cover",
                       cut.get("motion") or "none", STILL_ZOOM, STILL_SUPERSAMPLE,
                       w, h, FPS, PRESET, CRF, "seg-v3"])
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
            "fit": cut.get("fit") or "cover", "motion": cut.get("motion") or "none",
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
    _apply_motion(cuts)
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
        fit = str(c.get("fit") or "cover").lower()
        if fit not in ("cover", "contain"):
            warnings.append(f"cut {n + 1}: unknown fit '{fit}', using cover")
            fit = "cover"
        motion = str(c.get("motion") or "auto")
        if motion not in MOTION_NAMES:
            warnings.append(f"cut {n + 1}: unknown motion '{motion}', using auto")
            motion = "auto"
        cuts.append({"file": f, "start": round(start, 3), "dur": dur,
                     "loop": (not real) or (start + dur > real + 0.05),
                     "fit": fit, "motion": motion, "frames": max(1, round(dur * FPS))})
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


# ---------------------------------------------------------------------------------------------
# Animated on-screen text (ASS subtitles written by lib/kinetic-text.js), burned in with libass
# ---------------------------------------------------------------------------------------------

def _fc_families(lang: str) -> list[str]:
    """Installed font families that cover `lang` (fontconfig); [] when fc-list is not available."""
    if not shutil.which("fc-list"):
        return []
    try:
        r = subprocess.run(["fc-list", f":lang={lang}", "family"], capture_output=True, text=True, timeout=15)
    except Exception:
        return []
    seen: list[str] = []
    for line in (r.stdout or "").splitlines():
        for fam in line.split(","):
            fam = fam.strip().replace("\\", "")   # fc-list escapes "-" as "\-" (Unifont\-JP)
            if fam and fam not in seen:
                seen.append(fam)
    return seen


def prepare_overlay(ass_path: str | Path, tmpd: Path) -> tuple[Path | None, list[str]]:
    """Copy the overlay file into `tmpd` with a font that really contains the narration's script.

    Without such a font (Bengali, Hindi, Arabic ... need e.g. Noto) the text would be empty boxes, so the
    overlay is skipped with a warning instead of ruining the video. Returns (file or None, warnings)."""
    warnings: list[str] = []
    src = Path(str(ass_path))
    if not src.is_file():
        return None, [f"overlay file not found, rendered without text animation: {src.name}"]
    try:
        text = src.read_text(encoding="utf-8")
    except Exception as e:  # unreadable / not utf-8
        return None, [f"overlay file unreadable, rendered without text animation: {e}"]
    lang_m = re.search(r"^;\s*kinetic-lang:\s*(\S+)", text, re.M)
    fonts_m = re.search(r"^;\s*kinetic-fonts:\s*(.+)$", text, re.M)
    if lang_m and shutil.which("fc-list"):
        lang = lang_m.group(1)
        installed = _fc_families(lang)
        wanted = [f.strip() for f in (fonts_m.group(1).split("|") if fonts_m else []) if f.strip()]
        low = {f.lower(): f for f in installed}
        choice = next((low[w.lower()] for w in wanted if w.lower() in low), None) or (installed[0] if installed else None)
        if not choice:
            return None, [f"no installed font covers '{lang}', rendered without text animation "
                          f"(install one, e.g. fonts-noto-core on Debian/Termux proot)"]
        text = re.sub(r"^(Style:\s*[^,]*,)([^,]*)", lambda m: m.group(1) + choice, text, flags=re.M)
    dst = tmpd / "overlay.ass"
    dst.write_text(text, encoding="utf-8")
    return dst, warnings


# Editor text clips are rendered through libass too: drawtext cannot shape Bengali, Devanagari,
# Arabic ... and it has no animation. The ASS file is burned in once after the chunks are joined.

_ASS_SCRIPTS = (
    ("bengali", re.compile(r"[\u0980-\u09FF]"), "bn",
     ("Noto Sans Bengali", "Hind Siliguri", "Kalpurush", "Siyam Rupali", "Lohit Bengali"), True, False),
    ("devanagari", re.compile(r"[\u0900-\u097F]"), "hi",
     ("Noto Sans Devanagari", "Hind", "Lohit Devanagari"), True, False),
    ("tamil", re.compile(r"[\u0B80-\u0BFF]"), "ta",
     ("Noto Sans Tamil", "Lohit Tamil"), True, False),
    ("arabic", re.compile(r"[\u0600-\u06FF\u0750-\u077F]"), "ar",
     ("Noto Sans Arabic", "Noto Naskh Arabic", "DejaVu Sans"), True, True),
    ("hebrew", re.compile(r"[\u0590-\u05FF]"), "he",
     ("Noto Sans Hebrew", "DejaVu Sans"), True, True),
    ("thai", re.compile(r"[\u0E00-\u0E7F]"), "th",
     ("Noto Sans Thai", "Loma"), True, False),
    ("cjk", re.compile(r"[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]"), "ja",
     ("Noto Sans CJK JP", "Noto Sans CJK SC", "WenQuanYi Zen Hei"), False, False),
    ("cyrillic", re.compile(r"[\u0400-\u04FF]"), "ru",
     ("Noto Sans", "DejaVu Sans"), False, False),
)
_ASS_LATIN = ("latin", None, "en", ("Noto Sans", "DejaVu Sans", "Arial"), False, False)
_ASS_ANIMATIONS = {"pop", "slideUp", "slideSide", "wordPop", "typewriter", "wipe", "zoomBlur", "stamp", "bounce", "caption"}
_ASS_SIZE_FRACTION = {
    "pop": 0.095, "zoomBlur": 0.09, "stamp": 0.12, "bounce": 0.085,
    "wordPop": 0.08, "typewriter": 0.075, "slideUp": 0.075, "slideSide": 0.075, "wipe": 0.075,
    "caption": 0.105,
}
_ASS_ACCENTS = ("&H00D7FF", "&HFFE600", "&H66FF99", "&HB36BFF", "&H4DA6FF")


def _project_script(text: str) -> dict:
    """Dominant script of the text (same blocks/fonts as lib/kinetic-text.js)."""
    t = str(text or "")
    best = None
    best_n = 0
    for sid, rx, lang, fonts, complex_, rtl in _ASS_SCRIPTS:
        n = len(rx.findall(t)) if rx else 0
        if n > best_n:
            best = {"id": sid, "lang": lang, "fonts": tuple(fonts), "complex": complex_, "rtl": rtl}
            best_n = n
    latin_n = len(re.findall(r"[A-Za-z]", t))
    if best and best_n >= max(2, latin_n * 0.5):
        return best
    sid, _rx, lang, fonts, complex_, rtl = _ASS_LATIN
    return {"id": sid, "lang": lang, "fonts": tuple(fonts), "complex": complex_, "rtl": rtl}


def _ass_escape(text: str) -> str:
    return str(text).replace("\\", "").replace("{", "").replace("}", "").replace("\r\n", "\n").replace("\n", "\\N")


def _ass_time(sec) -> str:
    ticks = max(0, int(round(_number(sec) * 100)))
    h, ticks = divmod(ticks, 360000)
    m, ticks = divmod(ticks, 6000)
    s, cs = divmod(ticks, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def _ass_color(value, fallback: str) -> str:
    raw = str(value or "").strip()
    if _TEXT_COLORS.match(raw):
        r, g, b = (int(raw[i:i + 2], 16) for i in (1, 3, 5))
        return f"&H00{b:02X}{g:02X}{r:02X}"
    m = re.match(r"^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$", raw, re.I)
    if m:
        r, g, b = (max(0, min(255, int(m.group(i)))) for i in (1, 2, 3))
        alpha = 0 if m.group(4) is None else round((1 - max(0.0, min(1.0, _number(m.group(4), 1.0)))) * 255)
        return f"&H{alpha:02X}{b:02X}{g:02X}{r:02X}"
    return fallback


def _fit_ass_size(text: str, base: int, frame_w: int) -> int:
    chars = max(1, len(text))
    max_size = (frame_w * 0.86 * 2) / (chars * 0.62)
    return int(round(max(base * 0.55, min(base, max_size))))


def _ass_style(name: str, font: str, size: int, primary: str, secondary: str, back: str,
               border: int, outline: int, shadow: int) -> str:
    return (f"Style: {name},{font},{size},{primary},{secondary},&H00101010,{back},-1,0,0,0,"
            f"100,100,0,0,{border},{outline},{shadow},5,40,40,40,1")


def project_text_ass(layout: dict, clips: list[dict] | None = None) -> str | None:
    """Build a libass file for the Editor's text/captions clips (shaping + animation)."""
    chosen = [c for c in (clips if clips is not None else (layout.get("clips") or []))
              if c.get("type") == "text" and not c.get("hidden") and str(c.get("text") or "").strip()]
    if not chosen:
        return None
    settings = layout.get("settings") if isinstance(layout.get("settings"), dict) else {}
    design_w = max(16, int(_number(settings.get("width"), 1920)))
    design_h = max(16, int(_number(settings.get("height"), 1080)))
    script = _project_script(" ".join(str(c.get("text") or "") for c in chosen))
    font = script["fonts"][0]
    styles, events = [], []
    for i, clip in enumerate(chosen):
        fx = clip.get("effects") if isinstance(clip.get("effects"), dict) else {}
        start = max(0.0, _number(clip.get("start")))
        end = _number(clip.get("end"), start + _number(clip.get("duration")))
        dur = end - start
        if dur <= 0:
            continue
        text = str(clip.get("text") or "").replace("\r\n", "\n").strip()
        anim = str(fx.get("animation") or "").strip()
        if anim not in _ASS_ANIMATIONS:
            anim = ""
        if anim == "typewriter" and script["complex"]:
            anim = "wordPop"
        if anim == "wipe" and script["rtl"]:
            anim = "slideUp"
        if fx.get("fontSize") not in (None, ""):
            base = int(round(_number(fx.get("fontSize"), round(design_h / 13))))
        else:
            base = int(round(design_h * _ASS_SIZE_FRACTION.get(anim, 1.0 / 13.0)))
        size = max(8, min(400, _fit_ass_size(text, max(8, base), design_w)))
        secondary = "&HFF000000" if anim in ("wordPop", "typewriter") else "&H00000000"
        primary = _ass_color(fx.get("color"), "&H00FFFFFF")
        has_bg = fx.get("bg") != ""
        back = _ass_color(fx.get("bg") or "rgba(0,0,0,0.45)", "&H8C000000")
        border = 3 if has_bg else 1
        outline = 3 if has_bg else max(2, round(size * 0.04))
        shadow = 0 if has_bg else 1
        styles.append(_ass_style(f"T{i}", font, size, primary, secondary, back, border, outline, shadow))

        x = _number(fx.get("x"), design_w / 2)
        y = _number(fx.get("y"), design_h * (0.66 if anim == "caption" else 0.84))
        align = fx.get("align") if fx.get("align") in ("left", "right") else "center"
        an = 4 if align == "left" else 6 if align == "right" else 5
        tags = [f"\\an{an}", f"\\pos({round(x)},{round(y)})"]
        d_ms = max(1, round(dur * 1000))
        fin = min(450, round(d_ms * 0.25))
        fout = min(300, round(d_ms * 0.2))
        words = [w for w in re.split(r"\s+", text) if w]
        body = _ass_escape(text)
        if anim == "pop":
            tags += ["\\fscx40", "\\fscy40", "\\alpha&HFF&",
                     "\\t(0,160,\\fscx112\\fscy112\\alpha&H00&)", "\\t(160,300,\\fscx100\\fscy100)"]
        elif anim == "slideUp":
            tags += [f"\\move({round(x)},{round(y + 70)},{round(x)},{round(y)},0,380)", f"\\fad({fin},{fout})"]
        elif anim == "slideSide":
            off = -round(design_w * 0.3) if i % 2 == 0 else design_w + round(design_w * 0.3)
            tags += [f"\\move({off},{round(y)},{round(x)},{round(y)},0,420)", f"\\fad(0,{fout})"]
        elif anim == "zoomBlur":
            tags += ["\\fscx150", "\\fscy150", "\\blur14", "\\alpha&HFF&",
                     "\\t(0,520,\\fscx100\\fscy100\\blur0\\alpha&H00&)", f"\\fad(0,{fout})"]
        elif anim == "stamp":
            tags += ["\\fscx260", "\\fscy260", "\\frz-6", "\\alpha&HFF&",
                     f"\\1c{_ASS_ACCENTS[i % len(_ASS_ACCENTS)]}",
                     "\\t(0,130,\\fscx100\\fscy100\\alpha&H00&)", "\\t(130,260,\\frz-3)", f"\\fad(0,{fout})"]
        elif anim == "bounce":
            tags += [f"\\move({round(x)},{round(y - 260)},{round(x)},{round(y)},0,260)",
                     "\\t(260,380,\\fscx108\\fscy92)", "\\t(380,500,\\fscx100\\fscy100)", f"\\fad(0,{fout})"]
        elif anim == "wipe":
            half = round(design_w * 0.45)
            tags += [f"\\clip({round(x) - half},0,{round(x) - half},{design_h})",
                     f"\\t(0,500,\\clip({round(x) - half},0,{round(x) + half},{design_h}))", f"\\fad(0,{fout})"]
        elif anim == "typewriter":
            chars = list(text)
            per = max(2, min(9, int((min(dur * 0.6, 1.8) * 100) / max(1, len(chars)))))
            tags.append(f"\\fad(0,{fout})")
            body = "".join(f"{{\\k{per}}}{_ass_escape(ch)}" for ch in chars)
        elif anim == "wordPop":
            per = max(8, min(45, int((min(dur * 0.65, 2.2) * 100) / max(1, len(words)))))
            tags.append(f"\\fad(0,{fout})")
            body = " ".join(f"{{\\k{per}}}{_ass_escape(w)}" for w in words)
        elif anim == "caption":
            tags += ["\\fscx72", "\\fscy72",
                     "\\t(0,90,\\fscx108\\fscy108)", "\\t(90,170,\\fscx100\\fscy100)"]
        elif fx.get("opacity") is not None:
            alpha = round((1 - max(0.0, min(1.0, _number(fx.get("opacity"), 1.0)))) * 255)
            tags.append(f"\\alpha&H{alpha:02X}&")
        events.append(f"Dialogue: 1,{_ass_time(start)},{_ass_time(end)},T{i},,0,0,0,,{{{''.join(tags)}}}{body}")
    if not events:
        return None
    header = [
        "[Script Info]",
        "; Generated by agent-forge-studio / Editor text clips",
        f"; kinetic-lang: {script['lang']}",
        f"; kinetic-fonts: {'|'.join(script['fonts'])}",
        "ScriptType: v4.00+",
        f"PlayResX: {design_w}",
        f"PlayResY: {design_h}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding",
        *styles,
        "",
        "[Events]",
        "Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text",
        *events,
    ]
    return "\n".join(header) + "\n"


@functools.lru_cache(maxsize=1)
def _has_ass_filter() -> bool:
    if not shutil.which("ffmpeg"):
        return False
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=15)
    except Exception:
        return False
    return r.returncode == 0 and re.search(r"^\s*\S+\s+ass\s+", r.stdout or "", re.M) is not None


def _pillow_overlay():
    """The Pillow overlay module when it can render here (Pillow + ffmpeg present), else None."""
    try:
        import overlay_pillow
    except Exception:
        return None
    return overlay_pillow if overlay_pillow.available()[0] else None


def _pillow_can_render(ass: Path) -> bool:
    """Cheap pre-check: Pillow works and a font for the file's script exists."""
    mod = _pillow_overlay()
    if not mod:
        return False
    try:
        script = mod.parse_ass(Path(ass).read_text(encoding="utf-8"))
    except Exception:
        return False
    if not script.events:
        return False
    st = next(iter(script.styles.values()), None)
    families = list(script.fonts) or ([st.font] if st else [])
    return any(mod.find_font(f, script.lang, False) for f in families) or bool(mod.find_font("", script.lang, False))


def _pillow_burn(video: Path, ass: Path, tmpd: Path, cancel=None, on_progress=None) -> tuple[Path | None, list[str]]:
    """libass fallback: draw the overlay with Pillow and burn it into `video`.

    Returns (new video or None, warnings). Never raises except for a cancel."""
    mod = _pillow_overlay()
    if not mod:
        return None, ["text animation fallback unavailable (needs Pillow and ffmpeg)"]
    out = tmpd / f"text-{uuid.uuid4().hex[:6]}.mp4"
    try:
        warns = mod.burn_overlay(video, ass, out, preset=PRESET, crf=CRF, on_progress=on_progress, cancel=cancel)
    except mod.OverlayCancelled:
        raise RenderError("cancelled", 499)
    except Exception as e:
        out.unlink(missing_ok=True)
        return None, [f"Pillow text fallback failed, rendered without text animation: {e}"]
    if not out.exists() or out.stat().st_size == 0:
        return None, ["Pillow text fallback produced no video, rendered without text animation"]
    return out, list(warns) + ["text animation drawn with the Pillow fallback (no libass/font for libass)"]


# ---------------------------------------------------------------------------------------------
# Editor project renderer: layered timeline -> one MP4, chunked by clip boundaries
# ---------------------------------------------------------------------------------------------

_VISUAL = {"video", "overlay", "text", "captions"}
_AUDIO = {"voice", "music"}
_IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}
_TEXT_COLORS = re.compile(r"^#[0-9a-fA-F]{6}$")
_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/system/fonts/Roboto-Bold.ttf",
)


def _number(value, default: float = 0.0) -> float:
    try:
        n = float(value)
        return n if math.isfinite(n) else default
    except (TypeError, ValueError):
        return default


def _ff_path(path: str | Path) -> str:
    return str(path).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")


def _ff_color(value, fallback: str = "0x00000000") -> str:
    raw = str(value or "").strip()
    if _TEXT_COLORS.match(raw):
        return "0x" + raw[1:].upper() + "FF"
    m = re.match(r"^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$", raw, re.I)
    if m:
        r, g, b = (max(0, min(255, int(m.group(i)))) for i in (1, 2, 3))
        a = max(0.0, min(1.0, _number(m.group(4), 1.0))) if m.group(4) is not None else 1.0
        return f"0x{r:02X}{g:02X}{b:02X}{round(a * 255):02X}"
    return fallback


def _font_file() -> str | None:
    for font in _FONT_CANDIDATES:
        if Path(font).is_file():
            return font
    return None


def _atempo(speed: float) -> str:
    speed = max(0.1, min(8.0, speed))
    parts = []
    while speed > 2.0:
        parts.append("atempo=2.0")
        speed /= 2.0
    while speed < 0.5:
        parts.append("atempo=0.5")
        speed /= 0.5
    if abs(speed - 1.0) > 1e-6:
        parts.append(f"atempo={speed:.6f}")
    return ",".join(parts)


def project_layout(project: dict, short_side: int | None = None) -> dict:
    """Validate a project snapshot and return the frame size, track order and clip list used to render."""
    if not isinstance(project, dict):
        raise RenderError("project must be an object", 400)
    settings = project.get("settings") if isinstance(project.get("settings"), dict) else {}
    aspect = parse_aspect(settings.get("aspect"))
    short = int(short_side or settings.get("resolution") or 1080)
    w, h = target_size(aspect, short)
    fps = max(1, min(120, int(_number(settings.get("fps"), FPS))))
    tracks = {}
    order = {}
    for i, tr in enumerate(project.get("tracks") or []):
        if isinstance(tr, dict) and tr.get("id") is not None:
            tracks[str(tr["id"])] = tr
            order[str(tr["id"])] = i
    clips, warnings = [], []
    for raw in project.get("clips") or []:
        if not isinstance(raw, dict):
            continue
        track = tracks.get(str(raw.get("trackId")))
        kind = str((track or {}).get("type") or raw.get("type") or "")
        if kind not in _VISUAL and kind not in _AUDIO:
            continue
        start = max(0.0, _number(raw.get("start")))
        src_in = max(0.0, _number(raw.get("in")))
        src_out = _number(raw.get("out"))
        speed = max(0.1, min(8.0, _number(raw.get("speed"), 1.0)))
        dur = (src_out - src_in) / speed
        if dur <= 0:
            warnings.append(f"clip {raw.get('id')} has no duration, left out")
            continue
        text = str(raw.get("text") or "")
        file = raw.get("file")
        if kind in _VISUAL and kind != "text" and not file:
            warnings.append(f"clip {raw.get('id')} has no file, left out")
            continue
        if kind == "captions" and not text:
            warnings.append(f"captions clip {raw.get('id')} has no inline text, left out")
            continue
        if kind == "text" and not text.strip():
            warnings.append(f"text clip {raw.get('id')} is empty, left out")
            continue
        if file and not Path(str(file)).is_file():
            warnings.append(f"clip file not found, left out: {Path(str(file)).name}")
            continue
        clip = {
            **raw, "type": kind, "start": start, "in": src_in, "out": src_out,
            "speed": speed, "duration": dur, "end": start + dur,
            "volume": max(0.0, min(2.0, _number(raw.get("volume"), 1.0))),
            "trackVolume": max(0.0, min(2.0, _number((track or {}).get("volume"), 1.0))),
            "muted": bool((track or {}).get("muted")), "hidden": bool((track or {}).get("hidden")),
            "order": order.get(str(raw.get("trackId")), len(order)),
        }
        clips.append(clip)
    end = max((c["end"] for c in clips), default=0.0)
    if end <= 0:
        raise RenderError("the project has no playable clips", 400)
    return {
        "width": w, "height": h, "aspect": aspect, "fps": fps,
        "duration": round(end, 6), "clips": clips, "warnings": warnings,
        "settings": settings,
    }


def _chunk_frames(layout: dict, max_seconds: float = 5.0) -> list[tuple[int, int]]:
    fps = layout["fps"]
    total = max(1, round(layout["duration"] * fps))
    points = {0, total}
    for clip in layout["clips"]:
        points.add(max(0, min(total, round(clip["start"] * fps))))
        points.add(max(0, min(total, round(clip["end"] * fps))))
    points = sorted(points)
    max_frames = max(1, round(max_seconds * fps))
    out = []
    for a, b in zip(points, points[1:]):
        while b - a > max_frames:
            out.append((a, a + max_frames))
            a += max_frames
        if b > a:
            out.append((a, b))
    return out


def _project_visual_filter(idx: int, clip: dict, layout: dict, dur: float, offset: float) -> str:
    w, h, fps = layout["width"], layout["height"], layout["fps"]
    fx = clip.get("effects") if isinstance(clip.get("effects"), dict) else {}
    kind = clip["type"]
    if kind == "text":
        text = str(clip.get("text") or "").replace("\r\n", "\n").strip()
        text_path = Path(layout["_tmp"]) / f"text-{idx}.txt"
        text_path.write_text(text, encoding="utf-8")
        pw = max(16, _number(layout["settings"].get("width"), 1920))
        ph = max(16, _number(layout["settings"].get("height"), 1080))
        scale = w / pw
        size = max(8, min(400, int(round(_number(fx.get("fontSize"), round(ph / 13)) * scale))))
        align = fx.get("align") if fx.get("align") in ("left", "right") else "center"
        xval = fx.get("x")
        if xval is None:
            xexpr = "w*0.5-text_w/2"
        elif align == "left":
            xexpr = f"{_number(xval) * scale:.3f}"
        elif align == "right":
            xexpr = f"{_number(xval) * scale:.3f}-text_w"
        else:
            xexpr = f"{_number(xval) * scale:.3f}-text_w/2"
        yexpr = f"{_number(fx.get('y'), ph * 0.84) * scale:.3f}-text_h/2"
        color = "0x" + str(fx.get("color") or "#ffffff")[1:].upper() if _TEXT_COLORS.match(str(fx.get("color") or "")) else "0xFFFFFF"
        opts = [
            f"textfile='{_ff_path(text_path)}'", "expansion=none", f"fontsize={size}",
            f"fontcolor={color}", f"x='{xexpr}'", f"y='{yexpr}'",
            "shadowcolor=0x000000AA", "shadowx=2", "shadowy=2", "fix_bounds=true",
        ]
        font = fx.get("fontFile") if fx.get("fontFile") and Path(str(fx.get("fontFile"))).is_file() else _font_file()
        if font:
            opts.append(f"fontfile='{_ff_path(font)}'")
        if fx.get("bg") != "":
            bg = _ff_color(fx.get("bg") or "rgba(0,0,0,0.45)", "0x00000073")
            opts += ["box=1", f"boxcolor={bg}", f"boxborderw={max(2, round(size * 0.18))}"]
        return f"[{idx}:v]format=rgba,drawtext={':'.join(opts)}[v{idx}]"

    chain = []
    is_image = Path(str(clip.get("file") or "")).suffix.lower() in _IMAGE_EXT
    if kind in ("video", "overlay", "captions") and clip.get("file") and not is_image:
        chain.append(f"setpts=(PTS-STARTPTS)/{clip['speed']:.6f}")
    chain += [f"fps={fps}",
              f"scale={w}:{h}:force_original_aspect_ratio=increase",
              f"crop={w}:{h}", "setsar=1",
              f"tpad=stop_mode=clone:stop_duration={dur + 0.5:.6f}",
              f"trim=duration={dur:.6f}", "setpts=PTS-STARTPTS", "format=rgba"]
    opacity = fx.get("opacity")
    if opacity is not None:
        chain.append(f"colorchannelmixer=aa={max(0.0, min(1.0, _number(opacity, 1.0))):.4f}")
    trans = clip.get("transition")
    trans_dur = 0.0
    if isinstance(trans, dict):
        trans_type = str(trans.get("type") or "")
        trans_dur = max(0.0, min(30.0, _number(trans.get("duration"), 0.0)))
    else:
        trans_type, trans_dur = str(trans or ""), 0.0
    if trans_type and trans_dur > 0 and offset < 1.0 / max(1, fps):
        chain.append(f"fade=t=in:st=0:d={min(trans_dur, dur):.3f}:alpha=1")
    return f"[{idx}:v]" + ",".join(chain) + f"[v{idx}]"


def _render_project_chunk(layout: dict, start_frame: int, end_frame: int, out: Path, cancel=None) -> None:
    fps = layout["fps"]
    w, h = layout["width"], layout["height"]
    start, end = start_frame / fps, end_frame / fps
    dur = end - start
    frames = end_frame - start_frame
    cmd = ["ffmpeg", "-y", "-v", "error", "-f", "lavfi",
           "-i", f"color=c=black:s={w}x{h}:r={fps}:d={dur:.6f}"]
    filters = ["[0:v]format=yuv420p[base]"]
    base = "base"
    text_overlay = bool(layout.get("_text_overlay"))
    visual = [c for c in layout["clips"]
              if c["type"] in _VISUAL and c["start"] < end - 1e-6 and c["end"] > start + 1e-6
              and not (text_overlay and c["type"] == "text")]
    visual.sort(key=lambda c: (c["order"], c["start"], c.get("id") or ""))
    idx = 1
    for clip in visual:
        if clip.get("hidden"):
            continue
        offset = max(0.0, start - clip["start"])
        if clip["type"] == "text":
            cmd += ["-f", "lavfi", "-i", f"color=c=black@0.0:s={w}x{h}:r={fps}:d={dur:.6f}"]
        elif Path(str(clip.get("file") or "")).suffix.lower() in _IMAGE_EXT:
            cmd += ["-loop", "1", "-t", f"{dur + 0.1:.6f}", "-i", str(clip["file"])]
        else:
            seek = clip["in"] + offset * clip["speed"]
            take = dur * clip["speed"] + 0.2
            cmd += ["-ss", f"{seek:.6f}", "-t", f"{take:.6f}", "-i", str(clip["file"])]
        filters.append(_project_visual_filter(idx, clip, layout, dur, offset))
        filters.append(f"[{base}][v{idx}]overlay=0:0:format=auto:eof_action=pass:repeatlast=0[{base}{idx}]")
        base = f"{base}{idx}"
        idx += 1
    filters.append(f"[{base}]format=yuv420p[vout]")
    cmd += ["-filter_complex", ";".join(filters), "-map", "[vout]", "-frames:v", str(frames),
            "-an", "-c:v", "libx264", "-preset", PRESET, "-crf", CRF,
            "-pix_fmt", "yuv420p", "-r", str(fps), str(out)]
    _run(cmd, f"encoding project chunk {start_frame}-{end_frame}", cancel=cancel)


def _render_project_audio(layout: dict, out: Path, cancel=None) -> list[str]:
    settings = layout["settings"]
    total = layout["duration"]
    fps = layout["fps"]
    sr = max(8000, min(192000, int(_number(settings.get("sampleRate"), 48000))))
    channels = 2 if int(_number(settings.get("channels"), 2)) != 1 else 1
    cmd = ["ffmpeg", "-y", "-v", "error"]
    filters, labels, warnings = [], [], []
    idx = 0
    for clip in layout["clips"]:
        if clip["type"] not in _AUDIO or clip["muted"] or clip.get("hidden") or not clip.get("file"):
            continue
        if not Path(str(clip["file"])).is_file():
            continue
        take = clip["duration"] * clip["speed"] + 0.1
        cmd += ["-ss", f"{clip['in']:.6f}", "-t", f"{take:.6f}", "-i", str(clip["file"])]
        chain = [f"atrim=0:{take:.6f}", "asetpts=PTS-STARTPTS"]
        if abs(clip["speed"] - 1.0) > 1e-6:
            chain.append(_atempo(clip["speed"]))
        chain += [f"apad=pad_dur={clip['duration']:.6f}", f"atrim=0:{clip['duration']:.6f}",
                  f"volume={clip['volume'] * clip['trackVolume']:.4f}"]
        delay = max(0, round(clip["start"] * 1000))
        chain.append(f"adelay={delay}|{delay}")
        labels.append(f"a{idx}")
        filters.append(f"[{idx}:a]" + ",".join(chain) + f"[a{idx}]")
        idx += 1
    music = settings.get("musicFile")
    if music:
        if Path(str(music)).is_file():
            cmd += ["-stream_loop", "-1", "-t", f"{total + 0.1:.6f}", "-i", str(music)]
            fade = min(2.0, max(0.0, total / 4))
            filters.append(f"[{idx}:a]volume=0.15,afade=t=in:st=0:d={fade:.3f},"
                           f"afade=t=out:st={max(0.0, total - fade):.3f}:d={fade:.3f}[a{idx}]")
            labels.append(f"a{idx}")
            idx += 1
        else:
            warnings.append(f"music file not found, left out: {Path(str(music)).name}")
    if not labels:
        cmd += ["-f", "lavfi", "-i", f"anullsrc=r={sr}:cl={'mono' if channels == 1 else 'stereo'}"]
        filters.append(f"[0:a]atrim=0:{total:.6f},asetpts=PTS-STARTPTS[aout]")
    elif len(labels) == 1:
        filters.append(f"[{labels[0]}]apad=whole_dur={total:.6f},atrim=0:{total:.6f}[aout]")
    else:
        mix = "".join(f"[{label}]" for label in labels)
        filters.append(f"{mix}amix=inputs={len(labels)}:duration=longest:dropout_transition=0:normalize=0,"
                       f"alimiter=limit=0.95,apad=whole_dur={total:.6f},atrim=0:{total:.6f}[aout]")
    cmd += ["-filter_complex", ";".join(filters), "-map", "[aout]", "-vn",
            "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", str(channels), str(out)]
    _run(cmd, "mixing project audio", cancel=cancel)
    return warnings


def render_project(project: dict, out: str | Path, short_side: int | None = None,
                   on_progress=None, cancel=None) -> dict:
    """Render an editor project snapshot (layered tracks) to a single MP4."""
    def report(value, stage, detail=""):
        if on_progress:
            on_progress(value, stage, detail)

    def check():
        if cancel and cancel():
            raise RenderError("cancelled", 499)

    report(0.02, "validating", "reading project timeline")
    layout = project_layout(project, short_side)
    check()
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_name(f".{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix or '.mp4'}")
    warnings = list(layout["warnings"])
    try:
        with tempfile.TemporaryDirectory(prefix="ytforge-project-") as tmp:
            tmpd = Path(tmp)
            layout["_tmp"] = str(tmpd)
            text_clips = [c for c in layout["clips"] if c["type"] == "text" and not c.get("hidden")]
            if text_clips:
                ass_src = None
                try:
                    ass_text = project_text_ass(layout, text_clips)
                    if ass_text:
                        ass_src = tmpd / "project-text.ass"
                        ass_src.write_text(ass_text, encoding="utf-8")
                except Exception as e:
                    ass_src = None
                    warnings.append(f"text clips fell back to drawtext: {e}")
                if ass_src:
                    overlay, overlay_warnings = None, []
                    if _has_ass_filter():
                        overlay, overlay_warnings = prepare_overlay(ass_src, tmpd)
                    if overlay:
                        layout["_text_overlay"] = str(overlay)
                        warnings += overlay_warnings
                    elif _pillow_can_render(ass_src):
                        layout["_text_overlay"] = str(ass_src)
                        layout["_text_pillow"] = True
                    elif overlay_warnings:
                        warnings += overlay_warnings
                    else:
                        warnings.append("ffmpeg has no libass/ass filter; text clips use drawtext "
                                        "(complex scripts such as Bengali may not shape correctly)")
            chunks = _chunk_frames(layout)
            parts = []
            for i, (a, b) in enumerate(chunks):
                check()
                report(0.08 + 0.68 * i / max(1, len(chunks)), "encoding",
                       f"chunk {i + 1}/{len(chunks)} · {b - a} frames")
                path = tmpd / f"chunk-{i:04d}.mp4"
                _render_project_chunk(layout, a, b, path, cancel=cancel)
                parts.append(path)
            check()
            report(0.78, "joining", f"{len(parts)} chunks")
            listing = tmpd / "chunks.txt"
            listing.write_text("".join(
                f"file '{str(p).replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'\n" for p in parts))
            video = tmpd / "video.mp4"
            _run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                  "-i", str(listing), "-c", "copy", str(video)], "joining project chunks", cancel=cancel)
            check()
            report(0.84, "audio", "mixing project tracks")
            audio = tmpd / "audio.wav"
            warnings += _render_project_audio(layout, audio, cancel=cancel)
            check()
            report(0.94, "finalising", "muxing video and audio")
            text_overlay = layout.get("_text_overlay")
            if text_overlay and layout.get("_text_pillow"):
                report(0.9, "text", "drawing text animation (Pillow)")
                burned, pw = _pillow_burn(video, Path(text_overlay), tmpd, cancel=cancel,
                                          on_progress=lambda f: report(0.9 + 0.04 * f, "text", f"text animation · {int(f * 100)}%"))
                warnings += pw
                if burned:
                    video = burned
                    layout["_text_burned"] = True
                else:
                    layout["_text_overlay"] = None       # nothing was burned: textAnimation must say so
                text_overlay = None
            if text_overlay:
                _run(["ffmpeg", "-y", "-v", "error", "-i", str(video), "-i", str(audio),
                      "-map", "0:v:0", "-map", "1:a:0",
                      "-vf", f"ass=filename='{_ff_path(text_overlay)}'",
                      "-c:v", "libx264", "-preset", PRESET, "-crf", CRF, "-pix_fmt", "yuv420p",
                      "-c:a", "aac", "-b:a", "192k", "-t", f"{layout['duration']:.6f}",
                      "-movflags", "+faststart", str(part)],
                     "finalising project render with text animation", cancel=cancel)
            else:
                _run(["ffmpeg", "-y", "-v", "error", "-i", str(video), "-i", str(audio),
                      "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac",
                      "-b:a", "192k", "-t", f"{layout['duration']:.6f}", "-movflags", "+faststart",
                      str(part)], "finalising project render", cancel=cancel)
        if not part.exists() or part.stat().st_size == 0:
            raise RenderError("render produced no file")
        os.replace(part, out)
    finally:
        part.unlink(missing_ok=True)
    final = probe(out) or {}
    report(1.0, "done", str(out))
    return {
        "video": str(out), "duration": round(final.get("duration") or layout["duration"], 3),
        "aspect": layout["aspect"], "width": layout["width"], "height": layout["height"],
        "fps": layout["fps"], "chunks": len(_chunk_frames(layout)),
        "warnings": warnings, "textAnimation": bool(layout.get("_text_overlay")) or bool(layout.get("_text_burned")),
        "originalAudioMuted": True, "stub": False,
    }


def render(shots: list[dict], audio: str | None, out: str | Path,
           aspect: str | None = None, short_side: int | None = None,
           music: str | None = None, music_volume: float = 0.12,
           duck_music: bool = True, fade_seconds: float = 2.0,
           cuts: list[dict] | None = None, overlay_ass: str | None = None,
           on_progress=None, cancel=None) -> dict:
    """Build the final MP4. `shots` is [{"file", "start", "end"}] (timeline hints); `cuts`
    ([{"file", "start", "dur"}], usually from plan() after an edit) replaces the automatic plan.

    `overlay_ass` is an .ass file with animated on-screen text that is burned into the picture.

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
    _apply_motion(cuts)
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
            overlay_file = None
            overlay_done = False
            pillow_src = None
            if overlay_ass:
                overlay_file, overlay_warnings = prepare_overlay(overlay_ass, tmpd)
                warnings += overlay_warnings
                pillow_src = overlay_file or (Path(str(overlay_ass)) if Path(str(overlay_ass)).is_file() else None)
                if pillow_src and (overlay_file is None or not _has_ass_filter()) and _pillow_can_render(pillow_src):
                    report(0.9, "text", "drawing text animation (Pillow)")
                    burned, pw = _pillow_burn(silent, pillow_src, tmpd, cancel=cancel,
                                              on_progress=lambda f: report(0.9 + 0.02 * f, "text", f"text animation · {int(f * 100)}%"))
                    if burned:
                        warnings[:] = [x for x in warnings if "rendered without text animation" not in x]
                        silent, overlay_file, overlay_done = burned, None, True
                    warnings += pw
            if total:
                report(0.92, "audio", "mixing voiceover" + (" and music" if music_file else ""))

                def attach_audio(duck: bool, overlay: Path | None) -> None:
                    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(silent), "-i", str(audio)]
                    if music_file:
                        cmd += ["-stream_loop", "-1", "-i", str(music_file)]
                    # text animation needs one more video encode; without it the picture is copied untouched
                    vcodec = (["-vf", f"ass=filename='{_ff_path(overlay)}'", "-c:v", "libx264", "-preset", PRESET,
                               "-crf", CRF, "-pix_fmt", "yuv420p"] if overlay else ["-c:v", "copy"])
                    cmd += ["-filter_complex", build_audio_filter(
                                total, music=bool(music_file), duck=duck,
                                music_volume=music_volume, fade=fade_seconds),
                            "-map", "0:v:0", "-map", "[a]", *vcodec,
                            "-c:a", "aac", "-b:a", "192k", "-t", f"{total:.3f}",
                            "-movflags", "+faststart", str(part)]
                    label = "adding the voiceover" + (" and music" if music_file else "") + (" and text animation" if overlay else "")
                    _run(cmd, label, cancel=cancel, expected=total,
                         tick=lambda f: report(0.92 + 0.07 * f, "finishing", f"{label} · {int(f * 100)}%"))

                def attach(duck: bool) -> bool:
                    """Try with the text animation; if this ffmpeg cannot do it (no libass / bad file) use the
                    Pillow fallback, and only then render without."""
                    nonlocal silent
                    if overlay_file:
                        try:
                            attach_audio(duck, overlay_file)
                            return True
                        except RenderError as e:
                            if e.status == 499 or (e.returncode is not None and e.returncode < 0):
                                raise
                            if pillow_src and _pillow_can_render(pillow_src):
                                burned, pw = _pillow_burn(silent, pillow_src, tmpd, cancel=cancel)
                                warnings.extend(pw)
                                if burned:
                                    silent = burned
                                    attach_audio(duck, None)
                                    return True
                            warnings.append("text animation could not be burned in (ffmpeg without libass?); rendered without it")
                    attach_audio(duck, None)
                    return False
                try:
                    overlay_done = attach(used_duck) or overlay_done
                except RenderError as e:
                    # some old ffmpeg builds lack sidechaincompress — retry without ducking, but
                    # never for a killed process (that would just burn the same memory twice)
                    # and never for a cancel
                    if not used_duck or e.status == 499 or (e.returncode is not None and e.returncode < 0):
                        raise
                    used_duck = False
                    warnings.append("ffmpeg could not duck the music; mixed it without ducking")
                    overlay_done = attach(False) or overlay_done
            else:
                def attach_picture(overlay: Path | None) -> None:
                    vcodec = (["-vf", f"ass=filename='{_ff_path(overlay)}'", "-c:v", "libx264", "-preset", PRESET,
                               "-crf", CRF, "-pix_fmt", "yuv420p"] if overlay else ["-c:v", "copy"])
                    label = "finalising the video" + (" and text animation" if overlay else "")
                    _run(["ffmpeg", "-y", "-v", "error", "-i", str(silent), *vcodec,
                          "-movflags", "+faststart", str(part)],
                         label, cancel=cancel, expected=sum(float(c.get("dur") or 0) for c in cuts) or None,
                         tick=lambda f: report(0.92 + 0.07 * f, "finishing", f"{label} · {int(f * 100)}%"))

                if overlay_file:
                    try:
                        attach_picture(overlay_file)
                        overlay_done = True
                    except RenderError as e:
                        if e.status == 499 or (e.returncode is not None and e.returncode < 0):
                            raise
                        burned = None
                        if pillow_src and _pillow_can_render(pillow_src):
                            burned, pw = _pillow_burn(silent, pillow_src, tmpd, cancel=cancel)
                            warnings.extend(pw)
                        if burned:
                            silent = burned
                            overlay_done = True
                        else:
                            warnings.append("text animation could not be burned in (ffmpeg without libass?); rendered without it")
                        attach_picture(None)
                else:
                    attach_picture(None)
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
        "musicDucked": used_duck, "textAnimation": bool(overlay_done),
        "movingCuts": sum(1 for c in cuts if (c.get("motion") or "none") != "none"),
        "stillCuts": sum(1 for c in cuts if _is_still(c.get("file"))),
        "originalAudioMuted": True, "stub": False,
    }
