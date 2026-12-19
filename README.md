# agent-forge-studio

Autonomous Agent Assistant for any Ollama/OpenAI-compatible endpoint — research, planning, content creation, scripts, edit decision lists, retention reading, niche research, browser automation, and direct multi-platform operation across YouTube, Instagram, Facebook, Google (Gmail, Drive/Docs, Calendar, Photos, Business Profile), and GitHub. Install GitHub skills on demand. Zero npm dependencies (the browser tools talk to your installed browser directly).

## Quick start
1. Start Ollama (or any OpenAI-compatible server).
2. Run `npx --yes agent-forge-studio` or `node server.js --dir /your/channel`.
3. Open the browser UI, pick a model, and start a session. The default agent `create` writes files to your channel workspace; `analyze` is read-only.

## Configuration
Copy the template and edit it:
```sh
cp config.example.json config.json
```
`config.json` is gitignored — it holds your endpoint, model and any API keys. Everything is
optional: any key you leave out falls back to the built-in default in `lib/config.js`.
Set `$YOUTUBE_STUDIO_CONFIG` (or the legacy `$OLLAMA_STUDIO_CONFIG`) to use a different config
file; the tests use this to keep `config.json` out of the source tree.

Key fields:
- `endpoint` — your Ollama / OpenAI-compatible server (default `http://localhost:11434`).
- `model` — default model ref; `smallModel` is an optional cheaper model for titles + summaries.
- `providers` — extra backends, e.g. `{ "openai": { "type": "openai", "apiKeyEnv": "OPENAI_API_KEY" } }` (`type` is `ollama` | `openai` | `anthropic`).
- `permission` — `allow` | `ask` | `deny` per rule (`bash` accepts a pattern map; last match wins).
- `terminal` — set `false` to hide/disable the user terminal (default `true`). Toggle it in **Settings → Show terminal panel**.
- `pexelsApiKey` / `pixabayApiKey` — optional stock-footage API keys. Keyless public Pexels/Pixabay search and Wikimedia Commons work without them; paste keys in **Settings → Video & stock footage** or set `PEXELS_API_KEY` / `PIXABAY_API_KEY`.
- `voiceRate` / `voicePitch` / `voiceVolume` — edge-tts prosody (defaults `-4%`, `+0Hz`, `+0%`).
- `music` — local background music: `{ "enabled": true, "dir": "music", "volume": 0.12, "duck": true, "fadeSeconds": 2 }`.
- `wan2gp` — a local or remote **Wan2GP MCP server** for image / video / audio generation (see the section below).
- `imageGen` / `videoGen` — image / video generation with a **provider's own model**, no Wan2GP needed (see "Image and video generation with provider models").
- `youtube` — your Google OAuth **client id + secret** for the channel tools. You can either
  put them here or click through the UI's YouTube setup; keep the real secret out of git.
- `facebook` / `instagram` — the Meta app **client id + secret** used by Facebook Pages and
  Instagram Business/Creator publishing.
- `google` — Google OAuth **client id + secret** for account identity, Business Profile, Gmail,
  Drive/Docs, Calendar and Photos.
- `github` — a GitHub **personal access token** (classic or fine-grained) plus optional `apiBase`
  for GitHub Enterprise. `GITHUB_TOKEN` / `GH_TOKEN` in the environment also work.

## Facebook, Instagram and Google connections

Open **Providers & Platform credentials** and paste each provider's OAuth client id + secret.
The redirect URI must be registered exactly in the provider console:

- Facebook: `http://localhost:4312/auth/facebook/callback`
- Instagram: `http://localhost:4312/auth/instagram/callback`
- Google: `http://localhost:4312/auth/google/callback`

If you run on another port, either update the registered redirect URI or set
`facebook.redirectUri`, `instagram.redirectUri`, or `google.redirectUri` in `config.json`.
The server never derives these from the request `Host` header.

**Facebook Pages** — create a Meta app with Facebook Login. Request `pages_show_list`,
`pages_manage_posts`, and `pages_read_engagement`. The callback exchanges the short-lived
user token for a long-lived token, reads `me/accounts`, and stores each Page token under
`token.pages[pageId]`. Posting tools publish to a Page, not a personal profile.

**Instagram Business/Creator** — use the same Meta app and connect the Instagram account to a
Facebook Page. Request `instagram_basic`, `instagram_content_publish`, `pages_show_list`, and
`pages_read_engagement`. The callback finds `instagram_business_account` on the linked Page and
stores the Page token plus `igUserId`. Photo posts and Reels wait for Meta's media container to
reach `FINISHED` before publishing (default timeout: 2 minutes).

**Google** — enable the Google Identity, Business Profile, Gmail, Google Drive, Google Docs,
Google Calendar, Google Photos Library and Google Photos Picker APIs. The consent screen requests
`openid`, `email`, `profile`, `business.manage`, `gmail.modify`, `gmail.send`, `drive`,
`documents`, `calendar`, `photoslibrary.appendonly`, `photoslibrary.readonly.appcreateddata`,
`photoslibrary.edit.appcreateddata`, and `photospicker.mediaitems.readonly`. Gmail can
search/read/send mail and change labels; Drive can list/download/upload/delete files and folders;
Docs can read/create/append/replace text; Calendar can list calendars/events and create/update/
delete events. Offline access is requested at consent, so the access token refreshes automatically.
Reconnect after upgrading an existing connection so the new scopes are granted.

**Google Photos** — the Library API can upload new media and list/download/manage only media and
albums created by this app. Google removed full-library browsing in April 2025. To use photos the
app did not create, the Picker tools create a session and return a `pickerUri`; the user opens it,
picks items, then `photos_picker_wait` / `photos_picker_list` / `photos_picker_download` retrieve
the selection. Google Photos APIs require OAuth verification and do not support service accounts.

**GitHub** — save a personal access token in **Providers & Platform credentials → GitHub** (or set
`GITHUB_TOKEN` / `GH_TOKEN`). Classic tokens need the `repo` scope for private repositories and
writes; fine-grained tokens need Contents, Issues, and Pull requests access. The agent can list
repos, issues, pull requests, commits, branches and releases; read/write files; create issues,
comments, PRs and releases. All GitHub mutations use the `publish` permission gate.

Tokens are stored only under `~/.ytstudio/<channel>-<hash>/config/` with directory mode `0700`
and file mode `0600`. OAuth `state` values are signed, expire after 10 minutes, and can only be
used once. Posting to Pages you do not own or manage may require Meta app review; the tools only
use Pages your logged-in account already administers.

