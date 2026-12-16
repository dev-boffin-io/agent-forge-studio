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

**Safeguards (on by default for every job that comes through the HTTP API).**

- *Preview frame* (`preview`, default true for videos): before the long render the worker renders ONE tiny draft frame from the
  middle of the shot. If Blender or the bpy script fails, or the frame is a single flat colour / fully transparent (camera pointing
  at nothing), the job fails at once with a `Fix:` hint instead of after an hour. The result carries `preview: {ok, frame, mean, seconds}`.
  Pass `preview: false`, or set `YT_BLENDER_PREVIEW=0`, to skip it.
- *CPU limits* (`autoLimit`, default true): when no GPU is found the worker caps the resolution (`YT_BLENDER_CPU_MAX_WIDTH` /
  `_HEIGHT`, default 1280x720), the clip length (`YT_BLENDER_CPU_MAX_SECONDS`, default 10; loop the clip in `render_video`),
  lowers `high` to `balanced` for clips over 5 s, and sets `budgetMinutes` to `YT_BLENDER_CPU_BUDGET_PER_SEC` (default 3) minutes
  per video second (3-60) when none is given. Every change is listed in `autoLimits` and `warnings`. Pass `autoLimit: false`, or set
  `YT_BLENDER_AUTOLIMIT=0`, to render exactly what was asked. A GPU, or `device: "gpu"`, is never limited.
- *Explained failures*: a failing bpy script reports the Python traceback, the offending script line and a `Fix:` line; scene
  validation errors say what to change (colours must be `#rrggbb`, `lookAtObject` must name an object, ...).
- `GET /health?probe=1` returns `recommended` (quality, resolution, `maxShotSeconds` for this machine) and `safeguards`.

Tests: `python -m unittest discover -s workers/blender` (core/driver tests use a fake `blender`, no Blender needed).
