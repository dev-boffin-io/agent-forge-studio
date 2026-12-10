"""Blender worker core: renders 3D / cinematic / VFX shots with headless Blender, then encodes with ffmpeg.

Stdlib only (no FastAPI) so it can be unit-tested directly; main.py is the thin HTTP/job layer.

Source (what to render) — at least one of:
  scene        JSON scene spec (objects, lights, camera, orbit/keyframes, background...) built by driver.py
  script       inline Blender Python (bpy) that builds/changes the scene       (arbitrary code: same trust level as `bash`)
  scriptFile   path to such a script
  blendFile    an existing .blend (may be combined with script / scriptFile / scene)

Device: `device` auto (default) | gpu | cpu. Auto uses the first working Cycles GPU backend (OPTIX, CUDA, HIP, METAL, ONEAPI)
and falls back to a CPU profile (fewer samples, lower default resolution, adaptive sampling + denoising).
`budgetMinutes` lets the render lower samples frame by frame so the whole job fits the time you give it.
"""
from __future__ import annotations

import glob
import json
import math
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
DRIVER = HERE / "driver.py"
sys.path.insert(0, str(HERE.parent))
from jobs import JobError  # noqa: E402

VIDEO_FORMATS = ("mp4", "webm", "mov")
STILL_FORMATS = ("png", "jpg", "jpeg", "exr", "tif")
FORMATS = VIDEO_FORMATS + ("png-seq",) + STILL_FORMATS
QUALITIES = ("draft", "balanced", "high")
ENGINES = ("auto", "cycles", "eevee", "workbench")
DEVICES = ("auto", "gpu", "cpu")
OBJECT_TYPES = ("cube", "sphere", "plane", "cylinder", "cone", "torus", "monkey", "text", "import")
LIGHT_TYPES = ("sun", "point", "spot", "area")

MAX_PX = int(os.environ.get("YT_BLENDER_MAX_PX", "4096"))
MAX_FRAMES = int(os.environ.get("YT_BLENDER_MAX_FRAMES", "20000"))
MAX_SCRIPT_BYTES = int(os.environ.get("YT_BLENDER_MAX_SCRIPT_BYTES", str(1024 * 1024)))
MAX_OBJECTS = int(os.environ.get("YT_BLENDER_MAX_OBJECTS", "500"))
TIMEOUT_MIN = float(os.environ.get("YT_BLENDER_TIMEOUT_MIN", "240"))   # 0 = no limit

_probe_cache: dict = {}


# ------------------------------------------------------------------ discovery
def find_blender() -> str | None:
    env = os.environ.get("YT_BLENDER_BIN")
    if env and Path(env).exists():
        return env
    found = shutil.which("blender")
    if found:
        return found
    candidates = []
    if os.name == "nt":
        for root in (os.environ.get("ProgramFiles", r"C:\Program Files"), os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")):
            candidates += sorted(glob.glob(os.path.join(root, "Blender Foundation", "Blender *", "blender.exe")), reverse=True)
    else:
        candidates += ["/Applications/Blender.app/Contents/MacOS/Blender", "/usr/bin/blender", "/usr/local/bin/blender",
                       "/snap/bin/blender", "/opt/blender/blender"]
    return next((c for c in candidates if Path(c).exists()), None)


def find_ffmpeg() -> str | None:
    return os.environ.get("YT_FFMPEG_BIN") or shutil.which("ffmpeg")


def blender_version(binary: str) -> str | None:
    try:
        r = subprocess.run([binary, "-b", "--version"], capture_output=True, text=True, timeout=30)
        m = re.search(r"Blender\s+([0-9][^\s]*)", r.stdout or "")
        return m.group(1) if m else None
    except Exception:
        return None


def probe_devices(binary: str, force: bool = False) -> dict:
    """Ask Blender itself which Cycles GPU backends/devices it can use (cached; takes a few seconds)."""
    if not force and binary in _probe_cache:
        return _probe_cache[binary]
    tmp = Path(tempfile.mkdtemp(prefix="afj-probe-"))
    try:
        cfg = {"mode": "probe", "report": str(tmp / "probe.json")}
        (tmp / "cfg.json").write_text(json.dumps(cfg), encoding="utf-8")
        r = subprocess.run([binary, "-b", "--factory-startup", "-noaudio", "--python-exit-code", "1", "-P", str(DRIVER), "--", str(tmp / "cfg.json")],
                           capture_output=True, text=True, timeout=90)
        rep = tmp / "probe.json"
        if r.returncode != 0 or not rep.is_file():
            out = {"gpu": False, "backends": {}, "error": (r.stdout + r.stderr)[-400:]}
        else:
            out = json.loads(rep.read_text(encoding="utf-8"))
    except Exception as e:
        out = {"gpu": False, "backends": {}, "error": str(e)}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    _probe_cache[binary] = out
    return out


def health(probe: bool = False) -> dict:
    binary = find_blender()
    body = {"ok": True, "blender": binary, "ffmpeg": find_ffmpeg(), "formats": list(FORMATS), "qualities": list(QUALITIES),
            "engines": list(ENGINES), "cpuCount": os.cpu_count()}
    if binary:
        body["version"] = blender_version(binary)
        if probe:
            body["devices"] = probe_devices(binary)
    else:
        body["note"] = "Blender not found: install it (apt install blender / Blender Foundation installer) or set YT_BLENDER_BIN"
    return body


# ------------------------------------------------------------------ validation
def _num(v, name, lo=None, hi=None, integer=False):
    if v is None:
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise JobError(f"{name} must be a number", 422)
    if not math.isfinite(x) or (lo is not None and x < lo) or (hi is not None and x > hi):
        raise JobError(f"{name} out of range" + (f" ({lo}..{hi})" if lo is not None or hi is not None else ""), 422)
    return int(round(x)) if integer else x


def _vec(v, name):
    if v is None:
        return
    if not isinstance(v, (list, tuple)) or len(v) != 3 or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in v):
        raise JobError(f"{name} must be [x, y, z] numbers", 422)


