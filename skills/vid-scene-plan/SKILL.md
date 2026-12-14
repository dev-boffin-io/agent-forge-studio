---
name: vid-scene-plan
description: >-
  Convert a finished script into a scene_plan JSON: scene kinds, durations, on-screen text, stock-footage queries, cartoon cast. Use in the studio flow after the script and whenever a script must be split into visual scenes.
---

# vid-scene-plan

- One idea per scene; a scene is 3-6 seconds of speech. Never more than 20s.
- Every scene gets exactly one kind: footage (a camera could film it), cartoon (people talking), explainer (labelled steps), code (typed lines), text (one big line).
- footage.visual.query: 2-4 English words, concrete nouns only ("server room", "city night traffic").
- explainer.visual.steps: 2-6 labels of at most 3 words, in reveal order. code.visual.code: at most 12 lines of at most 40 characters.
- cartoon: put the same location preset in consecutive scenes, 2-3 characters, and keep each speaker's lines in order. Define "cast" once at the top.
- Vary the kind every 2-3 scenes; open with the strongest visual; end on a text scene with the takeaway.
- Keep narration in the script's language; never translate on-screen text.