## Features
- Real agent loop with tool calling (no mock). Deterministic analyzers: hook_score, title_lint, edit_list, chapters_from_transcript, retention_read, viral_rank.
- Voice-aware agent that reads `voice.md` from the channel workspace (start from `templates/voice.md`).
- Slash commands map to skills (`/script`, `/plan`, `/retention`, etc).
- Sessions, SSE streaming, permission gating, compaction.
- One folder per channel: `~/.ytstudio/<channel>-<hash>/` for sessions/outputs, channel workspace for content (`scripts/`, `transcripts/`, `analytics/`, `packages/`, `plans/`).
- Multi-platform operation: upload videos/posts (YouTube, Instagram, Facebook), manage visibility/settings, and read stats. YouTube, Facebook Pages, Instagram Business/Creator, and Google Business Profile use their APIs; browser automation remains available as a fallback.
- Google productivity tools: Gmail (search/read/send/labels), Drive (search/download/upload/folders), Docs (read/create/append/replace), Calendar (list/create/update/delete events), and Photos (upload/list/download albums plus Picker sessions for existing library items).
- GitHub tools: repos, issues, pull requests, commits, branches, releases, and file read/write with a personal access token.
- Browser Automation Skill (`skills/yt-browser`): the agent drives a **visible** browser window on the real Studio UI — navigate, snapshot the page, click, type, upload files like a human, with the login persisted in `~/.ytstudio/<channel>/browser/youtube.auth.json`. No install step: the built-in engine drives Chrome, Edge, Brave, Chromium, Vivaldi, Opera (CDP) or Firefox 128+ (WebDriver BiDi) — your default browser when it is one of those, otherwise the first one found. Termux/proot-Debian: `apt install chromium`. Override with `AFS_BROWSER_PATH`, `AFS_BROWSER_ENGINE=chromium|firefox`, `AFS_BROWSER_HEADLESS=1`, or a `"browser": {"path", "engine", "headless"}` block in config.json. Without a display (Linux) it runs headless automatically.
- **Terminal** panel (for you, not the model): the **Terminal** button in the top bar or the chat header (also `Ctrl+\``) opens a console where you run shell commands directly in the working directory. Output streams live over SSE (`stdout`/`stderr` coloured separately), **Stop** kills the whole process group, command history is kept locally (↑/↓), and a reload re-attaches to a command that is still running. Each Run is a fresh shell with stdin closed (no interactive prompts); the server owns the process. Set `"terminal": false` or **Settings → Show terminal panel → false** to hide/disable it.
- **Multi-layer editor** — the **Editor** tab is a persistent, revisioned project (video/overlay/text/voice/music/captions tracks) with drag/trim/split editing, proxy preview, asset import, and MP4 exports. The chat agent edits the same project through `project_get` / `project_edit` / `project_suggest`, either live or as reviewable ghost suggestions.

## Notes
- **Unfinished-work nudge asks first.** If a turn ends while its own task list is still open (or the model says it will continue but makes no tool call), the agent asks **Continue?** with *Yes, continue* / *No, stop* / a custom instruction instead of silently forcing another step. Stale todos from earlier turns never trigger it. Set `"nudgePrompt": false` to restore automatic nudging.
- Publishing happens only when you ask the agent to publish; the `publish` permission defaults to **ask** for the main agent and is denied for read-only subagents.
- GitHub skills are always previewed at a pinned commit SHA first: the UI shows every file, the full `SKILL.md` and warning flags, and nothing is written until you press **Confirm install**. Installed GitHub skills are marked untrusted; their bundled scripts, publish actions and browser writes still require an explicit permission prompt. Use `skills install <source> --yes` for the CLI equivalent.
- The Studio UI window is the fallback for what the Data API cannot do (channel customization, end screens, cards, some upload dialogs). The human watches it work.
- `yt-dlp`/`whisper`/`ffmpeg` can be run via `bash` if present (policy-gated).
- Ported faithfully from https://github.com/Jakeschincariol/youtube-agent-skill.

## Scripts
- `node server.js` — start UI
- `node scripts/check.js` — syntax + smoke check
- `npm test` — run tests
- `npm run build` — Node SEA single executable

## Multi-layer editor

The **Editor** tab stores each project in `projects/<id>/` as a revisioned `project.json` plus an
append-only `ops.jsonl`, with imported assets, preview proxies and finished renders alongside it.
The browser and the chat agent edit that same project; every edit carries the revision it was made
on, so a stale edit is rejected with the current snapshot instead of overwriting newer work.

- **Tracks** — video, overlay, text, voice, music and captions. Clips can be moved, trimmed, split,
  replaced or removed; video/image clips support opacity, speed, volume and a fade-in transition.
  The project settings (`fps`, `aspect`, `resolution`, `width`/`height`, sample rate/channels) are
  editable in the Properties tab.
- **Preview** — 360p proxies and source media play in the browser with a canvas overlay for images,
  text and captions. Previews are approximate and memory-light; the exported MP4 is authoritative.
- **Editor chat** — create a project-scoped chat from the Editor tab. In **direct** mode the agent
  applies edits live; in **suggest** mode its changes appear as ghost clips you can accept or reject
  one by one. The agent cannot start renders.
- **Assets** — import existing workspace files by path. There is no upload endpoint; assets are
  copied into the project and preview strips/waveforms are generated by the local render worker.
- **Render/export** — the **Render** button snapshots the current revision, queues a job on the
  local render worker (`http://127.0.0.1:8102` by default) and polls its progress. Renders are
  chunked at clip boundaries (about 5 s per chunk) so a long timeline does not need one huge ffmpeg
  process. The shorter output edge is the selected resolution (720p by default); the output shape
  follows the project **Aspect** (`16:9`, `9:16`, `1:1`, `4:5`, or aliases such as `portrait`,
  `shorts`, `square`). `width`/`height` remain the editor's text-position coordinate space.
  Done files appear in **Exports** with inline playback and a download link. Rendering is a batch
  job: edits made while it runs are not applied to that export (cancel and render again).
- **Requirements** — `ffmpeg`/`ffprobe` on `PATH` and the render worker from the Auto-Forge setup
  below. When the worker is down the API returns `502` and the Editor shows the error. The worker
  writes the MP4 atomically, reports warnings for missing/empty clips, and uses a silent track when
  the project has no audio. Auto-Forge and editor renders share the worker's job queue; keep
  `YT_RENDER_JOBS=1` on low-RAM machines.
- **Tests** — `node --test test/project-server.test.js test/editor-ui.test.js` and the render worker
  suite below.

## Image, video and audio generation (Wan2GP MCP)