def _keys(keys, name):
    if keys is None:
        return 0
    if not isinstance(keys, list) or len(keys) > 5000:
        raise JobError(f"{name} must be a list of at most 5000 keyframes", 422)
    for i, k in enumerate(keys):
        if not isinstance(k, dict) or not isinstance(k.get("frame"), (int, float)):
            raise JobError(f"{name}[{i}] needs a numeric frame", 422)
        for f in ("location", "rotation", "scale", "lookAt"):
            _vec(k.get(f), f"{name}[{i}].{f}")
    return len(keys)


def validate_scene(spec) -> list[str]:
    """Reject malformed JSON scene specs early (before Blender starts). Returns warnings."""
    if not isinstance(spec, dict):
        raise JobError("scene must be an object", 422)
    warnings: list[str] = []
    objs = spec.get("objects") or []
    lights = spec.get("lights") or []
    if not isinstance(objs, list) or not isinstance(lights, list) or len(objs) + len(lights) > MAX_OBJECTS:
        raise JobError(f"scene.objects / scene.lights must be lists with at most {MAX_OBJECTS} entries in total", 422)
    for i, o in enumerate(objs):
        if not isinstance(o, dict):
            raise JobError(f"objects[{i}] must be an object", 422)
        t = str(o.get("type", "cube")).lower()
        if t not in OBJECT_TYPES:
            raise JobError(f"objects[{i}].type \"{t}\" is not one of {', '.join(OBJECT_TYPES)}", 422)
        if t == "import" and not o.get("file"):
            raise JobError(f"objects[{i}] of type import needs a file", 422)
        if t == "import" and not Path(str(o["file"])).is_file():
            raise JobError(f"objects[{i}].file not found: {o['file']}", 422)
        for f in ("location", "rotation"):
            _vec(o.get(f), f"objects[{i}].{f}")
        if not isinstance(o.get("scale", 1), (int, float, list, tuple)):
            raise JobError(f"objects[{i}].scale must be a number or [x,y,z]", 422)
        if isinstance(o.get("scale"), (list, tuple)):
            _vec(o["scale"], f"objects[{i}].scale")
        _keys(o.get("animate"), f"objects[{i}].animate")
    for i, l in enumerate(lights):
        if not isinstance(l, dict) or str(l.get("type", "point")).lower() not in LIGHT_TYPES:
            raise JobError(f"lights[{i}].type must be one of {', '.join(LIGHT_TYPES)}", 422)
        for f in ("location", "rotation", "lookAt"):
            _vec(l.get(f), f"lights[{i}].{f}")
        _keys(l.get("animate"), f"lights[{i}].animate")
    cam = spec.get("camera")
    if cam is not None:
        if not isinstance(cam, dict):
            raise JobError("camera must be an object", 422)
        for f in ("location", "rotation", "lookAt"):
            _vec(cam.get(f), f"camera.{f}")
        _keys(cam.get("animate"), "camera.animate")
        orbit = cam.get("orbit")
        if orbit is not None:
            if not isinstance(orbit, dict):
                raise JobError("camera.orbit must be an object", 422)
            _vec(orbit.get("center"), "camera.orbit.center")
            for f in ("radius", "height", "startDeg", "endDeg", "startFrame", "endFrame", "step"):
                _num(orbit.get(f), f"camera.orbit.{f}")
    else:
        warnings.append("no camera given: a default camera looking at the origin is used")
    known = {"objects", "lights", "camera", "background", "ground"}
    extra = sorted(set(spec) - known)
    if extra:
        warnings.append("scene keys ignored: " + ", ".join(extra))
    return warnings


