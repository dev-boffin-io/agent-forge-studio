# yt-scene
Make story / explainer visuals with `scene_render` instead of hand-writing SVG.

## When
Any scene that needs a picture: a person, a place, a map, an object, a mood. Never draw these with graphics_render + a few rects.

## How
1. Split the script into scenes. For each scene note its narration length in seconds.
2. Call `scene_render` once per scene with `duration` = that length, `format: "mp4"`, `width: 1280`.
3. Pick the background preset that fits the place and `time` (day / dusk / night):
   attic, forest, meadow, night_village, cave, room, desert, sea, parchment (map table).
4. Put 1–2 characters on the ground (y 900–980, scale 1.3–1.6). Use `track` keyframes so they do something:
   walk in (pose walk, change x), stop and react (pose point / wave / scared, expr surprised / wow / talk).
5. Add the story prop: `chest` (track `open` 0→1), `map` (route draws itself over the clip), `torch`, `lamp`, `door`, `key`, `book`.
6. Add atmosphere in `effects` (dust, fireflies, sparkles, rain, snow, vignette) and a slow `camera` push-in
   (`from.zoom 1` → `to.zoom 1.1`). Keep a different camera direction per scene.
7. Vary scenes: change preset, time of day, character outfit/pose and camera so no two scenes look alike.
8. Add all text (Bengali or any language) on top with `layer_render`, never inside the scene.
9. Use the mp4s as the scene clips in `render_video`.

## Check
After rendering, look at `warnings`. If it says no full SVG renderer is installed, tell the user to run
`pip install cairosvg` for the graphics worker; do not continue with flat output.
Sample 3 frames of the result and confirm a character/prop is visible before saying the video is done.

## Example
scene_render {
  "format": "mp4", "duration": 6,
  "scene": {
    "background": {"preset": "attic", "time": "day"},
    "camera": {"from": {"zoom": 1}, "to": {"zoom": 1.1, "x": 30}},
    "characters": [{"hairStyle": "short", "shirt": "#e4572e", "scale": 1.5,
      "track": [{"t": 0, "x": 300, "y": 940, "pose": "walk", "expr": "smile"},
                {"t": 3.5, "x": 760, "pose": "point", "expr": "surprised"}]}],
    "props": [{"type": "chest", "x": 1300, "y": 940, "scale": 1.3, "track": [{"t": 0, "open": 0}, {"t": 4, "open": 1}]}],
    "effects": ["dust", "sparkles", "vignette"]
  }
}
