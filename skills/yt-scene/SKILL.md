# yt-scene
Make story / explainer visuals with `scene_render` instead of hand-writing SVG.

## When
Any scene that needs a picture: a person, a place, a map, an object, a mood. Never draw these with graphics_render + a few rects.

## How
1. Split the script into scenes. For each scene note its narration length in seconds.
2. Call `scene_render` once per scene with `duration` = that length, `format: "mp4"` and **`aspect` = the video's aspect**
   (`"9:16"` for Shorts / Reels / TikTok, `"16:9"`, `"1:1"`, `"4:5"`). Do not set width/height for a vertical video.
   In a 9:16 picture the camera follows the people automatically: keep them within ~900 px of each other (x 500-1400).
   Faster start: `recipe: "<name>"` renders a ready-made scene (treasure_discovery, two_friends_talk, forest_adventure,
   night_village_walk, beach_day, city_morning_walk, classroom_lesson, kitchen_cooking, office_pitch, space_launch,
   mountain_trek, tech_explainer, celebration, campfire_story, rainy_street, sunrise_hope); keys in `scene` replace its own.
   If the scene is large, first write it to `scenes/<name>.json` (a plain JSON object), then call
   `scene_render` with `sceneFile: "scenes/<name>.json"` instead of pasting nested JSON into the tool call.
3. Pick the background preset that fits the place and `time` (day / dusk / night):
   attic, forest, meadow, night_village, cave, room, desert, sea, parchment (map table), **city, classroom, kitchen, office,
   space, mountain, beach, studio (plain, `colors:[c1,c2]`), blueprint (tech / code explainers), gradient (`colors`), image (`file`)**.
4. Put 1–2 characters on the ground (y 900–980, scale 1.3–1.6). Use `track` keyframes so they do something:
   walk in (pose walk, change x), stop and react (pose point / wave / scared, expr surprised / wow / talk).
5. Add the story prop: `chest` (track `open` 0→1), `map` (route draws itself over the clip), `torch`, `lamp`, `door`, `key`, `book`,
   and: table chair sofa laptop (types code) phone bulb (`on`) plant tv clock (`time:"10:10"`) cup car rocket campfire tent
   signpost trophy balloon gift coins (track `count`) gear arrow heart star board (track `progress`, bars grow) fence rock cloud flag.
6. Add atmosphere in `effects` (dust, fireflies, sparkles, rain, snow, vignette, godrays, confetti, leaves, bubbles, lightning,
   grain, letterbox), a colour `grade` (warm, cool, teal_orange, vintage, dream, night, dusk, golden, noir) and a slow `camera` push-in
   (`from.zoom 1` → `to.zoom 1.1`). Keep a different camera direction per scene.
7. Vary scenes: change preset, time of day, character outfit/pose and camera so no two scenes look alike.
8. Add all text (Bengali or any language) on top with `layer_render`, never inside the scene.
9. Use the mp4s as the scene clips in `render_video`.

## Any person, any object, any camera
- **Any object**: use `objects` with your own SVG markup (`svg` = inner markup, origin at its base-centre, drawn upward,
  100-400 px tall). Draw the real thing the script mentions (car, cat, robot, phone, tree) instead of falling back to a chest.
  Animate with `track` (x, y, scale, rotate, opacity) or `float`, `sway`, `spin`.
- **Any person**: give each character `age` (child|adult|elder), `build`, `height`, `skin`, `hair`, `hairStyle`, `shirt`, `pants`
  and `accessories` (glasses, beard, mustache, beanie, tophat, crown, turban, topi, headscarf, scarf; colour with `accessoryColor`).
- **Camera**: `camera.track` = many keyframes `{t, zoom, x, y, rotate}`; `camera.follow` = `{id, zoom, offsetY, lag}` keeps a
  character/object in frame; `camera.handheld` 0-1 adds a gentle shake. The view never leaves the picture.
- **Focus / depth of field**: give things a `depth` (0 far .. 1 near) and set `focus: {on: "<id>", blur: 10}`; for a rack focus use
  `focus: {track: [{t: 0, depth: 0.1}, {t: 3, depth: 0.9}]}`. Needs cairosvg; costs ~4x render time, so use it on hero shots.
- **Sharpness**: default is 1920 wide, `detail: "high"` (1.5x supersampling, CRF 16). Use `detail: "ultra"` for the final cut,
  `detail: "standard"` for drafts.

## Living characters (v2)
- **Talking**: `speak: [[0.4, 3.0], [5.2, 7.0]]` opens the mouth only inside those windows (match the narration timings); with real
  audio pass `lipsync: {fps: 30, values: [0..1, ...]}` (an amplitude envelope). Talking people gesture and nod by themselves.
- Two or more people automatically turn to and look at each other; set `facing`, `lookAt` (id, `{x,y}`, `"camera"`, `"away"`) to override.
- Poses ease into each other (no snapping): idle wave point both_up reach hold shrug hips think scared walk run talk clap cheer dance jump bow.
- Expressions: smile open talk surprised wow sad neutral angry happy laugh sleepy wink smirk worried cry scared think.
- Hair: short long bun curly cap bald spiky ponytail afro bob braid. Outfits: `outfit` tshirt hoodie suit kurta dress saree
  (`accent`, `blouse` colours). More accessories: bindi earrings headband bow mask backpack cape.
- Characters, props and objects are tinted to the time of day (blue night, warm dusk) automatically; `tone: false` turns that off,
  `light: -1..1` moves the key light (shadows follow). Far background layers move less than the people when the camera pans (parallax);
  give your own items `depth` or `parallax` to place them in front of / behind the stage.
- `objects[].file` / `background.file` use a local svg or picture; an SVG from a vector tracer is cleaned and fitted automatically.
- Wrong names (a preset, pose, hair style...) are repaired to the nearest real one and listed in `warnings`; read them and fix the scene.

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
