'use strict';

const log = require('./log');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { isSea } = require('./runtime');
const { writeSecretFile } = require('./secret-store');

// Source checkout: config.json + ./workspace live next to the code (as before).
// Single executable: there is no source tree, so the global config lives in GLOBAL_DIR instead.
const APP_ROOT = isSea() ? null : path.resolve(__dirname, '..');
const GLOBAL_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'youtube-studio');
// YOUTUBE_STUDIO_CONFIG (or the legacy OLLAMA_STUDIO_CONFIG) lets tests (and unusual installs)
// keep the config away from the source tree.
const CONFIG_PATH = process.env.YOUTUBE_STUDIO_CONFIG || process.env.OLLAMA_STUDIO_CONFIG
  ? path.resolve(process.env.YOUTUBE_STUDIO_CONFIG || process.env.OLLAMA_STUDIO_CONFIG)
  : (APP_ROOT ? path.join(APP_ROOT, 'config.json') : path.join(GLOBAL_DIR, 'config.json'));
const LEGACY_WORKSPACE = APP_ROOT ? path.join(APP_ROOT, 'workspace') : null;

const DEFAULT_CONFIG = {
  endpoint: 'http://localhost:11434',
  model: '',
  agent: 'create',
  thinking: false,
  visionModel: '',             // optional: a vision-capable model that describes images when the chat model can't see them
  maxUploadMB: 500,
  recallAuto: true,            // auto-inject keyword matches from older history (SQLite FTS5; needs Node >= 22.5)
  temperature: 0.6,
  numCtx: 0,                   // 0 = auto (detect from the model, capped by autoCtxMax); or a fixed number
  autoCtxMax: 131072,
  smallModel: '',              // optional cheaper model ref for titles + summaries
  apiKey: '',                  // optional key for the default provider (plain local Ollama needs none)
  providers: {},               // extra providers: { id: { type: 'ollama'|'openai'|'anthropic', endpoint, apiKey|apiKeyEnv, contextWindow, maxTokens } }
  defaultProvider: 'default',  // 'default' = the top-level `endpoint`
  youtube: {                    // Google OAuth client for the YouTube Studio agent
    clientId: '',
    clientSecret: '',
    redirectUri: '',            // empty = derived from the request host (/auth/youtube/callback)
  },
  instagram: {                  // Meta Instagram OAuth credentials
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  facebook: {                   // Meta Facebook OAuth credentials
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  google: {                     // Google API credentials for Gmail, Drive/Docs, Calendar and Business Profile
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  github: {                     // GitHub personal access token (or set GITHUB_TOKEN / GH_TOKEN)
    token: '',
    apiBase: 'https://api.github.com',
    accountName: '',
  },
  mcp: {},                     // { name: { type: 'local', command: [...], environment: {} } | { type: 'remote', url, headers } }
  lsp: {},                     // { name: { command: [...], extensions: ['.py'] } } or false to disable LSP
  websearch: { provider: 'exa' }, // exa | ddg | searxng (+ url) — automatic fallback across providers
  http: { allowHosts: [], allowPrivate: [], allowEnv: [], maxBytes: 2 * 1024 * 1024, followRedirects: false, maxRedirects: 5 },
  pexelsApiKey: '',             // Pexels API key for stock footage (or set PEXELS_API_KEY in the env)
  pixabayApiKey: '',            // Pixabay API key for stock footage (or set PIXABAY_API_KEY in the env)
  videoAspect: '16:9',          // Auto-Forge frame: 16:9 (YouTube) | 9:16 (Shorts/Reels) | 1:1 | 4:5
  videoResolution: 1080,        // shorter edge in px (720 is much faster on phones/Termux)
  voiceLang: '',                // hint for Latin-script narration (es, fr, de...); other scripts are auto-detected
  ttsEngine: 'auto',            // voice engine: auto (Kokoro offline where it speaks the language, edge-tts otherwise) | kokoro (offline only) | edge
  ttsVoice: '',                 // force one voice (edge-tts or Kokoro name) for everything; leave empty for automatic native voices
  voiceRate: '-4%',             // edge-tts prosody: slightly slower usually sounds more natural
  voicePitch: '+0Hz',
  voiceVolume: '+0%',
  voiceGender: '',              // male | female: pick a matching neural voice for the narrator (empty = language default)
  voiceAge: '',                 // child | young | adult | elder: shapes the narrator's pitch and speed
  voiceEmotion: '',             // happy | sad | calm | serious | ... a default mood for the whole narration
  voiceExpressive: false,       // true: every sentence gets an emotion guessed from its words and punctuation
  toolTimeoutMs: 900000,       // hang guard: any agent tool call is stopped after this (render/AI generation/footage get at least 45 min); toolTimeouts: {name: ms} overrides
  agentIdleTimeoutMs: 2700000, // hang guard: a run with no activity at all for this long is aborted (waiting for the person does not count)
  renderDeadlineMs: 2700000,   // an Editor export / chat render that has not finished by then is cancelled (temporary footage is kept)
  tempMaxAgeHours: 24,         // abandoned temporary footage folders (not bound to an Editor project) are removed after this
  stockFootage: {               // limits for downloaded stock clips
    maxClipSeconds: 30, minClipSeconds: 2, maxClipMB: 60, orientation: '',
    maxClips: 90, perLine: 2,   // clips per script: up to maxClips, perLine clips downloaded for each spoken sentence
    cutSeconds: 2.6,            // the video changes shot about every cutSeconds (shorter = more clips used, faster pace)
    downloadTimeoutMs: 90000, gatherTimeoutMs: 600000,   // hang guards: one download / the whole gather phase
    visionBudgetSeconds: 180,   // frame-by-frame vision matching stops after this long; the rest is matched by clip metadata
  },
  compose: {                    // studio flow (lib/studio-flow.js): which backend turns the scene plan into the final mp4
    backend: 'native',          // 'native' (render worker) | 'remotion' | 'hyperframes' — an unusable choice falls back to native
    remotion: { dir: '', entry: 'src/index.ts', composition: 'SceneVideo', concurrency: 1 },   // dir = a project copied from templates/remotion
    hyperframes: { command: '', cwd: '' },   // your own command; placeholders {plan} {out} {dir}
  },
  studio: {
    approveProposal: false, reviewBeforeCompose: false,   // ask before scripting / before composing
    captions: 'auto',            // burned-in word captions from the narration: 'auto' (illustrated / cartoon / footage scenes) | true (all scenes) | false
    consistency: 'prompt',       // illustrated videos: 'prompt' = style + character lines in every picture prompt | 'reference' = also pass the first picture as a reference image
    imageResolution: '',         // optional WIDTHxHEIGHT sent to image_generate (leave empty: the model's own size, the aspect is asked for in the prompt)
    imageRetries: 1,             // extra tries per picture before the scene becomes a text card
  },
  cleanup: {                     // what a finished video leaves behind (per-scene voices / clips / pictures, .blend scratch, copies in the temp folder)
    mode: 'auto',                // 'auto' = delete after the final video passed its check | 'archive' = move into <project>/_intermediates | 'keep' = leave everything
    keepVoice: false,            // keep the finished voice track (voice.mp3) next to final.mp4
    tmpMaxAgeMinutes: 120,       // our own temp folders / stray renders older than this are swept (on start and after every video)
    sweepOnStart: true,
  },
  sceneMaxSeconds: 20,           // scene_render refuses longer single scenes (one scene = one beat of the script)
  storyResolution: 720,          // short side of story_render clips in pixels
  textAnimation: {              // animated on-screen phrases in the narration's own language (burned in by the render worker)
    enabled: true,
    mode: 'words',              // 'words' = Shorts-style 1–3 word comic captions on every sentence | 'phrases' = one key phrase per `every` sentences
    wordsPerCaption: 2, captionLook: 'comic',   // words mode: chunk size (1–3) and look (clean|neon|comic|gold|retro)
    every: 2,                   // phrases mode: a phrase for every 2nd sentence (+ the hook and every sentence with a number)
    maxSeconds: 3.2, maxWords: 6, llm: true,   // llm: let the model pick the key phrase + style (falls back to the sentence itself)
    exportLayer: '',            // also write the animated text as a TRANSPARENT layer next to the video: 'webm' | 'mov' | 'png-seq' ('' = off)
  },
  music: {                      // local background music, no API key
    enabled: true, dir: 'music', volume: 0.12, duck: true, fadeSeconds: 2,
    generate: true,             // no music file found: make original music that fits the mood (needs the TTS worker, no API key)
    mood: '',                   // force a mood (happy, sad, calm, romantic, epic, tense, mysterious, scary, playful, energetic, inspiring, nostalgic); empty = guess from the script
  },
  workers: {                    // local media workers (start with uvicorn; see workers/*/main.py)
    tts: 'http://127.0.0.1:8101',
    render: 'http://127.0.0.1:8102',
    captions: 'http://127.0.0.1:8103',
    graphics: 'http://127.0.0.1:8104',
    blender: 'http://127.0.0.1:8105',   // optional: 3D / cinematic renders (GPU when Blender finds one, else CPU)
    desktop: 'http://127.0.0.1:8106',   // optional: screen + mouse/keyboard on the Windows PC running workers/desktop/shell.py (LAN: http://<pc-ip>:8106 + desktopToken)
  },
  wan2gp: {                     // Wan2GP MCP server (local or remote): image / video / audio generation, see lib/wan2gp.js
    url: 'http://127.0.0.1:8000/mcp',
    token: '',                  // optional Bearer token (for a reverse proxy in front of a remote server)
    headers: {},
    timeoutMs: 1800000,         // one whole generation
    pollSeconds: 20,
    maxDownloadMB: 2048,
    defaults: {},               // { image: {model_type, resolution…}, video: {…}, audio: {…} } merged into every request of that kind
  },
  imageGen: {                   // image generation with a PROVIDER's own model (no Wan2GP needed), see lib/mediagen.js
    backend: 'auto',            // auto = Wan2GP when enabled, otherwise the provider model below | wan2gp | provider
    custom: false, endpoint: '', apiKey: '', // separate provider: own endpoint + key for image generation only (model is then the plain model id)
    model: '',                  // "<providerId>/<model>", e.g. "gemini/gemini-3.1-flash-image-preview"
    api: 'auto',                // wire format: auto (from the endpoint) | openai | gemini | openrouter
    size: '',                   // optional WIDTHxHEIGHT default, e.g. 1024x1024
    timeoutMs: 300000,
  },
  videoGen: {                   // video generation with a provider's own model (no Wan2GP needed)
    backend: 'auto', model: '', api: 'auto',
    custom: false, endpoint: '', apiKey: '', // separate provider (own endpoint + key) for video generation only
    size: '',                   // optional WIDTHxHEIGHT (decides landscape/portrait), e.g. 1280x720
    seconds: 0,                 // optional default clip length (0 = the model's own default)
    timeoutMs: 1800000, pollIntervalMs: 5000, maxDownloadMB: 1024,
  },
  audioGen: {                   // audio generation with a provider's own model (no Wan2GP needed)
    backend: 'auto', model: '', api: 'auto',
    custom: false, endpoint: '', apiKey: '', // separate provider (own endpoint + key) for audio generation only
    voice: '',                  // optional voice name/id (provider-specific)
    format: '',                 // optional format hint (mp3, wav, ...)
    timeoutMs: 300000, maxDownloadMB: 128,
  },
  skills: { paths: [] },
  maxIterations: 200,
  workflow: { isolateWorktrees: false }, // opt-in: run each subagent in its own detached git worktree
  requestTimeoutMs: 600000,
  autoCompact: true,
  wakeOnProcessExit: true,     // when a background process finishes and the agent is idle, start a short turn so it reports the result
  verify: { enabled: true },
  nudgePrompt: true,           // when a turn stops with unfinished work, ask the user before nudging the agent to continue
  terminal: true,              // show the user-facing terminal panel (run shell commands directly in the working directory)
  fsAccess: 'workspace',       // 'workspace' confines file tools to the project; 'system' allows absolute paths anywhere
  // rules; value = allow|ask|deny, or a pattern map (last matching rule wins).
  permission: {
    edit: 'allow',
    bash: {
      '*': 'ask', 'ls *': 'allow', 'pwd': 'allow', 'git status*': 'allow', 'git diff*': 'allow', 'git log*': 'allow',
      'yt-dlp *': 'ask', 'whisper *': 'ask', 'ffmpeg *': 'ask', 'rm *': 'deny',
    },
    outside_workspace: 'ask', // file tools touching an absolute path outside the project (fsAccess must be 'system')
    http_request: 'ask',
    publish: 'ask',           // anything public on YouTube (yt_upload / yt_set_visibility public) ALWAYS needs explicit consent
    browser_read: 'allow',    // navigate, snapshot, screenshots, wait
    browser_write: 'ask',     // click, type, select, upload, download, submit
    desktop_read: 'ask',      // desktop_screenshot / desktop_look: a picture of the whole screen
    desktop_write: 'ask',     // desktop_act: real mouse and keyboard (the desktop shell also confirms every click/type/key)
  },
  instructions: [],            // extra instruction files, e.g. ["docs/rules.md", "~/my-rules.md"]
  toolOutput: {},              // { maxLines, maxBytes } before long tool output is saved to <studio data dir>/tool-output/
  systemPrompt:
    'You are an autonomous senior software engineer and multi-platform content agent working inside the current project directory. ' +
    'You read and change real files ONLY by calling the provided tools. Never invent file contents in plain text and claim they exist — actually call the tools. ' +
    'Work step by step: explore with list_files/glob/grep/read_file, then edit, then verify (tests/build). Prefer edit_file for small changes. EDITING RULES: (1) read_file the target region right before every edit — never edit from memory, file contents change and old tool output is pruned; (2) copy old_string character-for-character from the read_file output (without the "N: " prefixes, with real newlines, never literal \\n escapes); (3) if an edit fails, do NOT retry with a guessed variation — read the actual lines (the error shows the closest match) and use edit_file with start_line/end_line, or write_file for small files; (4) match the existing code style, imports, naming and helpers of the project instead of inventing new ones; after changing code run the project tests/linter with bash; (5) if the same action fails twice or the user rejects a command, change approach or ask with the question tool instead of repeating it. All paths are relative to the project directory. ' +
    'You can also research, plan, create content, and operate across platforms (YouTube, Instagram, Facebook, Google, GitHub). ' +
    'You draft scripts, packages, plans, replies and analysis with real tools, and you operate channels directly when asked: upload videos/posts (yt_upload, facebook_post_text/link/photo, instagram_publish_photo/reel), manage visibility/settings, list uploads and read stats. ' +
    'You can also work with Gmail (gmail_*), Google Drive and Docs (drive_*, docs_*), Google Calendar (calendar_*) and GitHub (github_*) when the task calls for it. ' +
    'Never invent a number, a result or a source: if a figure would strengthen a line and you do not have one, ask for it or write the line without it. ' +
    'Use the deterministic tools (hook_score, title_lint, edit_list, chapters_from_transcript, retention_read, viral_rank) when relevant. ' +
    'Research the open web when facts matter, download reference assets into the workspace, upload artifacts with upload_file, and install a GitHub skill when a task needs a workflow you do not have. ' +
    'Use browser automation when platform APIs are unavailable or for tasks that require interacting with UIs. ' +
    'Only when a task needs a native desktop app, use the desktop_* tools (desktop_look to find things on screen, desktop_act to click/type, a fresh screenshot after every action); never type passwords or other secrets, and stop (desktop_stop) if the person denies an action. ' +
    'When finished, give a short summary of what you did.',
};

const { AsyncLocalStorage } = require('node:async_hooks');
const workDirScope = new AsyncLocalStorage();

let workDir = process.cwd();

/** Base project directory (not affected by per-agent worktree scope). */
function getBaseWorkDir() { return workDir; }
/** Directory the agent works in (wherever you launch it). */
function getWorkDir() { return workDirScope.getStore() || workDir; }

/** Run `fn` with workDir temporarily overridden (used for per-agent worktree isolation). */
function withWorkDir(dir, fn) { return workDirScope.run(path.resolve(String(dir)), fn); }

// Studio data (sessions, uploads, recall index, snapshots, ...) lives in the user's HOME, never inside the project:
//   ~/.ytstudio/<project-name>-<hash>/{sessions,uploads,tool-output,plans,agents,skills,commands,snapshot.git,recall.db,config.json}
// One folder per project directory, so session data of different projects never mixes.
// Override the root with $YOUTUBE_STUDIO_HOME (or the legacy $OLLAMA_STUDIO_HOME).
const STUDIO_HOME = path.resolve(
  process.env.YOUTUBE_STUDIO_HOME || process.env.OLLAMA_STUDIO_HOME || path.join(os.homedir(), '.ytstudio'),
);
const VIRTUAL_PREFIX = '.studio';        // canonical prefix used in tool paths (".studio/uploads/x")
const VIRTUAL_ALIASES = ['.studio', '.ytstudio']; // .ytstudio is kept for data/skills created by older builds

function projectKey(dir) {
  const name = path.basename(dir).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 40) || 'project';
  return `${name}-${crypto.createHash('sha1').update(dir).digest('hex').slice(0, 8)}`;
}
function studioRoot() { return STUDIO_HOME; }

/**
 * The agent addresses its data folder as ".studio/…" (read_file, list_files, grep … resolve that alias), but a shell knows nothing
 * about it: "unzip .studio/uploads/x.zip" looks inside the PROJECT and fails. For commands that run on the host this rewrites a
 * standalone ".studio" / "./.studio" word to the real folder. Words like ~/.studio, $HOME/.studio, foo/.studio or .studio-x are
 * left alone. Runs after the permission check, so it grants nothing an absolute path did not already.
 */
function expandStudioAlias(command, dir = studioDir()) {
  const real = process.platform === 'win32' ? dir : dir.replace(/([^\w@%+=:,./-])/g, '\\$1');   // keep paths with spaces usable in bash
  return String(command).replace(/(?<![\w./~$-])(?:\.\/)?\.studio(?=[\/\s"'`;|&)<>]|$)/g, () => real);
}
function studioDir() { return path.join(STUDIO_HOME, projectKey(getBaseWorkDir())); }

function setWorkDir(dir) {
  const resolved = path.resolve(String(dir || process.cwd()));
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) throw new Error(`not a directory: ${resolved}`);
  workDir = fs.realpathSync(resolved);
  // Launched from the app's own folder? Use the legacy sandbox so the studio never edits itself.
  if (APP_ROOT && workDir === APP_ROOT) {
    fs.mkdirSync(LEGACY_WORKSPACE, { recursive: true });
    workDir = fs.realpathSync(LEGACY_WORKSPACE);
  }
  fs.mkdirSync(studioDir(), { recursive: true });
  const meta = path.join(studioDir(), 'project.json');
  if (!fs.existsSync(meta)) writeSecretFile(meta, JSON.stringify({ path: workDir, created: new Date().toISOString() }, null, 2) + '\n');
  return workDir;
}

function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') log.warn('config', `cannot read ${file}`, e);
    return {};
  }
  try { return JSON.parse(raw); } catch (e) {
    // a hand-edited file with a typo: say so (once), keep a copy, and fall back to defaults instead of crashing
    log.error('config', `${file} is not valid JSON — using defaults until it is fixed`, e);
    try { fs.copyFileSync(file, file + '.broken'); } catch (e2) { log.debug('config', 'could not back up the broken config', e2); }
    return {};
  }
}

/** defaults < global config.json < <studio data dir>/config.json (~/.ytstudio/<project>/config.json) */
function loadConfig() {
  const global = readJson(CONFIG_PATH);
  const local = readJson(path.join(studioDir(), 'config.json'));
  const merged = { ...DEFAULT_CONFIG, ...global, ...local };
  merged.permission = { ...DEFAULT_CONFIG.permission, ...(global.permission || {}), ...(local.permission || {}) };
  merged.workflow = { ...DEFAULT_CONFIG.workflow, ...(global.workflow || {}), ...(local.workflow || {}) };
  for (const k of ['providers', 'mcp']) merged[k] = { ...(global[k] || {}), ...(local[k] || {}) };
  for (const k of ['stockFootage', 'textAnimation', 'music', 'http', 'workers', 'wan2gp', 'imageGen', 'videoGen', 'audioGen', 'studio']) merged[k] = { ...DEFAULT_CONFIG[k], ...(global[k] || {}), ...(local[k] || {}) };
  merged.compose = { ...DEFAULT_CONFIG.compose, ...(global.compose || {}), ...(local.compose || {}) };
  for (const k of ['remotion', 'hyperframes']) merged.compose[k] = { ...DEFAULT_CONFIG.compose[k], ...((global.compose || {})[k] || {}), ...((local.compose || {})[k] || {}) };
  return merged;
}

function saveConfig(patch) {
  const current = readJson(CONFIG_PATH);
  const next = { ...current, ...(patch || {}) };
  if (patch && patch.providers) {
    // the browser only ever sees masked keys; keep the stored secret when it sends the mask back
    const old = current.providers || {};
    next.providers = {};
    for (const [id, p] of Object.entries(patch.providers)) {
      if (!/^[A-Za-z0-9_-]+$/.test(id) || id === 'default') continue;
      const np = { ...p };
      if (typeof np.apiKey === 'string' && np.apiKey.startsWith('••••')) np.apiKey = (old[id] && old[id].apiKey) || '';
      if (!np.apiKey) delete np.apiKey;
      next.providers[id] = np;
    }
  }
  if (patch && typeof patch.apiKey === 'string' && patch.apiKey.startsWith('••••')) next.apiKey = current.apiKey || '';
  if (!next.apiKey) delete next.apiKey;
  for (const key of ['pexelsApiKey', 'pixabayApiKey']) {
    if (patch && typeof patch[key] === 'string' && patch[key].startsWith('••••')) next[key] = current[key] || '';
    if (typeof next[key] === 'string') next[key] = next[key].trim();
    if (!next[key]) delete next[key];
  }
  for (const provider of ['youtube', 'instagram', 'facebook', 'google']) {
    if (patch && patch[provider]) {
      const old = current[provider] || {};
      next[provider] = { ...old, ...patch[provider] };
      if (typeof next[provider].clientSecret === 'string' && next[provider].clientSecret.startsWith('••••')) next[provider].clientSecret = old.clientSecret || '';
      next[provider].clientId = String(next[provider].clientId || '').trim();
      next[provider].clientSecret = String(next[provider].clientSecret || '').trim();
      next[provider].redirectUri = String(next[provider].redirectUri || '').trim() || (old.redirectUri || '');
      if (!next[provider].clientId && !next[provider].clientSecret) delete next[provider];
    }
  }
  if (patch && patch.github) {
    const old = current.github || {};
    next.github = { ...old, ...patch.github };
    if (typeof next.github.token === 'string' && next.github.token.startsWith('••••')) next.github.token = old.token || '';
    delete next.github.tokenMasked;
    next.github.token = String(next.github.token || '').trim();
    next.github.apiBase = String(next.github.apiBase || '').trim() || old.apiBase || DEFAULT_CONFIG.github.apiBase;
    next.github.accountName = String(next.github.accountName || '').trim();
    if (!next.github.token && !next.github.accountName && next.github.apiBase === DEFAULT_CONFIG.github.apiBase) delete next.github;
  }
  if (patch && patch.wan2gp) {
    const old = current.wan2gp || {};
    const w = { ...old, ...patch.wan2gp };
    if (typeof w.token === 'string' && w.token.startsWith('••••')) w.token = old.token || '';
    w.token = String(w.token || '').trim();
    w.url = String(w.url || '').trim();
    if (w.headers && typeof w.headers === 'object') {
      w.headers = Object.fromEntries(Object.entries(w.headers).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('••••') ? ((old.headers || {})[k] || '') : v]).filter(([, v]) => v !== ''));
    }
    if (!w.token) delete w.token;
    if (!w.url) delete w.url;
    if (w.headers && !Object.keys(w.headers).length) delete w.headers;
    next.wan2gp = w;
  }
  for (const key of ['imageGen', 'videoGen', 'audioGen']) {
    if (patch && patch[key]) {
      const g = { ...(current[key] || {}), ...patch[key] };
      g.backend = ['auto', 'wan2gp', 'provider'].includes(g.backend) ? g.backend : 'auto';
      g.api = ['auto', 'openai', 'gemini', 'openrouter'].includes(g.api) ? g.api : 'auto';
      for (const f of ['model', 'size', 'voice', 'format']) { g[f] = String(g[f] == null ? '' : g[f]).trim(); if (!g[f]) delete g[f]; }
      // separate provider: the browser only sees a masked key; keep the stored secret when it sends the mask back
      g.custom = g.custom === true || g.custom === 'true';
      g.endpoint = String(g.endpoint == null ? '' : g.endpoint).trim().replace(/\/+$/, '');
      if (g.endpoint && !/^https?:\/\//i.test(g.endpoint)) g.endpoint = '';
      if (!g.endpoint) delete g.endpoint;
      g.apiKey = String(g.apiKey == null ? '' : g.apiKey).trim();
      if (g.apiKey.startsWith('••••')) g.apiKey = String((current[key] || {}).apiKey || '');
      if (!g.apiKey) delete g.apiKey;
      for (const f of ['seconds', 'timeoutMs', 'pollIntervalMs', 'maxDownloadMB']) {
        const n = Number(g[f]);
        if (Number.isFinite(n) && n > 0) g[f] = n; else delete g[f];
      }
      next[key] = g;
    }
  }
  if (typeof next.endpoint === 'string') next.endpoint = next.endpoint.trim().replace(/\/+$/, '');
  if (!next.endpoint) next.endpoint = DEFAULT_CONFIG.endpoint;
  // The app-root config lives beside the checkout, not in a dedicated secret dir: chmod the
  // file to 0600 but never chmod the checkout itself to 0700.
  writeSecretFile(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', { secureDir: !APP_ROOT });
  return loadConfig();
}

module.exports = {
  APP_ROOT, CONFIG_PATH, GLOBAL_DIR, DEFAULT_CONFIG, STUDIO_HOME,
  getWorkDir, getBaseWorkDir, setWorkDir, withWorkDir, studioDir, studioRoot, projectKey, VIRTUAL_PREFIX, VIRTUAL_ALIASES, expandStudioAlias, loadConfig, saveConfig,
};