The agent can generate **images, video clips and audio** with [Wan2GP / WanGP](https://github.com/deepbeepmeep/WanGP)
(Wan 2.x, LTX-2, Flux, Qwen Image and many more), either on **this machine** or on a **remote GPU box**. The integration uses
WanGP through its MCP server; the models run in Wan2GP's own process, nothing heavy runs inside the studio. Use of WanGP is
subject to its own terms and licence; please read them before building anything commercial on it.

**1. Start Wan2GP's MCP server** (on the GPU machine):
```bash
python wgp.py --mcp-webui                       # MCP next to the normal web UI, http://127.0.0.1:8000/mcp
# or headless:
python wgp.py --mcp --mcp-transport streamable-http --mcp-host 127.0.0.1 --mcp-port 7866
```
For a **remote** server use `--mcp-host 0.0.0.0` (or an SSH tunnel / VPN / reverse proxy) and only on a network you trust:
anyone who can reach the endpoint can queue and cancel jobs.

**2. Point the studio at it** — **Settings → Image / video / audio generation (Wan2GP MCP)**: set *enabled* to true, paste the
URL (`http://127.0.0.1:8000/mcp` for local, `http://gpu-box:7866/mcp` for remote) and press **Test Wan2GP connection**.
Or in `config.json`:
```json
"wan2gp": {
  "enabled": true,
  "url": "http://gpu-box:7866/mcp",
  "token": "",
  "timeoutMs": 1800000,
  "defaults": {
    "image": { "model_type": "…", "resolution": "1024x1024" },
    "video": { "model_type": "…", "resolution": "832x480" },
    "audio": { "model_type": "…" }
  }
}
```
`WAN2GP_MCP_URL` and `WAN2GP_MCP_TOKEN` in the environment override the URL/token; setting `WAN2GP_MCP_URL` also enables the
integration when `enabled` is omitted from config. `token` (or any entry in `headers`) is sent as an `Authorization: Bearer …`
header, which is what you need behind a reverse proxy; it is masked in the browser and stored with the other secrets.

**Tools** the agent gets:

| Tool | What it does |
| --- | --- |
| `wan2gp_models` | list/search the server's models (`kind`: image / video / audio, `query`) so the agent picks a valid `model_type` |
| `wan2gp_job_status` | check a job id from a timeout error (status/errors) without starting a new generation |
| `wan2gp_cancel` | cancel a stuck job id so the server session is free again |
| `image_generate` | text-to-image (optional `reference_images`) → `generated/image/…` — Wan2GP or a provider model |
| `video_generate` | text-to-video, or image-to-video with `start_image` / `end_image` / `reference_images` / `audio`; `seconds`, `fps` → `generated/video/…` — Wan2GP or a provider model (provider: no `fps`/`audio`) |
| `audio_generate` | speech / music / sound with a Wan2GP audio model (optional `audio` sample) → `generated/audio/…` |

All generators take `prompt`, `model_type`, `negative_prompt`, `resolution` (`1280x720`), `seed`, `steps`, `out` and a `settings`
object that is passed straight to WanGP for any advanced option (explicit arguments win over `settings`, which wins over
`wan2gp.defaults.<kind>`). With no model given, image/video use the server's own `gen_image` / `gen_video` template (Wan2GP API
v2.1); audio always needs a model. Generators use the `bash` permission category, so by default they **ask** before running (a
generation occupies the GPU for seconds to many minutes); allow them with e.g.
`"permission": { "bash": { "image_generate": "allow" } }`. `wan2gp_models` is read-only.

**How it works.** The studio connects over MCP Streamable HTTP, submits `wangp_generate` asynchronously and long-polls the job
(servers that refuse `wait=false` without `--mcp-async` are handled with one blocking call), then downloads the finished files
into the workspace from the transfer URL the server returns. Downloads and uploads always target the URL you configured: a host
or redirect named in a reply is ignored. Input images/audio are uploaded to the server's gallery first. Cancelling the agent turn
or hitting the wait timeout cancels the job on the server; if a job was left stuck by an older run, `wan2gp_job_status` and
`wan2gp_cancel` take the job id printed in the error. The tool API generation (v2.1 / v2 / v1) is detected automatically.

**Limits.**
- HTTP only (`/mcp`); Wan2GP's stdio transport is not supported. Wan2GP's own OAuth mode (`--mcp-auth`) is not supported either: run it on a trusted network/VPN, or behind a proxy that accepts a static Bearer token.
- Inputs are mapped to the WanGP settings `image_start`, `image_end`, `image_refs` and `audio_guide`. If a model needs something else, pass it through `settings`.
- `seconds` becomes `video_length: "<n>s"` for video and `duration_seconds` for audio; use `settings` to override if a model differs.
- Only the output files are used; Wan2GP's previews, queue and gallery stay on the server.

## Image, video and audio generation with provider models (no Wan2GP)

`image_generate`, `video_generate` and `audio_generate` can use the models of the providers you already configured — Gemini, OpenRouter, OpenAI or
any OpenAI-compatible gateway — instead of a Wan2GP server. Nothing heavy runs in the studio; the provider renders and bills.

**Settings → Image / video / audio generation (provider models)**, or in `config.json`:

```json
"providers": {
  "gemini": { "type": "openai", "endpoint": "https://generativelanguage.googleapis.com/v1beta/openai", "apiKeyEnv": "GEMINI_API_KEY" }
},
"imageGen": { "backend": "auto", "model": "gemini/gemini-3.1-flash-image-preview", "size": "1024x1024" },
"videoGen": { "backend": "auto", "model": "gemini/gemini-omni-1.1-flash", "size": "1280x720", "timeoutMs": 1800000 },
"audioGen": { "backend": "auto", "model": "openai/gpt-4o-mini-tts", "voice": "alloy", "format": "mp3" }
```

`model` is `<providerId>/<model>` — the provider id from your Providers list, then the exact model id from that provider's docs
(model names change; the ones above are examples). **Check provider setup** shows which backend, provider and wire format a request
would use, without calling the network.

**Which backend runs.** `backend: "auto"` (default) keeps today's behaviour: Wan2GP when it is enabled, otherwise the provider model.
`"provider"` always uses the provider model, `"wan2gp"` always Wan2GP. The agent can also pass `backend` per call. There is no
silent fallback from one to the other: a failed Wan2GP job never turns into a paid provider call.