def normalize(req: dict) -> dict:
    """Validate the request and fill defaults. Raises JobError(422) with a readable message."""
    r = dict(req or {})
    sources = [k for k in ("scene", "script", "scriptFile", "blendFile") if r.get(k)]
    if not sources:
        raise JobError("give one of scene, script, scriptFile or blendFile", 422)
    if r.get("scene") and (r.get("script") or r.get("scriptFile")):
        raise JobError("use either scene or script/scriptFile, not both", 422)
    if r.get("script") and r.get("scriptFile"):
        raise JobError("give script or scriptFile, not both", 422)
    warnings: list[str] = []
    if r.get("scene"):
        warnings += validate_scene(r["scene"])
    if r.get("script") and len(str(r["script"]).encode("utf-8")) > MAX_SCRIPT_BYTES:
        raise JobError("script is too large", 422)
    for k in ("scriptFile", "blendFile", "audio"):
        if r.get(k) and not Path(str(r[k])).is_file():
            raise JobError(f"{k} not found: {r[k]}", 422)
    if not r.get("out") or not os.path.isabs(str(r["out"])):
        raise JobError("out must be an absolute path", 422)

    out = Path(str(r["out"]))
    ext = out.suffix.lower().lstrip(".")
    fmt = str(r.get("format") or (ext if ext in FORMATS else "") or ("png" if r.get("mode") == "still" else "mp4")).lower().lstrip(".")
    if fmt not in FORMATS:
        raise JobError(f'unsupported format "{fmt}" (use {", ".join(FORMATS)})', 422)
    mode = "still" if fmt in STILL_FORMATS else "video"
    if r.get("mode") == "still" and mode != "still":
        raise JobError("mode still needs an image format (png, jpg, exr, tif)", 422)
    if fmt == "png-seq":
        out = out.with_suffix("") if out.suffix else out
    elif out.suffix.lower().lstrip(".") != fmt:
        out = out.with_suffix("." + fmt)
    r["out"], r["format"], r["mode"] = str(out), fmt, mode

    for key, allowed in (("quality", QUALITIES), ("engine", ENGINES), ("device", DEVICES)):
        if r.get(key) is not None and str(r[key]).lower() not in allowed:
            raise JobError(f"{key} must be one of {', '.join(allowed)}", 422)
        if r.get(key) is not None:
            r[key] = str(r[key]).lower()
    r["width"] = _num(r.get("width"), "width", 16, MAX_PX, True)
    r["height"] = _num(r.get("height"), "height", 16, MAX_PX, True)
    r["fps"] = _num(r.get("fps"), "fps", 1, 120)
    r["samples"] = _num(r.get("samples"), "samples", 1, 20000, True)
    r["frameStart"] = _num(r.get("frameStart"), "frameStart", 0, 10_000_000, True)
    r["frameEnd"] = _num(r.get("frameEnd"), "frameEnd", 0, 10_000_000, True)
    r["frameStep"] = _num(r.get("frameStep"), "frameStep", 1, 1000, True)
    r["frame"] = _num(r.get("frame"), "frame", 0, 10_000_000, True)
    r["threads"] = _num(r.get("threads"), "threads", 1, 512, True)
    r["budgetMinutes"] = _num(r.get("budgetMinutes"), "budgetMinutes", 0.1, 100000)
    if r.get("duration") is not None:                         # seconds -> frame range (needs fps; default 24)
        dur = _num(r["duration"], "duration", 0.04, 100000)
        fps = r["fps"] or 24
        r["fps"] = fps
        start = r["frameStart"] if r["frameStart"] is not None else 1
        r["frameStart"] = start
        r["frameEnd"] = start + max(1, int(round(dur * fps))) - 1
    if r["frameStart"] is not None and r["frameEnd"] is not None and r["frameEnd"] < r["frameStart"]:
        raise JobError("frameEnd must be >= frameStart", 422)
    if r["frameStart"] is not None and r["frameEnd"] is not None:
        n = (r["frameEnd"] - r["frameStart"]) // (r["frameStep"] or 1) + 1
        if mode == "video" and n > MAX_FRAMES:
            raise JobError(f"too many frames ({n}); the limit is {MAX_FRAMES}", 422)
    r["warnings"] = warnings
    return r


