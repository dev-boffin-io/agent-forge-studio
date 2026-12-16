---
name: yt-blender
description: Make real 3D / cinematic / VFX shots with Blender (blender_shot presets, blender_render, video_pipeline). Use when a story or video needs 3D depth, lighting, reflections, a moving camera or a transparent 3D element; use scene_render for flat 2D story art.
---
# yt-blender
Render 3D shots with the local Blender worker. It uses the GPU when Blender finds one and falls back to a tuned CPU render.

## Check first
1. Call `blender_info` once. If Blender is missing, tell the user to install it (`apt install blender ffmpeg`) and start
   `workers/blender` (port 8105); do not fall back silently.
2. Read `devices.gpu`. GPU: 1080p, `balanced`, a few seconds per shot is fine. CPU only (always on Android/Termux): use
   `quality: "draft"`, 1280x720, shots of 2–5 seconds, `fps: 24`, and set `budgetMinutes`.

## Easiest first
- **A whole video:** `video_pipeline` {scenes:[{narration, preset}], title, lang}. It voices each scene, renders a shot exactly as long
  as its voice, adds captions and renders the final mp4. If it fails it says which step and what to change; call it again with the
  SAME scenes and the finished ones are reused.
- **One shot:** `blender_shot` {preset, color, duration}. Presets: `orb-reveal`, `turntable` (shape or .glb), `title-3d` (Latin text),
  `pillars-flythrough`, `floating-shapes`, `spotlight-stage`; `preset:"list"` explains them. Pass `audio` and the shot is as long as
  the voiceover.
- Write a full `scene` / `script` for `blender_render` only when no preset fits.
- The worker renders one tiny preview frame first. If it says the frame is empty or the script fails, read the `Fix:` line, change
  that one thing and call again. Do not retry the same call: after 3 failures in a row the tool family is paused for a minute, so tell
  the person what failed instead.
- On a CPU-only machine the worker lowers resolution, clip length and time on its own (see `warnings` / `autoLimits`); a clip shorter
  than the voice is looped by `render_video`.

## Pick the tool
- Flat illustrated story scenes, quick explainer art → `scene_render` (seconds, no Blender).
- Real 3D: depth, lighting, reflections, orbiting/dolly camera, 3D objects or models, a transparent 3D layer → `blender_render`.

## How
1. Split the script into shots; note each shot's narration length and set `duration` to it.
2. Describe the shot as a `scene`: `background`, a `ground` floor, `objects` (sphere, cube, torus, text, or `import` a `.glb`),
   `lights` (a key light plus a rim or fill; emissive objects glow), and a `camera`:
   - slow reveal: `camera.animate` from a wide `location` to a close one with the same `lookAt`;
   - turntable: `camera.orbit` {center, radius, height, startDeg, endDeg};
   - depth of field: `camera.dof` {fstop 1.8–4, focusObject}.
3. The worker previews one frame by itself (`preview`, default on). For a look at a specific moment use `format: "png"` with `frame`, or `quality: "draft"` with `frameStep: 2`.
4. Long clips: `blender_start`, then `blender_status` until `succeeded` (it shows frame x/y and minutes left). `cancel: true` stops it.
5. Put the mp4 into `render_video` as the shot clip. For logos or 3D elements over footage use `transparent: true` with
   `format: "webm"` (or `mov`) and merge with `layer_merge`. Add Bengali or any text with `layer_render`, never inside the 3D scene.
6. Do not rebuild the scene to tweak it: the result's `blend` path can be re-rendered with `blendFile` (and a `script` that edits it).

## Rules
- Z is up, units are metres; rotations are degrees; colours are `#rrggbb`.
- Use `script` (bpy) only when the JSON scene cannot express it; it runs with full Python rights in Blender.
- Always make sure the scene has a camera and at least one light.
- After rendering read `device`, `samples`, `finalSamples` and `warnings`. If `device` is CPU and the result looks noisy, raise
  `budgetMinutes` or shorten the clip instead of raising resolution.

## Example
blender_render {
  "name": "orb-reveal", "duration": 4, "fps": 24, "quality": "balanced", "budgetMinutes": 8,
  "scene": {
    "background": "#0b1020", "ground": {"color": "#1b2238", "roughness": 0.3},
    "objects": [{"type": "sphere", "name": "orb", "location": [0, 0, 1], "color": "#ffb347", "emission": "#ffb347", "emissionStrength": 6}],
    "lights": [{"type": "area", "location": [3, -3, 5], "lookAt": [0, 0, 1], "energy": 600}],
    "camera": {"lens": 40, "lookAt": [0, 0, 1], "dof": {"fstop": 2.2, "focusObject": "orb"},
      "animate": [{"frame": 1, "location": [9, -9, 4]}, {"frame": 96, "location": [4, -4, 2]}]}
  }
}