**Wire formats** (detected from the provider's endpoint, or forced with `api`: `openai` | `gemini` | `openrouter`):

| Format | Image | Video | Audio |
| --- | --- | --- | --- |
| `openai` (OpenAI, LiteLLM, your own gateway…) | `POST /images/generations`, reference images via `/images/edits` (multipart); size snapped to what `gpt-image-*` / `dall-e-*` accept | `POST /videos` → poll `/videos/{id}` → `/videos/{id}/content`; `start_image` as `input_reference`. OpenAI itself retired its Videos API on 2026-09-24: this is for OpenAI-compatible servers that implement it | `POST /audio/speech` (binary audio, optional `voice`/`response_format`; JSON url/b64 shapes also accepted) |
| `gemini` (`generativelanguage.googleapis.com`) | `models/{model}:generateContent` with `responseModalities: ["IMAGE"]`, aspect ratio, reference images as `inlineData` | Gemini Omni via `POST /interactions` (synchronous, base64 mp4); `aspect_ratio` 16:9 / 9:16 from `size` or the global `videoAspect` | `models/{model}:generateContent` with `responseModalities: ["AUDIO"]` (optional `speechConfig` voice) |
| `openrouter` (`openrouter.ai`) | `chat/completions` with `modalities: ["image","text"]`, falling back to `POST /images` for image-only models | `POST /videos` → poll `polling_url` → authenticated `unsigned_urls` download (signed `urls` as fallback); `aspect_ratio`, `duration`, `frame_images`, `input_references` | Model/provider dependent; OpenAI-compatible `/audio/speech` is attempted and errors are explicit (no silent fallback) |

Anthropic providers and native Ollama endpoints have no image/video/audio generation API here and the tool says so. Veo's `predictLongRunning` API is not
used: the Veo 3.x previews were shut down in the Gemini API on 2026-10-22 in favour of Gemini Omni Flash.

**Arguments.** Same as the Wan2GP generators: `prompt`, `model_type` (here `<providerId>/<model>`), `resolution` (`WIDTHxHEIGHT`),
`seconds`, `reference_images`, `start_image`, `end_image`, `out`. `negative_prompt` is appended to the prompt as "Avoid: …".
`settings` is merged into the provider request (JSON body, `generationConfig` for Gemini image/audio, `response_format` for Gemini
video) — use it for model-specific options. `seed`/`steps`/`fps` have no provider equivalent and are ignored; `audio` is a Wan2GP video input and audio-generation source audio (provider support varies). Audio also accepts `voice` and `format`. Results land in `generated/image/…` / `generated/video/…` / `generated/audio/…`.

**Safety and cost.** The generators keep the `bash` permission category, so they **ask** before every run
(`"permission": { "bash": { "image_generate": "allow" } }` to allow one). The API key goes only to the provider's own origin: a
result URL on another host is fetched without it, must be public HTTPS, and every redirect hop is checked again (private,
loopback and `.local` addresses are refused). Downloads are size-limited (`maxDownloadMB`). Aborting a turn or hitting `timeoutMs`
cancels an OpenAI-compatible job at the provider and prints the job id; OpenRouter and Gemini have no cancel call, so the job may
still finish and bill.

**Limits.** Wire formats were written from the providers' published docs and tested against local fake servers (`npm test`), not
against live accounts. Image-to-video inputs for Gemini Omni and OpenRouter (`frame_images`) follow the documented shapes as far
as they are public; if a model wants something else, pass it through `settings`. Clip length and resolution are whatever the model
allows.

## Video creation (Auto-Forge) — workers

Auto-Forge needs three small local workers plus `ffmpeg`/`ffprobe` on PATH (optional extras: a **graphics** worker for vector images / GIFs / story scenes and a **blender** worker for 3D shots — see below)
(`pkg install ffmpeg` on Termux, `apt install ffmpeg` on Debian).

```bash
pip install -r workers/requirements.txt

# start each worker from the repository root, in its own terminal
(cd workers/tts      && uvicorn main:app --host 127.0.0.1 --port 8101)
(cd workers/render   && uvicorn main:app --host 127.0.0.1 --port 8102)
(cd workers/captions && uvicorn main:app --host 127.0.0.1 --port 8103)
(cd workers/graphics && uvicorn main:app --host 127.0.0.1 --port 8104)   # optional
(cd workers/blender  && uvicorn main:app --host 127.0.0.1 --port 8105)   # optional: 3D / cinematic (needs Blender)
```

See `workers/README.md` for the worker overview, tests and external-tool requirements.

- **Workers tab** — the studio can start, stop and tail each worker for you. It launches one helper,
  `afs-workers` (from a source checkout it uses `workers/afs_workers.py` directly). Install all worker
  dependencies with `make worker-deps` (or `pip install -r workers/requirements.txt`), then run
  `make worker` (or `npm run build:workers`); `make worker-onedir` produces a folder build instead.
  The helper bundles all five workers and verifies them with `afs-workers check` after building. Put
  `dist/afs-workers` next to the studio binary (or set `AFS_WORKERS_BIN` / `workersBin`). Release
  downloads use the names `afs-workers-<os>-<arch>`; keep the matching file next to the studio binary.
  “Always on” is saved in `<studio home>/workers.json` and survives restarting the studio.

- **Voice / languages** — each sentence's language is detected from its script and spoken with a
  native edge-tts voice (Bengali, Hindi, Arabic, Japanese, … and mixed text). Only Latin-script
  text needs a hint: `"voiceLang": "es"`. Force a single voice with `"ttsVoice"`, tune pacing with
  `"voiceRate"` / `"voicePitch"` / `"voiceVolume"` (default `-4%`, `+0Hz`, `+0%`), or override the
  voices with `YT_TTS_VOICES='{"bn":"bn-IN-TanishaaNeural"}'`. `GET /voices` lists the defaults.
- **Voice types and emotions** — `tts_synth` / `tts_dialogue` take `gender` (male, female), `age` (child, young, adult,
  elder) and `emotion` (happy, sad, angry, scared, whisper, calm, ... see `GET /voices`). Inline tags such as
  `[sad] ... [happy:0.6] ... [pause:0.8]` change the feeling mid-speech; `expressive: true` guesses it per sentence.
  A matching neural voice is chosen per language (a real child voice for English; other languages are pitch-shaped),
  the emotion changes speed, pitch and loudness, and an ffmpeg chain adds age and mood (formant pitch shift, vibrato,
  tremolo, band-limiting, drive). `tts_dialogue` voices a whole cast into one file with per-line timings. Settings:
  `voiceGender`, `voiceAge`, `voiceEmotion`, `voiceExpressive`. These are neural TTS voices, not recorded actors.
- **Generated music** — `music_generate` (and `music: "auto"` on the voice tools) composes original background music
  for 12 moods locally, with crossfaded `sections` that follow the story. When `music/` has no files Auto-Forge
  generates a track that fits the script (`music.generate`, `music.mood`). Simple synthesised underscore music, not a band.
- **Background music** — drop royalty-free audio files in `music/` (or `assets/music/`). The
  renderer loops the track, fades it, and ducks it under the voice. Configure with `music` in
  Settings; original footage audio is always muted.
- **Aspect ratio** — `"videoAspect"`: `16:9` (default), `9:16` (Shorts/Reels), `1:1`, `4:5`.
  Clips are scaled to cover the frame and centre-cropped, never stretched. `"videoResolution"` is
  the shorter edge in px (use 720 on a phone).
- **Stock footage** — no API key required. Auto-Forge tries keyed Pexels → Pixabay, then keyless
  public Pexels/Pixabay pages, then Wikimedia Commons. Only short clips are downloaded
  (`stockFootage.maxClipSeconds`, default 30 s; `maxClipMB`, default 60), in the orientation of
  `videoAspect`. Non-English ideas are translated into English search phrases first. Clips are
  probed, source pages/licences are recorded, and original audio is stripped; scene timing follows
  the narration. If a site blocks automated access, paste exact Pexels/Pixabay page or CDN URLs
  into chat and the agent will use `footage_import` (no key, no account). `footage_prepare` can
  re-verify local clips, `music_list` shows available tracks, and `tts_synth` works standalone for
  “voice this text”.
- **Reliability knobs** (worker env): `YT_RENDER_JOBS` (renders at once, default 1 — extra requests
  queue instead of fighting for RAM), `YT_RENDER_SEGMENT` (b-roll cut length, default 6 s),
  `YT_TTS_PARALLEL` / `YT_TTS_RETRIES` / `YT_TTS_TIMEOUT` (edge-tts concurrency, retries, per-try timeout).
  Studio config: `renderTimeoutMs` (default 30 min), `captionsTimeoutMs` (default 30 min) and
  `ttsTimeoutMs` (default `requestTimeoutMs`).
  Both workers write the finished file atomically and report `warnings` / `missing` in their JSON; a
  voiceover path that does not exist is now an error (400/422) instead of a silent video.
- **Captions** — `captions_generate` writes real `.srt`, `.vtt` and word-level `.captions.json` files
  through an installed Whisper CLI (`pip install openai-whisper`, or point `YT_CAPTIONS_BIN` at your
  binary). Tune with `YT_CAPTIONS_MODEL` (default `base`), `YT_CAPTIONS_LANG`,
  `YT_CAPTIONS_WORD_TIMESTAMPS`, `YT_CAPTIONS_TIMEOUT`, `YT_CAPTIONS_JOBS` and
  `YT_CAPTIONS_QUEUE_WAIT`; `GET /health` reports whether Whisper was found. For long audio use
  `captions_start` + `captions_status` (or `render_start` + `render_status` for video) instead of the
  wait tools: renders and captions now run as background jobs polled by short HTTP requests, so no
  single request stays open for an hour.
- **Graphics (vector images, PNG/JPG/WEBP, GIF)** — the optional graphics worker (`:8104`) backs three tools:
  `graphics_render` (wait for the result), `graphics_start` + `graphics_status` (background job). The source is exactly
  one of `svg` (markup the agent writes), `shapes` (a small JSON scene: rect/circle/ellipse/line/polygon/polyline/path/text
  with solid or linear-gradient fills), `file` (an `.svg` or image to convert) or `frames` (SVG/image list for an animation).
  `format` is `svg`, `png`, `jpg`/`jpeg`, `webp` or `gif` (default: from the `out` extension, else png); `width`/`height`/`scale`
  resize, `background` fills transparency for JPG, `quality` tunes JPG/WEBP. The source `.svg` is kept next to every raster so
  it can be edited and re-rendered. **Animation:** an `svg` with `{{t}}` (0..1), `{{i}}`, `{{n}}` or an expression such as
  `rotate({{t*360}} 50 50)` / `{{50+20*sin(t*2*pi)}}` becomes one frame per step of an animated GIF/WEBP
  (`fps` 1–30, `duration` or `frameCount`, `loop`, `transparent`). SVG is checked before rendering — scripts, `<!DOCTYPE>`,
  event handlers and external links (anything except `#id` / `data:` URIs) are rejected.
  Renderers are tried in order: `cairosvg` → `rsvg-convert` → `inkscape` → ImageMagick → a tiny built-in Pillow renderer
  (basic shapes + text only; the result lists `warnings` for paths/gradients/transforms it skipped). `GET /health` shows what was
  found. For Bengali text install a Bengali font (`pkg install fontconfig-utils` + Noto Sans Bengali, or set `YT_GRAPHICS_FONT`
  for the fallback renderer). Knobs: `YT_GRAPHICS_RENDERER` (force one), `YT_GRAPHICS_JOBS` (default 2), `YT_GRAPHICS_MAX_PX`
  (4096), `YT_GRAPHICS_MAX_FRAMES` (300), `YT_GRAPHICS_TIMEOUT`, `YT_GRAPHICS_OUT_DIR`; Studio config: `workers.graphics`,
  `graphicsTimeoutMs`. Tests: `cd workers/graphics && python -m unittest test_core test_scene test_api` (the v2 scene tests are in `test_scene.py`).

  **`scene_render`** (graphics worker, `workers/graphics/scene_kit.py`) builds finished, animated story visuals from a short JSON
  description: 20 background presets × day/dusk/night with true parallax, any picture shape (`aspect` 16:9 / 9:16 / 1:1 / 4:5;
  portrait scenes get a taller sky and an auto-framing camera), characters (11 hair styles, 6 outfits incl. kurta and saree,
  17 expressions, 18 poses that ease into each other, per-person blinking / breathing / gaze, lip-sync from `speak` windows or an
  audio envelope, people turn to each other), 37 props (treasure chest, map, car, rocket, laptop, board, campfire ...),
  13 effects (dust, fireflies, rain, snow, sparkles, vignette, god rays, confetti, leaves, bubbles, lightning, grain,
  letterbox), colour grades, day/night tone on everything, and a camera push/pan/follow. 16 ready-made `recipe`s. A validator
  repairs model-written scenes (wrong names -> nearest real one, unsafe SVG removed) and reports what it changed.
  `GET /scene/info` lists every name, `POST /scene/validate` checks a scene without rendering. Output is mp4/webm/gif/webp/png/svg. It needs
  `cairosvg` (or rsvg-convert) for gradients and transforms: without it the worker falls back to the basic renderer and only
  draws flat shapes. See `skills/yt-scene/SKILL.md`.
- **Desktop control (optional, Windows PC)** — `workers/desktop` (port 8106) + a PyQt6 shell (`python workers/desktop/shell.py`). The agent can
  see the screen and drive the real mouse/keyboard: `desktop_look` (screenshot + vision model → pixel coordinates), `desktop_screenshot`,
  `desktop_act` (click, double/right click, drag, scroll, type any language, key, hotkey), `desktop_info`, `desktop_stop`. Safety: it only works while the
  shell is running; every click/type/key is confirmed in a native dialog (Deny is the default button; mouse actions can be auto-approved for 5 minutes,
  typing and keys never); an always-on-top **STOP** button and the global hotkey **Ctrl+Alt+Esc** cancel everything; an orange border shows when the
  agent is in control; the agent never types into sign-in windows. The studio may run elsewhere (even in Termux on the phone): set `workers.desktop`
  and `desktopToken`. Permissions `desktop_read` / `desktop_write` default to `ask`. Voice: the shell records the mic, the captions (Whisper) worker on that
  PC transcribes it, and the text goes to the studio chat. Termux/proot has no display, so this cannot control an Android screen.
  See `workers/desktop/README.md`.
- **3D / cinematic / VFX (optional Blender worker)** — `workers/blender` (port 8105) renders real 3D shots with headless Blender and
  encodes them with ffmpeg. Tools: `blender_shot` (preset), `blender_render` (waits), `blender_start` + `blender_status` (background job, `cancel: true` stops
  it), `blender_info` (Blender version + GPU devices). Describe a shot as a JSON `scene` (primitives, text, imported
  `.glb/.gltf/.obj/.fbx/.blend`, lights, a camera with `lookAt`, `orbit`, dolly keyframes and depth of field, background, ground),
  or give a `bpy` `script`, or an existing `blendFile`. Output: `mp4` / `webm` / `mov` (transparent webm/mov for layering over
  footage), `png-seq`, or a still. The generated `.blend` is kept beside the output so a shot can be edited and re-rendered.
  **GPU when there is one, CPU when there is not:** Cycles backends OPTIX → CUDA → HIP → METAL → ONEAPI are tried in that order; with
  none the worker uses a CPU profile (fewer samples, adaptive sampling, denoising, 720p default). `quality` is `draft` /
  `balanced` / `high`; `budgetMinutes` lowers samples frame by frame so the render fits the time you can spend.
  **Small-model friendly:** `blender_shot` makes a shot from a preset (`orb-reveal`, `turntable`, `title-3d`, `pillars-flythrough`,
  `floating-shapes`, `spotlight-stage`) and a few options, so a small local model never has to write a scene; `video_pipeline`
  runs script → voice → 3D shot → captions → final mp4 in one call and reuses finished scenes when called again after a failure.
  The worker renders one tiny preview frame first and refuses an empty one, keeps CPU-only machines inside what they can finish
  (resolution, clip length, time budget; every change is reported in `warnings`), and a shot given an `audio` file takes its length
  from it. A tool family (blender / tts / captions / render / pipeline) that fails 3 times in a row is stopped for a minute
  (`toolRetryLimit`, `toolRetryCooldownMs` in the config; `toolRetryLimit: 0` turns it off).
  Android/Termux (proot) has no GPU access for Blender, so there it is CPU-only: use `draft` and short clips, or run the Blender
  worker on a PC with a GPU and set `workers.blender` to its URL (like every worker it receives absolute paths, so the workspace
  folder must be visible at the same path on both machines, e.g. a shared/synced folder). For flat 2D story art keep using `scene_render` (much faster).
  Setup: `apt install blender ffmpeg` (or the Blender installer, or `YT_BLENDER_BIN`), then
  `pip install -r workers/requirements.txt` and
  `cd workers/blender && uvicorn main:app --host 127.0.0.1 --port 8105`. See
  `workers/blender/README.md` and `skills/yt-blender/SKILL.md`. Tests: `cd workers/blender && python -m unittest discover`.
- **Live progress, timeline review and cancel** — the render worker reports `stage` / `detail` /
  `progress` (probing → encoding `segment 12/48` → joining → audio → done) and the Auto-Forge panel
  shows it as a bar. Start Auto-Forge and answer OK to *“Pause before the render so you can edit the
  timeline”*: the cuts are planned first (`POST /plan`, ffprobe only), shown with a thumbnail poster per
  cut (click to play the source clip), and you can trim, move, split, replace, remove or add clips and
  change the music — or just tell the chat
  agent (“make clip 2 shorter”): it has `timeline_get` / `timeline_edit` and edits the same timeline
  live. Every edit carries the revision it was made on; a stale edit is rejected with the latest
  timeline, and only the **Render** button starts the render (it refuses a revision you have not seen).
  Encoded segments are cached (`YT_RENDER_CACHE`, default a temp dir, `off` to disable;
  `YT_RENDER_CACHE_MB`, default 2048), so after an edit only the changed cuts are encoded again.
  `POST /jobs/{id}/cancel` stops a render (ffmpeg is killed); closing the browser tab or pressing Stop
  does it for you. Standalone tools: `render_plan`, `render_cancel`, and `render_video` accepts `cuts`.
  Limits: the render itself is a batch ffmpeg job — edits made while it is encoding are not applied to
  it (cancel and render again; unchanged cuts come from the cache). Previews play the source clips,
  without transitions or effects.
- Worker tests (need `ffmpeg`; install `workers/requirements.txt` for the API test client):
  `cd workers && python -m unittest test_jobs`, `cd workers/render && python -m unittest test_core test_overlay_pillow test_api`,
  `cd workers/tts && python -m unittest test_langvoice test_api test_expressive`,
  `cd workers/captions && python -m unittest test_api`,
  `cd workers/graphics && python -m unittest test_core test_scene test_api`,
  `cd workers/blender && python -m unittest test_core test_driver test_api`. JS tests: `npm test`.


## Studio flow — scene-planned videos (research → … → compose)

A second pipeline next to classic Auto-Forge. In the chat box start it with `studio: <idea>` (HTTP: `POST /api/workflow/studio`
with `{idea, videoType?, backend?}`); the live board opens at `/storyboard.html?slug=<slug>`.

| step | what it does | writes (`autoforge/<slug>/`) |
|---|---|---|
| research | `topic_discover` | `research.md` |
| proposal | title, **video type**, aspect, hook, outline (optional approval: `studio.approveProposal`) | `proposal.json` |
| script | `yt-script` + the video type's skill (dialogue lines for `cartoon-dialogue`) | `script.md` |
| scene_plan | JSON scenes: `footage` / `cartoon` / `explainer` / `code` / `text` / `illustrated` (one repair retry, then a sentence-per-scene fallback) | `scene_plan.json` |
| assets | per scene: voice (`tts_synth`, or `tts_dialogue` for cartoons) → **exact duration from ffprobe** → picture (`scene_render` cartoon, `layer_render` explainer/code/text, `image_generate` → `story_render` illustrated, stock clip for footage). A failed scene is marked and skipped | `assets.json`, `voice.mp3`, `sNN.mp4` |
| edit | cut list + ffprobe check of every clip (optional pause: `studio.reviewBeforeCompose`) | `edit.json` |
| compose | backend render, then **ffprobe audio/video check** (audio present, aspect, duration, A/V drift, silence) — a failing check fails the step | `final.mp4`, `check.json` |

Video types (`lib/pipeline-defs.js`, each has a skill): `animated-explainer`, `cinematic`, `documentary-montage`, `cartoon-dialogue`, `code-explainer`, `story-explainer`.
Skills added: `vid-research`, `vid-proposal`, `vid-scene-plan`, `vid-animated-explainer`, `vid-cinematic`, `vid-documentary-montage`, `vid-cartoon-dialogue`, `vid-code-explainer`, `vid-story-explainer`.

### Two paths, chosen by the video type

| path | video types | how the pictures are made | needs |
|---|---|---|---|
| **flat / diagram** | `cartoon-dialogue`, `animated-explainer`, `code-explainer`, `cinematic`, `documentary-montage` | `scene_render` (vector characters), `layer_render` (animated text), stock footage | the graphics + render workers, no image model |
| **illustrated story** | `story-explainer` (scene kind `illustrated`) | `image_generate` makes ONE picture per scene, `story_render` moves it on the CPU | an image model (a provider in Settings, or Wan2GP) for 8-15 pictures; everything else is ffmpeg |

`story-explainer` is for a concept told as a short story with painted characters (e.g. Sodium and Chlorine becoming salt). Ask for it by
name, or say "story / love story / গল্প". The plan carries one `style` line and a `characters` map (id → fixed one-line look); both are pasted
into every picture prompt so the same people look the same in every scene. Scene `visual`: `{prompt, characters, motion, particles, bloom, flicker, labels}`.

**`story_render`** (`lib/story-render.js`, one ffmpeg run, no GPU): Ken Burns move (`zoomIn zoomOut panLeft panRight panUp panDown drift`),
particle layer (`rain snow dust fireflies embers`), bloom + flicker for fire and lamps, vignette, labels and word captions (libass, so Bengali /
Hindi shape correctly; install `fonts-noto-core`), fade in/out. It works on its own too: `story_render {image, duration, motion, particles, labels}`.

**Word captions** are burned for the whole video at compose time (`render_video` `overlayAss`), timed from the scene durations:
`studio.captions` = `"auto"` (illustrated / cartoon / footage scenes; the other kinds already show their own text), `true` (every scene) or `false`.

Studio settings (`config.json` → `studio`): `captions`, `consistency` (`"prompt"`, or `"reference"` = the first picture is sent to the image model as a
reference for the later ones), `imageResolution` (optional `WIDTHxHEIGHT`), `imageRetries` (default 1). If the image model fails twice in a row the
remaining illustrated scenes become text cards and the board says why. `sceneMaxSeconds` (default 20): `scene_render` refuses a longer single scene,
because one scene is one beat of the script. `storyResolution` (default 720) is the short side of `story_render` clips.

Compose backends (`"compose": {"backend": ...}`), an unusable choice falls back to `native` with a warning:

- `native` — the render worker (cuts + voice + music bed). Default.
- `remotion` — real React animation for explainer/code/text scenes. Copy `templates/remotion` to a folder, `npm install` there, set `compose.remotion.dir`. See `templates/remotion/README.md`.
- `hyperframes` — runs the command you put in `compose.hyperframes.command` (`{plan}` = compose-plan.json, `{out}`, `{dir}`); no CLI syntax is assumed.

`lib/av-check.js` can also be used on its own: `check(file, {expectDuration, aspect, requireAudio})`.

## Editor page (formerly the Auto-Forge button)

The **🎬 Editor** button in the chat header opens a full-screen video editor. You and the agent work on the same
timeline: every agent edit streams in live (🤖 indicator, History and Activity tabs), `suggest` mode lets you accept or
reject its proposals, and **🤖 Ask** sends the selected clip to the agent. On a phone the page uses a preview-on-top /
timeline-below layout with a bottom tool dock (Media, Text, Edit, Agent, Auto, Export).

**✨ Auto** runs the old Auto-Forge pipeline (research → script → voice → footage) and lays the result out as a new
project in the Editor instead of rendering blindly; render and upload from there.

If a stale `model` in `config.json` is not installed on the server, Auto falls back to an installed model and says so
instead of failing with `HTTP 404 … model 'x' not found`. Tests now run with their own `OLLAMA_STUDIO_CONFIG`, so
`npm test` can no longer overwrite your real config with `model: "fake"`.

## Footage flow: temporary folder, frame-aware placement, automatic cleanup

One flow for **Auto-Forge**, **chat-assembled videos** and **Editor projects**:

1. **Script** on a topic (Editor: *New project → enter a topic*; the agent runs the whole flow directly in the project).
2. **Temporary folder** `autoforge-tmp/<id>/` (`footage/`, `frames/`, `work/`). `footage_gather` downloads as many clips as the
   script needs (one English search phrase per spoken sentence; `stockFootage.maxClips`, default 90, `perLine`, default 2).
3. **Frame-aware placement** (`lib/footage-match.js`, global: `footage_match` tool, Auto-Forge step 4): every sentence is put on the
   voiceover timeline in whole frames at the project fps, matched to the clip that fits it (sampled frames judged by a vision model
   when one is available, else clip title/tags/query) and to the best frame window of that clip. Each sentence is cut into short
   shots (`stockFootage.cutSeconds`, default 2.6) from different clips. Cuts are gap-free and never exceed the clip; a short clip is
   repeated as consecutive cuts. In an Editor project `footage_match apply=true` places the clips directly on the video track.
4. **Cleanup**: when the final video exists (Auto-Forge/`render_video`, or the Editor export) the temp folder is deleted after the file
   is verified (non-empty). A failed/cancelled render keeps it. Editor projects keep it until the export succeeds; abandoned
   non-project folders are swept after `tempMaxAgeHours` (24). `temp_status` / `temp_cleanup` tools, `GET|DELETE /api/projects/:id/temp`.
   Note: after cleanup, timeline clips that point into the temp folder are offline — run `footage_gather` + `footage_match` to edit again.

### Leftovers after a video (`lib/cleanup.js`)

The studio flow, `scene_render`, `render_video` and Blender leave per-scene voices / clips / pictures, caption files, `.blend`
scratch and sometimes copies in the OS temp folder. They are now tidied up:

- **After a finished studio video** (only when `final.mp4` exists, is not empty and passed the audio/video check) the project
  folder `autoforge/<slug>/` keeps the deliverables - final video, thumbnail, subtitles (`.srt` / `.vtt`), script / plan / check
  files - and loses `voice.mp3`, `<scene>.mp3`, `<scene>.mp4`, `<scene>-picture.*`, `final.captions.ass`, concat lists, `.blend`,
  `.partial` files and the `footage/` folder. What went is listed in `<project>/cleanup.json`. A failed render keeps everything.
- **Temp folder**: our own work folders (`layer-*`, `story-*`, `blender_*`, `ytforge-graphics-*`), orphaned `.blend` / `.partial`
  files and old finished graphics in `<tmp>/ytforge-graphics` are removed when the server starts and after every video, once they
  are older than `cleanup.tmpMaxAgeMinutes` (120; 30 after a video). Nothing outside our own prefixes is touched.
- `cleanup` in the config: `mode` `auto` (delete) | `archive` (move into `<project>/_intermediates`) | `keep`; `keepVoice` keeps
  `voice.mp3`; `tmpMaxAgeMinutes`; `sweepOnStart`.
- **`cleanup_workspace` tool** for what is already lying around: dry run by default (lists), `apply: true` deletes. It covers
  finished projects under `autoforge/`, loose `voice|dialogue|music` files, old `graphics/` and `blender/` renders and the temp
  folder; `olderThanHours` (default 48) protects recent work.

### Hang guards
- every agent tool call has a deadline (`toolTimeoutMs`, 15 min; render/generation/footage 45 min; paused while waiting for a permission
  answer) and an AbortSignal that stops downloads, worker calls and ffmpeg;
- a run with no activity for `agentIdleTimeoutMs` (45 min) is aborted;
- helper binaries run through `lib/proc-guard.js` (hard timeout, process-group kill, killed on exit);
- the server (not the browser tab) watches Editor/chat renders (`renderDeadlineMs`), cancels a stuck encode and then cleans up;
- every stock download has its own timeout (`stockFootage.downloadTimeoutMs`), the gather phase a deadline (`gatherTimeoutMs`).

## Short shots & animated text (Auto-Forge)

**Many short shots.** Every sentence is cut into shots of about `stockFootage.cutSeconds` (default 2.6 s) taken from
different clips, so the picture changes with the words. `perLine: 2` downloads two clips per sentence (up to
`maxClips: 90`). Sentence boundaries are snapped to the real pauses in the voiceover, and each sentence uses the clips
that were searched for *that* sentence.

**Animated text in the narration's language.** For every `textAnimation.every`-th sentence (plus the hook and any
sentence with a number) a short phrase from the narration appears with one of 9 styles (pop, slideUp, slideSide,
wordPop, typewriter, wipe, zoomBlur, stamp, bounce). Text is never translated. The render worker burns it in with
libass (`overlayAss`), which shapes Bengali / Hindi / Arabic correctly. It needs an installed font for the script:

    apt install fonts-noto-core      # Debian / Termux proot (includes Noto Sans Bengali)