# ------------------------------------------------------------------ running Blender
class _Reader(threading.Thread):
    """Reads a process' combined output (split on \\r and \\n: Blender updates its status line with \\r)."""

    def __init__(self, stream, q):
        super().__init__(daemon=True)
        self.stream, self.q = stream, q

    def run(self):
        buf = b""
        try:
            while True:
                chunk = os.read(self.stream.fileno(), 4096)
                if not chunk:
                    break
                buf += chunk
                parts = re.split(rb"[\r\n]+", buf)
                buf = parts.pop()
                for p in parts:
                    if p:
                        self.q.put(p.decode("utf-8", "replace"))
        except Exception:
            pass
        if buf:
            self.q.put(buf.decode("utf-8", "replace"))
        self.q.put(None)


def _kill(proc):
    try:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    except Exception:
        pass


_FRAME_RE = re.compile(r"^AFJ_FRAME (\d+) (\d+) ([0-9.]+)")
_SAMPLE_RE = re.compile(r"Sample (\d+)/(\d+)")


def _supervise(proc, update, lines_out, stage_lo, stage_hi, timeout_s, label, on_line=None):
    """Poll a running process: drain its output, report progress, honour cancel and timeout. Returns the exit code."""
    q: queue.Queue = queue.Queue()
    reader = _Reader(proc.stdout, q)
    reader.start()
    try:
        return _supervise_loop(proc, update, lines_out, q, timeout_s, label, on_line)
    finally:
        reader.join(timeout=2)
        try:
            proc.stdout.close()
        except Exception:
            pass


def _supervise_loop(proc, update, lines_out, q, timeout_s, label, on_line):
    deadline = time.time() + timeout_s if timeout_s else None
    done_reader = False
    while True:
        try:
            line = q.get(timeout=0.25)
            if line is None:
                done_reader = True
            else:
                lines_out.append(line)
                if len(lines_out) > 400:
                    del lines_out[:200]
                if on_line:
                    on_line(line)
        except queue.Empty:
            pass
        if update is not None and getattr(update, "cancelled", None) and update.cancelled():
            _kill(proc)
            raise JobError("cancelled", 499)
        if deadline and time.time() > deadline:
            _kill(proc)
            raise JobError(f"{label} timed out after {timeout_s / 60:.0f} minutes (raise YT_BLENDER_TIMEOUT_MIN or lower quality/frames)", 504)
        if done_reader and proc.poll() is not None:
            break
        if done_reader:
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _kill(proc)
            break
    return proc.returncode


def _tail(lines, n=14):
    keep = [l for l in lines if l.strip() and not l.startswith("AFJ_")]
    return "\n".join(keep[-n:])


def _build_cmd_cfg(r: dict, work: Path, frames_dir: Path) -> dict:
    cfg = {k: r.get(k) for k in ("scene", "mode", "engine", "device", "quality", "samples", "width", "height", "fps", "frameStart",
                                 "frameEnd", "frameStep", "frame", "threads", "denoise", "transparent", "motionBlur", "look",
                                 "persistentData", "resolutionPercent", "blendFile") if r.get(k) is not None}
    cfg["mode"] = r["mode"]
    cfg["report"] = str(work / "report.json")
    cfg["framesDir"] = str(frames_dir)
    cfg["stillBase"] = str(work / "still")
    cfg["imageFormat"] = r["format"] if r["mode"] == "still" else "png"
    if r.get("budgetMinutes"):
        cfg["budgetSeconds"] = float(r["budgetMinutes"]) * 60.0
    if r.get("script"):
        cfg["scriptSource"] = str(r["script"])
        cfg["scriptPath"] = "<script>"
    elif r.get("scriptFile"):
        cfg["scriptSource"] = Path(r["scriptFile"]).read_text(encoding="utf-8")
        cfg["scriptPath"] = str(r["scriptFile"])
    if r.get("saveBlend") is not False and r.get("mode") == "video":
        cfg["saveBlend"] = str(Path(r["out"]).with_suffix(".blend")) if r["format"] != "png-seq" else str(Path(r["out"]).parent / (Path(r["out"]).name + ".blend"))
    elif r.get("saveBlend") is not False:
        cfg["saveBlend"] = str(Path(r["out"]).with_suffix(".blend"))
    return cfg


