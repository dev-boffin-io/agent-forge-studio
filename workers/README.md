# Media workers

Auto-Forge runs its media pipeline in five small FastAPI services. All Python dependencies live in
[`requirements.txt`](requirements.txt); there are no per-worker requirements files.

| Worker | Port | Required | What it does |
| --- | --- | --- | --- |
| `tts` | 8101 | yes | Voiceovers via edge-tts, expressive voices, dialogue and generated music |
| `render` | 8102 | yes | Final video assembly, editor project renders, thumbnails, proxies and waveforms |
| `captions` | 8103 | yes | SRT, VTT and word-level captions through a Whisper CLI |
| `graphics` | 8104 | optional | SVG/PNG/JPG/WEBP/GIF images and animated story scenes |
| `blender` | 8105 | optional | 3D, cinematic and VFX renders with headless Blender |
| `desktop` | 8106 | optional | Screen capture + mouse/keyboard on a Windows PC, behind a PyQt6 shell (Stop button, confirmations, hotkey). See [`desktop/README.md`](desktop/README.md) |

External tools stay external: `ffmpeg`/`ffprobe` (all video work), a Whisper CLI for captions, and
Blender for the 3D worker. See the main [README](../README.md) and
[`blender/README.md`](blender/README.md) for GPU and Termux notes.

## Install

From the repository root:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r workers/requirements.txt
```

Or with make:

```bash
make worker-deps
```

`requirements.txt` includes the worker runtime, `httpx` for the API tests, and PyInstaller for
building the standalone `afs-workers` launcher.

## Run the workers

Start each worker from the repository root, in its own terminal:

```bash
(cd workers/tts      && uvicorn main:app --host 127.0.0.1 --port 8101)
(cd workers/render   && uvicorn main:app --host 127.0.0.1 --port 8102)
(cd workers/captions && uvicorn main:app --host 127.0.0.1 --port 8103)
(cd workers/graphics && uvicorn main:app --host 127.0.0.1 --port 8104)   # optional
(cd workers/blender  && uvicorn main:app --host 127.0.0.1 --port 8105)   # optional, needs Blender
python workers/desktop/shell.py                                           # optional, Windows PC: starts the desktop worker (8106) + safety shell
```

The studio's **Workers** tab can also start, stop and tail them. It uses one launcher,
`afs-workers`, which runs the same sources from a checkout.

## Build the launcher

```bash
make worker           # one self-contained dist/afs-workers
make worker-onedir    # executable plus an _internal folder
```

The build bundles all five workers and verifies them with `afs-workers check`. Put the result next
to the studio binary, or point `AFS_WORKERS_BIN` / `workersBin` at it. Release downloads use names
like `afs-workers-linux-x64`; keep the matching file next to the studio binary.

## Tests

Install the requirements above first, then run each suite from its worker folder:

```bash
(cd workers && python -m unittest test_jobs)

(cd workers/render && python -m unittest test_core test_overlay_pillow test_api)
(cd workers/tts && python -m unittest test_langvoice test_api test_expressive)
(cd workers/captions && python -m unittest test_api)
(cd workers/graphics && python -m unittest test_core test_scene test_api)
(cd workers/blender && python -m unittest test_core test_driver test_api)
```

The render tests need `ffmpeg`/`ffprobe` on `PATH`. Blender's own tests use a fake binary and do
not need Blender installed. The graphics worker prefers `cairosvg` and falls back to a basic Pillow
renderer when it is unavailable.

## Make targets

Run `make help` for the full list. The worker-related targets are:

```text
make worker-deps      install workers/requirements.txt
make worker           build the one-file afs-workers launcher
make worker-onedir    build the folder-based launcher
```
