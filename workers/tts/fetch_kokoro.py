#!/usr/bin/env python3
"""Download the Kokoro model files for the offline voice engine.

    python fetch_kokoro.py            # -> $YT_TTS_MODELS or ~/.cache/ytforge/kokoro
    python fetch_kokoro.py --check    # only report what is there

Files (kokoro-onnx release "model-files-v1.0"):  kokoro-v1.0.onnx (~310-340 MB)  and  voices-v1.0.bin (~27 MB).
Override the source with YT_KOKORO_MODEL_URL / YT_KOKORO_VOICES_URL (mirror, or a smaller quantised model).
The files are written to a temporary name and renamed when complete, so an interrupted download never
leaves a half file that looks valid.
"""
from __future__ import annotations

import argparse
import os
import sys
import urllib.request
from pathlib import Path

import engines

BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
FILES = {
    "kokoro-v1.0.onnx": os.environ.get("YT_KOKORO_MODEL_URL", BASE + "kokoro-v1.0.onnx"),
    "voices-v1.0.bin": os.environ.get("YT_KOKORO_VOICES_URL", BASE + "voices-v1.0.bin"),
}
MIN_BYTES = {"kokoro-v1.0.onnx": 20_000_000, "voices-v1.0.bin": 1_000_000}      # catches an HTML error page saved as a model


def download(url: str, dest: Path) -> None:
    tmp = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "ytforge-fetch-kokoro"})
    with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        while True:
            block = r.read(1 << 20)
            if not block:
                break
            f.write(block)
            done += len(block)
            if total:
                print(f"\r  {dest.name}: {done / 1e6:6.1f} / {total / 1e6:.1f} MB", end="", file=sys.stderr)
    print(file=sys.stderr)
    if tmp.stat().st_size < MIN_BYTES.get(dest.name, 1):
        tmp.unlink(missing_ok=True)
        raise SystemExit(f"{dest.name}: download is too small - wrong URL? ({url})")
    os.replace(tmp, dest)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="only report the state, download nothing")
    ap.add_argument("--force", action="store_true", help="download again even if the files exist")
    args = ap.parse_args()
    d = engines.models_dir()
    d.mkdir(parents=True, exist_ok=True)
    for name, url in FILES.items():
        dest = d / name
        ok = dest.is_file() and dest.stat().st_size >= MIN_BYTES[name]
        print(f"{name}: {'present' if ok else 'missing'} ({dest})")
        if args.check or (ok and not args.force):
            continue
        print(f"  downloading {url}", file=sys.stderr)
        download(url, dest)
    info = engines.KokoroEngine().info()
    print("kokoro ready:", info["ready"], "" if info["ready"] else f"- {info['reason']}")
    return 0 if info["ready"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