def _encode_cmd(ffmpeg, r, frames_dir, start, fps, out_tmp, has_audio):
    fmt = r["format"]
    quality = r.get("quality") or "balanced"
    crf = {"draft": "26", "balanced": "21", "high": "17"}[quality]
    preset = "veryfast" if quality == "draft" else ("medium" if quality == "balanced" else "slow")
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           "-framerate", str(fps), "-start_number", str(start), "-i", str(frames_dir / "f_%04d.png")]
    if has_audio:
        cmd += ["-i", str(r["audio"])]
    transparent = bool(r.get("transparent"))
    if fmt == "webm":
        cmd += ["-c:v", "libvpx-vp9", "-crf", "32" if quality == "draft" else "28", "-b:v", "0", "-row-mt", "1",
                "-pix_fmt", "yuva420p" if transparent else "yuv420p"]
        if has_audio:
            cmd += ["-c:a", "libopus"]
    elif fmt == "mov" and transparent:
        cmd += ["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le"]
        if has_audio:
            cmd += ["-c:a", "pcm_s16le"]
    else:
        cmd += ["-c:v", "libx264", "-preset", preset, "-crf", crf, "-pix_fmt", "yuv420p"]
        if fmt == "mp4":
            cmd += ["-movflags", "+faststart"]
        if has_audio:
            cmd += ["-c:a", "aac", "-b:a", "192k"]
    if has_audio:
        cmd += ["-shortest"]
    cmd += ["-f", {"mp4": "mp4", "webm": "webm", "mov": "mov"}[fmt], str(out_tmp)]
    return cmd


