#!/usr/bin/env python3
"""afs-workers — one launcher for every agent-forge-studio media worker.

    afs-workers list                       # name, default port, folder
    afs-workers run tts                    # run ONE worker in the foreground (what the studio's Workers tab spawns)
    afs-workers run render --port 9102 --host 127.0.0.1
    afs-workers run tts --check            # import one worker and exit (build/CI smoke test)
    afs-workers check                      # import every worker; non-zero exit if any fails
    afs-workers all                        # run every media worker, each in its own child process; Ctrl+C stops all
                                           # (the `desktop` worker is only started by name: `afs-workers all desktop`)

Each worker still runs as its own process (render/graphics/blender all have a module called `core`, so they can't share
one interpreter). The studio binary starts/stops them through `afs-workers run <name>` — see lib/workers.js.

From source:   python workers/afs_workers.py run tts
As a binary:   python scripts/build-workers.py --onefile   ->  dist/afs-workers[.exe]
Or a folder:   python scripts/build-workers.py --onedir    ->  dist/afs-workers/afs-workers[.exe]
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import signal
import subprocess
import sys
from pathlib import Path

WORKERS = {            # name -> default port
    "tts": 8101,
    "render": 8102,
    "captions": 8103,
    "graphics": 8104,
    "blender": 8105,
    "desktop": 8106,       # screen + mouse/keyboard control; never part of `all` (it needs a display and the PyQt6 shell)
}

if False:  # pragma: no cover — never runs; lets PyInstaller see what the worker sources import
    import asyncio, ast, copy, functools, glob, hashlib, json, math, queue, random, re, shutil  # noqa: E401
    import tempfile, threading, time, uuid, weakref, xml.etree.ElementTree, xml.sax.saxutils  # noqa: E401
    import fastapi, pydantic, uvicorn  # noqa: E401
    import base64, hmac, io, secrets, dataclasses  # noqa: E401   (desktop worker)
    try:
        import PIL, cairosvg, edge_tts, httpx  # noqa: E401
    except ImportError:
        pass
    try:
        import mss, pyautogui  # noqa: E401   (desktop worker, Windows)
    except ImportError:
        pass


def root() -> Path:
    """Folder that holds jobs.py and the per-worker folders (the PyInstaller bundle's `workers/` when frozen)."""
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent)) / "workers"
    return Path(__file__).resolve().parent


def load_app(name: str):
    folder = root() / name
    if not (folder / "main.py").is_file():
        raise SystemExit(f"afs-workers: no such worker '{name}' (have: {', '.join(WORKERS)})")
    for p in (str(folder), str(root())):          # workers do `import core` / `import jobs`
        if p not in sys.path:
            sys.path.insert(0, p)
    spec = importlib.util.spec_from_file_location("main", folder / "main.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["main"] = mod
    spec.loader.exec_module(mod)
    return mod.app


def run_one(name: str, host: str, port: int) -> None:
    import uvicorn
    app = load_app(name)
    uvicorn.run(app, host=host, port=port, log_level=os.environ.get("AFS_LOG_LEVEL", "info"))


def self_cmd(*args: str) -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, *args]
    return [sys.executable, str(Path(__file__).resolve()), *args]


def check_one(name: str) -> None:
    load_app(name)
    print(f"{name}: ok", flush=True)


def check_all() -> int:
    failed = [name for name in WORKERS if subprocess.run(self_cmd("run", name, "--check"), timeout=120).returncode]
    if failed:
        print(f"afs-workers: worker import failed: {', '.join(failed)}", file=sys.stderr)
        return 1
    print(f"afs-workers: all {len(WORKERS)} workers import OK", flush=True)
    return 0


def run_all(host: str, only: list[str]) -> int:
    names = only or [n for n in WORKERS if n != "desktop"]
    kids = {n: subprocess.Popen(self_cmd("run", n, "--host", host, "--port", str(WORKERS[n]))) for n in names}
    print("afs-workers: " + ", ".join(f"{n}:{WORKERS[n]}" for n in kids), flush=True)

    def stop(*_):
        for k in kids.values():
            if k.poll() is None:
                k.terminate()
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    for k in kids.values():
        k.wait()
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="afs-workers", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    sub.add_parser("check")
    r = sub.add_parser("run")
    r.add_argument("name", choices=list(WORKERS))
    r.add_argument("--host", default="127.0.0.1")
    r.add_argument("--port", type=int)
    r.add_argument("--check", action="store_true", help="import the worker and exit")
    a = sub.add_parser("all")
    a.add_argument("--host", default="127.0.0.1")
    a.add_argument("only", nargs="*", help="subset of workers (default: all)")
    args = ap.parse_args(argv)
    if args.cmd == "list":
        for n, p in WORKERS.items():
            print(f"{n}\t{p}")
        return 0
    if args.cmd == "check":
        return check_all()
    if args.cmd == "run":
        if args.check:
            check_one(args.name)
        else:
            run_one(args.name, args.host, args.port or WORKERS[args.name])
        return 0
    return run_all(args.host, args.only)


if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()
    sys.exit(main())
