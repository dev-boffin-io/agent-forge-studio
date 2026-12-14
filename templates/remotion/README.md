# Remotion compositions for Agent Forge Studio

UNTESTED against a live Remotion install in this repo's CI (Remotion needs Chromium and a network `npm install`).

    cp -r templates/remotion ~/remotion-studio && cd ~/remotion-studio && npm install
    # config.json
    "compose": { "backend": "remotion", "remotion": { "dir": "/home/you/remotion-studio" } }

The studio flow copies the scene clips and the voiceover into `public/afs/<slug>/`, writes `plan.json`, and runs
`npx remotion render src/index.ts SceneVideo <out> --props=<plan.json> --concurrency=1`.
`explainer`, `code` and `text` scenes are drawn by the compositions (spring-in steps, typed code, pop-in text);
`footage` and `cartoon` scenes play the clip the assets step rendered. If Remotion fails, the flow falls back to the built-in renderer.
Run `npm run studio` to preview and restyle the compositions.