Without a font that covers the script the overlay is skipped with a warning instead of drawing empty boxes. Turn it
off with `"textAnimation": {"enabled": false}`; change the pace with `"stockFootage": {"cutSeconds": 2}`.

### Animated text + image layers (transparent, any colour, or over a video)

`layer_render` (wait), `layer_start` + `layer_status` (background job) and `layer_merge` render animated **text and
images** to frames and merge them into one file — locally with ffmpeg, no worker needed (text needs ffmpeg built with
libass; Bengali/Hindi/Arabic need a font, see above).

| background | meaning | output formats |
|---|---|---|
| `"transparent"` (default) | colourless, real alpha channel | `webm` (VP9 + alpha, small), `mov` (ProRes 4444, large, editor-friendly), `png-seq` (folder of RGBA `frame_00001.png` … + `layer.json`) |
| `"#1a2a6c"`, `"navy"` … | any solid colour | `mp4` (default), `webm`, `mov`, `png-seq` |
| `over: "clips/a.mp4"` | burned onto an existing video (size/fps kept, audio copied) | `mp4` (default), `mov`, `webm`, `png-seq` |

* **Text** — `texts: [{text, start, end, style, look, color, x, y, size}]`. `style` is one of the nine animations
  (`pop`, `slideUp`, `slideSide`, `wordPop`, `typewriter`, `wipe`, `zoomBlur`, `stamp`, `bounce`); `look` is the graphic
  style: `clean` (default), `neon` (glow), `comic`, `gold`, `retro`. `x`/`y` place the text (0..1 of the frame), `color`
  overrides the fill, `size` scales it. A per-letter `typewriter` is switched to `wordPop` for Bengali & co.