def run(req: dict, update=None) -> dict:
    """Render one job. `update(value, stage, detail)` reports progress; `update.cancelled()` is polled."""
    update = update or (lambda *a, **k: None)
    r = normalize(req)
    binary = find_blender()
    if not binary:
        raise JobError("Blender was not found on this machine. Install it (apt install blender, or the Blender Foundation installer) "
                       "or set YT_BLENDER_BIN to the blender executable.", 503)
    ffmpeg = find_ffmpeg()
    if r["mode"] == "video" and r["format"] != "png-seq" and not ffmpeg:
        raise JobError("ffmpeg is needed to encode the video (or use format png-seq / a still image format)", 503)

    out = Path(r["out"])
    out.parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=".blender-", dir=str(out.parent)))
    frames_dir = out if r["format"] == "png-seq" else work / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    started = time.time()
    lines: list[str] = []
    state = {"device": None, "stage": "loading", "done": 0, "total": None}
    try:
        cfg = _build_cmd_cfg(r, work, frames_dir)
        (work / "cfg.json").write_text(json.dumps(cfg), encoding="utf-8")
        cmd = [binary, "-b", "--factory-startup", "-noaudio", "--python-exit-code", "1"]
        threads = r.get("threads") or int(os.environ.get("YT_BLENDER_THREADS", "0") or 0)
        if threads:
            cmd += ["-t", str(threads)]
        if r.get("blendFile"):
            cmd.insert(2, str(r["blendFile"]))
        cmd += ["-P", str(DRIVER), "--", str(work / "cfg.json")]

        update(0.02, "starting", "starting Blender")

        def on_line(line):
            m = _FRAME_RE.match(line)
            if m:
                done, total, sec = int(m.group(1)), int(m.group(2)), float(m.group(3))
                state["done"], state["total"] = done, total
                remaining = (time.time() - render_t0) / max(1, done) * (total - done)
                update(0.08 + 0.77 * done / max(1, total), "rendering", f"frame {done}/{total} ({sec:.1f}s/frame, ~{remaining / 60:.1f} min left)")
                return
            if line.startswith("AFJ_DEVICE "):
                try:
                    state["device"] = json.loads(line[len("AFJ_DEVICE "):])
                    d = state["device"]
                    update(0.06, "rendering", f"{d.get('device')} {d.get('backend') or ''} {d.get('engine')} {d.get('samples')} samples")
                except Exception:
                    pass
                return
            if line.startswith("AFJ_STAGE "):
                state["stage"] = line[len("AFJ_STAGE "):].strip()
                if state["stage"] in ("loading", "building", "script"):
                    update(0.04, state["stage"], state["stage"])
                return
            m = _SAMPLE_RE.search(line)
            if m and state["total"] is not None or (m and r["mode"] == "still"):
                a, b = int(m.group(1)), max(1, int(m.group(2)))
                if r["mode"] == "still":
                    update(0.08 + 0.85 * a / b, "rendering", f"sample {a}/{b}")
                else:
                    total = state["total"] or 1
                    update(0.08 + 0.77 * (state["done"] + a / b) / total, "rendering",
                           f"frame {state['done'] + 1}/{total}, sample {a}/{b}")

        render_t0 = time.time()
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=str(work))
        code = _supervise(proc, update, lines, 0.05, 0.85, TIMEOUT_MIN * 60 if TIMEOUT_MIN > 0 else 0, "Blender", on_line)
        if code != 0:
            raise JobError("Blender failed (exit %s):\n%s" % (code, _tail(lines)), 500)
        report_path = work / "report.json"
        if not report_path.is_file():
            raise JobError("Blender finished without a report:\n" + _tail(lines), 500)
        report = json.loads(report_path.read_text(encoding="utf-8"))
        warnings = list(r["warnings"]) + list(report.get("warnings") or [])

        result = {"format": r["format"], "engine": report.get("engine"), "device": report.get("device"),
                  "backend": report.get("backend"), "deviceNames": report.get("names"), "samples": report.get("samples"),
                  "finalSamples": report.get("finalSamples"), "width": report.get("width"), "height": report.get("height"),
                  "fps": report.get("fps"), "blender": report.get("blenderVersion")}

        if r["mode"] == "still":
            produced = sorted(work.glob("still.*"))
            if not produced:
                raise JobError("Blender produced no image:\n" + _tail(lines), 500)
            final = out
            tmp_final = out.with_name(out.name + ".part")
            shutil.move(str(produced[0]), str(tmp_final))
            os.replace(tmp_final, final)
            result.update({"out": str(final), "frames": 1})
        elif r["format"] == "png-seq":
            n = len(list(frames_dir.glob("f_*.png")))
            if not n:
                raise JobError("Blender produced no frames:\n" + _tail(lines), 500)
            result.update({"out": str(out), "frames": n, "pattern": "f_%04d.png"})
        else:
            frames = sorted(frames_dir.glob("f_*.png"))
            if not frames:
                raise JobError("Blender produced no frames:\n" + _tail(lines), 500)
            first = int(re.search(r"f_(\d+)\.png$", frames[0].name).group(1))
            fps = report.get("fps") or r.get("fps") or 24
            has_audio = bool(r.get("audio"))
            part = out.with_name("." + out.name + ".part")
            update(0.86, "encoding", f"encoding {len(frames)} frames")
            enc: list[str] = []
            n_frames = len(frames)

            def on_enc(line):
                m = re.match(r"frame=(\d+)", line)
                if m:
                    update(0.86 + 0.12 * min(1.0, int(m.group(1)) / max(1, n_frames)), "encoding", f"encoding {m.group(1)}/{n_frames}")

            ep = subprocess.Popen(_encode_cmd(ffmpeg, r, frames_dir, first, fps, part, has_audio), stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
            ecode = _supervise(ep, update, enc, 0.86, 0.98, 3600, "ffmpeg", on_enc)
            if ecode != 0 or not part.is_file():
                part.unlink(missing_ok=True)
                raise JobError("ffmpeg failed:\n" + _tail(enc), 500)
            os.replace(part, out)
            result.update({"out": str(out), "frames": n_frames, "duration": round(n_frames / float(fps), 3)})
        blend = cfg.get("saveBlend")
        if blend and Path(blend).is_file():
            result["blend"] = blend
        result["bytes"] = out.stat().st_size if out.is_file() else None
        result["seconds"] = round(time.time() - started, 1)
        result["warnings"] = warnings
        update(1.0, "done", "done")
        return result
    finally:
        keep = bool(r.get("keepFrames"))
        if r["format"] == "png-seq" or keep:
            if keep and r["format"] != "png-seq":
                dest = out.with_name(out.stem + "-frames")
                try:
                    if frames_dir.exists():
                        shutil.move(str(frames_dir), str(dest))
                except Exception:
                    pass
        shutil.rmtree(work, ignore_errors=True)
