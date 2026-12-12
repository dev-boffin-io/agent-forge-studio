#!/usr/bin/env python3
"""Build ONE `afs-workers` binary (PyInstaller) that contains every worker.   python scripts/build-workers.py
Needs: pip install pyinstaller fastapi uvicorn pydantic pillow cairosvg edge-tts httpx
Output: dist/afs-workers[.exe]   (put it next to the agent-forge-studio binary — the Workers tab finds it there)
Like the studio binary this can't cross-compile: build on each OS. ffmpeg, whisper and blender stay external tools.
Optional modules that cannot be imported (e.g. cairosvg without libcairo on Windows) are left out; the workers fall back
to their built-in renderers instead of failing the build."""
import importlib, os, subprocess, sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
sep = ";" if os.name == "nt" else ":"
cmd = [sys.executable, "-m", "PyInstaller", "--onefile", "--name", "afs-workers", "--noconfirm", "--clean",
       "--distpath", str(root / "dist"), "--workpath", str(root / "dist" / ".pyi-build"), "--specpath", str(root / "dist" / ".pyi-build"),
       "--add-data", f"{root / 'workers'}{sep}workers"]
for m in ["uvicorn.logging", "uvicorn.loops.auto", "uvicorn.protocols.http.auto", "uvicorn.protocols.websockets.auto", "uvicorn.lifespan.on"]:
    cmd += ["--hidden-import", m]
for m in ["PIL", "cairosvg", "edge_tts", "httpx"]:
    try:
        importlib.import_module(m)
    except Exception as e:
        print(f"build-workers: skipping {m} ({e})", file=sys.stderr)
        continue
    cmd += ["--hidden-import", m]
for c in ["cairosvg", "cairocffi", "edge_tts", "tinycss2", "cssselect2"]:
    try:
        importlib.import_module(c)
    except Exception as e:
        print(f"build-workers: skipping {c} ({e})", file=sys.stderr)
        continue
    cmd += ["--collect-all", c]
cmd.append(str(root / "workers" / "afs_workers.py"))
sys.exit(subprocess.call(cmd))