* **Images** — `images: [{file, start, end, x, y, width, animation, opacity}]` (png/jpg/webp/gif; convert SVG first with
  `graphics_render`). `animation`: `fade` (default), `none`, `zoomIn`, `pop`, `kenburns`, `float`, `slideFromLeft` /
  `Right` / `Top` / `Bottom`. Text is always drawn above the images.
* **Size** — `aspect` (`16:9`, `9:16`, `1:1`, `4:5`), `resolution` (short side in px, default 1080; 720 renders about
  twice as fast), `fps`, `duration`; with `over` the video's own size/fps/length are used.
* **How transparency works** — libass cannot write an alpha channel, so the text is rendered once on black and once on
  white and the alpha is recovered from the difference (`alpha = 1 − (white − black)/255`). That is exact for
  antialiased, blurred and fading text. MP4 cannot hold alpha: asking for it is an error that names the formats that can.
* **`layer_merge`** puts a finished `.webm` / `.mov` / png folder on a video (`start`, `x`, `y`, `fit`).
* **During Auto-Forge** set `"textAnimation": {"exportLayer": "webm"}` (or `mov` / `png-seq`) to also get the video's
  animated text as a transparent layer next to the final MP4 (`artifacts.textLayer`).

```json
{ "texts": [{"text": "50% FASTER", "start": 1, "end": 3.5, "style": "stamp", "look": "comic", "y": 0.3}],
  "images": [{"file": "assets/logo.png", "x": 0.85, "y": 0.15, "width": 0.14, "animation": "pop"}],
  "background": "transparent", "format": "webm", "resolution": 720, "name": "intro" }
```
Files are written under `layers/` unless `out` is given. Everything runs inside the workspace; paths outside it are refused.
