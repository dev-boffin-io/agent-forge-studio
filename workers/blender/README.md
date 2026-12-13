# Blender worker (port 8105)

Headless Blender renders for 3D story videos, cinematic shots and VFX. Optional: the rest of the studio works without it.

```bash
# 1) install Blender (the worker only needs the `blender` binary) and ffmpeg
#    Debian/Ubuntu/proot: apt install blender ffmpeg      Windows/macOS: Blender Foundation installer
#    (or point YT_BLENDER_BIN at the executable)
# 2) from the repository root: install the shared worker dependencies
pip install -r workers/requirements.txt
# 3) start this worker
cd workers/blender && uvicorn main:app --host 127.0.0.1 --port 8105
curl 'http://127.0.0.1:8105/health?probe=1'      # Blender version + GPU devices it can use
```

**GPU or CPU, automatically.** Cycles GPU backends are tried in the order OPTIX, CUDA, HIP, METAL, ONEAPI; every GPU of the first
working backend is used. With none, the render runs on the CPU with a faster profile (fewer samples, adaptive sampling,
OpenImageDenoise, 1280x720 default). Force it with `device: "gpu" | "cpu"`. `budgetMinutes` lowers samples frame by frame so the
whole animation fits the time you give it.

**On a phone (Termux proot-Debian on Android) only the CPU path exists**: Android does not expose the GPU to proot, so keep clips
short and use `quality: "draft"`. For real GPU speed run this worker on a machine that has one and set
`workers.blender` in the studio config to its URL (e.g. `http://192.168.1.20:8105`). Like every worker it is sent absolute paths, so the
workspace folder must exist at the same path on both machines (a shared or synced folder).

Env: `YT_BLENDER_BIN`, `YT_BLENDER_JOBS` (default 1), `YT_BLENDER_THREADS`, `YT_BLENDER_TIMEOUT_MIN` (default 240, 0 = none),
`YT_BLENDER_MAX_PX`, `YT_BLENDER_MAX_FRAMES`.

Tests: `python -m unittest discover -s workers/blender` (core/driver tests use a fake `blender`, no Blender needed).
