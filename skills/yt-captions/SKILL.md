# yt-captions
Generate word-level captions with captions_generate from audio.

## Shorts / Reels style captions (big yellow words, a few at a time)
- Autoforge does this by default (`textAnimation.mode: "words"`): every sentence is cut into 1–3 word chunks, style `caption`, look `comic` (yellow fill, heavy black outline). Tune with `textAnimation.wordsPerCaption` (1–3) and `captionLook`. `mode: "phrases"` restores the old one-phrase-per-two-sentences overlay.
- By hand: run `captions_generate` on the voiceover for real word timestamps, then call `layer_render` with `over: "<video>.mp4"` and one `texts` entry per 1–3 words (own `start`/`end`), `style: "caption"` (or `wordPop`), `look: "comic"`, optionally `size: 1.3`. Keep the text in the language of the voice (Hindi/Bengali are shaped by libass).
- Never pass a `.webm`/`.mov` layer to `render_video.overlayAss` — it only accepts `.ass`. Put a finished layer on a video with `layer_merge`, or use `over` in `layer_render`.
