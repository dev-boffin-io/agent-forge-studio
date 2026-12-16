#!/usr/bin/env python3
"""Build ONE `afs-workers` binary/package containing all five media workers.

    python scripts/build-workers.py --onefile     # dist/afs-workers[.exe]
    python scripts/build-workers.py --onedir      # dist/afs-workers/afs-workers[.exe]

The worker sources are loaded dynamically at runtime, so the whole `workers/` folder is added as
data and every import they use is scanned out of the sources and forced in with
--hidden-import/--collect-all. After PyInstaller finishes, the built launcher runs `check` (one
child process per worker) so a missing module or library fails the build instead of at runtime.

Needs: pip install -r workers/requirements.txt
ffmpeg, whisper and blender stay external tools. Build on each OS; PyInstaller cannot cross-compile."""
from __future__ import annotations

import argparse
import ast
import importlib.util
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKERS = ("tts", "render", "captions", "graphics", "blender", "desktop")
REQUIRED = ("PyInstaller", "fastapi", "uvicorn", "pydantic", "PIL", "edge_tts")
OPTIONAL = ("cairosvg", "cairocffi", "tinycss2", "cssselect2", "defusedxml", "httpx")
HIDDEN = (
    "fastapi", "starlette", "pydantic", "pydantic_core",
    "uvicorn", "uvicorn.logging", "uvicorn.loops.auto", "uvicorn.loops.asyncio",
    "uvicorn.protocols.http.auto", "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.http.httptools_impl", "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_impl", "uvicorn.protocols.websockets.wsproto_impl",
    "uvicorn.lifespan.on", "uvicorn.lifespan.off",
    "PIL", "PIL.Image", "PIL.ImageChops", "PIL.ImageColor", "PIL.ImageDraw",
    "PIL.ImageFilter", "PIL.ImageFont", "PIL.features", "PIL.PngImagePlugin",
    "PIL.JpegImagePlugin", "PIL.GifImagePlugin", "PIL.WebPImagePlugin",
    "edge_tts", "edge_tts.communicate", "edge_tts.exceptions", "edge_tts.util",
    "cairosvg", "cairocffi", "tinycss2", "cssselect2", "defusedxml", "httpx",
)
# Heavy packages that may sit in the same venv (openai-whisper, tensorboard ...) and that PyInstaller can drag in through
# onnxruntime's hooks. No worker imports them (captions calls the whisper CLI as a subprocess), so keep them out of the bundle.
EXCLUDES = ("torch", "torchvision", "torchaudio", "tensorboard", "tensorflow", "triton", "IPython", "matplotlib")
COLLECT_ALL = ("edge_tts", "cairosvg", "cairocffi", "tinycss2", "cssselect2", "defusedxml",
               # optional offline voice (workers/requirements-kokoro.txt); bundled only when installed
               "kokoro_onnx", "espeakng_loader", "phonemizer", "language_tags", "csvw")


def available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, AttributeError, ValueError):
        return False


def local_modules() -> set[str]:
    names = {p.name for p in (ROOT / "workers").iterdir() if p.is_dir() and p.name != "__pycache__"}
    for path in (ROOT / "workers").rglob("*.py"):
        if "__pycache__" not in path.parts:
            names.add(path.stem)
    return names


def discovered_imports() -> set[str]:
    found = set()
    for path in sorted((ROOT / "workers").rglob("*.py")):
        if "__pycache__" in path.parts or path.name.startswith("test_") or path.name == "shell.py":   # shell.py = PyQt6 GUI, run from source
            continue
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                found.add(node.module)
                found.update(f"{node.module}.{alias.name}" for alias in node.names if alias.name != "*")
    return found


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Build the afs-workers launcher with PyInstaller.")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--onefile", action="store_true", help="one self-contained executable (default)")
    mode.add_argument("--onedir", action="store_true", help="one executable plus an _internal folder")
    ap.add_argument("--name", default="afs-workers", help="output name (default: afs-workers)")
    ap.add_argument("--distpath", default="dist", help="output folder (default: dist)")
    ap.add_argument("--workpath", default="dist/.pyi-build", help="PyInstaller work folder")
    ap.add_argument("--specpath", default="dist/.pyi-build", help="PyInstaller spec folder")
    ap.add_argument("--strict", action="store_true", help="fail when an optional dependency is missing")
    ap.add_argument("--no-clean", action="store_true", help="keep PyInstaller's cache")
    ap.add_argument("--no-verify", action="store_true", help="do not run the built launcher's check command")
    ap.add_argument("--log-level", default="WARN", help="PyInstaller log level (default: WARN)")
    return ap.parse_args()


def fail(message: str) -> int:
    print(f"build-workers: {message}", file=sys.stderr)
    return 1


def main() -> int:
    args = parse_args()
    missing_required = [m for m in REQUIRED if not available(m)]
    if missing_required:
        return fail("missing required modules: " + ", ".join(missing_required) +
                    " — run: pip install -r workers/requirements.txt")
    for name in WORKERS:
        if not (ROOT / "workers" / name / "main.py").is_file():
            return fail(f"missing worker source: workers/{name}/main.py")
    if not (ROOT / "workers" / "jobs.py").is_file():
        return fail("missing shared worker module: workers/jobs.py")

    missing_optional = [m for m in OPTIONAL if not available(m)]
    if missing_optional:
        message = "optional modules not installed: " + ", ".join(missing_optional)
        if args.strict:
            return fail(message + " (strict build)")
        print(f"build-workers: warning: {message}; those features will use built-in fallbacks", file=sys.stderr)

    distpath = (ROOT / args.distpath).resolve()
    workpath = (ROOT / args.workpath).resolve()
    specpath = (ROOT / args.specpath).resolve()
    sep = ";" if os.name == "nt" else ":"
    cmd = [sys.executable, "-m", "PyInstaller", "--name", args.name, "--noconfirm",
           "--log-level", args.log_level, "--distpath", str(distpath), "--workpath", str(workpath),
           "--specpath", str(specpath), "--add-data", f"{ROOT / 'workers'}{sep}workers"]
    if args.onedir:
        cmd.append("--onedir")
    else:
        cmd.append("--onefile")
    if not args.no_clean:
        cmd.append("--clean")

    local = local_modules()
    for name in sorted(set(HIDDEN) | discovered_imports()):
        root = name.split(".")[0]
        if name == "__future__" or name == "workers" or name.startswith("workers.") or root in local:
            continue
        if available(name):
            cmd += ["--hidden-import", name]
    for name in ("uvicorn", "PIL"):
        if available(name):
            cmd += ["--collect-submodules", name]
    for name in COLLECT_ALL:
        if available(name):
            cmd += ["--collect-all", name]
    for name in EXCLUDES:
        cmd += ["--exclude-module", name]
    if available("edge_tts"):
        cmd += ["--copy-metadata", "edge-tts"]
    cmd.append(str(ROOT / "workers" / "afs_workers.py"))

    print("build-workers: " + " ".join(cmd), file=sys.stderr)
    code = subprocess.call(cmd)
    if code:
        return code

    exe = distpath / (args.name + ".exe" if os.name == "nt" else args.name)
    if args.onedir:
        exe = exe / exe.name
    if not exe.is_file():
        return fail(f"PyInstaller finished but {exe} is missing")
    print(f"build-workers: built {exe}", file=sys.stderr)

    if not args.no_verify:
        print("build-workers: verifying all five workers import inside the build", file=sys.stderr)
        check = subprocess.run([str(exe), "check"], cwd=ROOT, timeout=180)
        if check.returncode:
            return fail("the built launcher failed its worker check")
    return 0


if __name__ == "__main__":
    sys.exit(main())
