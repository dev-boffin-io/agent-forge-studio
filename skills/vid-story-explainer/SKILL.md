---
name: vid-story-explainer
description: >-
  Style guide for illustrated story explainers: a concept told as a short story with painted characters (Sodium and Chlorine fall in love and become salt). One generated picture per scene, slow camera moves, rain / fire / fireflies, word captions. Use when the video type is story-explainer.
---

# vid-story-explainer

How the studio makes it: every scene is ONE picture made by `image_generate`, then turned into a moving clip on the CPU by `story_render` (Ken Burns move, particles, glow, labels). The voice and the word captions are added at the end. So the picture decides the quality: spend your words on the picture prompts.

## Story
- One idea, one arc: meet → problem → turning point → payoff → one-line takeaway. 10-14 scenes, 5-6 seconds each (about 12-16 spoken words per scene). A 60-80 s video is 12-14 scenes.
- Give the concept faces: each element / part / idea becomes a character with a want and a flaw (Sodium is explosive and lonely, Chlorine is sharp and toxic). The science or the lesson happens inside the plot, not next to it.
- Hook in the first scene (a striking image + the question), twist in the middle, a calm "so now you know" ending. Keep the script's language and idiom (Hindi, Bengali, Hinglish stay as written).

## Plan fields
- Top-level `style`: ONE English line pasted into every picture prompt. Medium, palette, light, setting, e.g. `painterly illustration, rainy Indian street at dusk, warm lamp light, soft brush texture, cinematic`. Never change it between scenes.
- Top-level `characters`: id → one fixed line (age, hair, clothes, colours, one prop). e.g. `sodium: teenage boy, flame-shaped orange hair, grey skin, yellow raincoat, black umbrella`. The line is pasted into every picture the character is in, so keep it concrete and visual.
- Scene `kind: "illustrated"`, `visual.prompt`: English, ONE moment: who, where, what they do, camera (close-up / wide), light, mood. No style words and no text in the picture (labels are added by the studio).
- `visual.characters`: the ids that appear. `visual.motion`: zoomIn for emotion and reveals, zoomOut for loneliness and scale, panLeft / panRight for walking or meeting, panUp for hope, drift for calm. Alternate; never the same move three times in a row.
- `visual.particles`: rain (sad / tense), snow, dust (old rooms, light beams), fireflies (magic, night, romance), embers (fire, anger). One ambient choice per location. `bloom` 0.2-0.4 plus `flicker: true` for fire and candles.
- `visual.labels`: at most 3 short labels per scene for the facts the viewer should keep (`Na : 2, 8, 1`, `NaCl`, `Na⁺  Cl⁻`). Numbers, names, formulas only; the narration is already shown as captions.
- One `text` scene at the end for the takeaway or a call to action if needed.

## Picture prompts that stay consistent
- Same camera language in every prompt ("medium shot", "close-up on hands"), same time of day within a location.
- Describe the action and the emotion in the face ("eyes lowered, holding a glowing coin"), not the story theory.
- Crowd and background people: say "blurred crowd" so the model does not redraw faces.
- Vertical 9:16, subject centred, free space at the top for labels.

## Check before composing
- Every scene has a picture prompt; the characters' ids match the `characters` map.
- No scene is longer than about 8 s of narration. If one is, split it.
- If pictures drift between scenes, set `studio.consistency` to `reference` (the first picture is sent as a reference image) in the studio settings.
