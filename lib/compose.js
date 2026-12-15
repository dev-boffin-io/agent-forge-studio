'use strict';

// Compose backends — they all take the same input (the scene_plan + the rendered assets) and produce one mp4.
//
//   native      the built-in path: scene clips → `render_video` (ffmpeg worker): cuts, voice, music bed.   (default)
//   remotion    React compositions rendered by Remotion — real animation for explainer / code / text scenes.
//   hyperframes your own HyperFrames command, configured with placeholders — no CLI is assumed here.
//
// config.json:
//   "compose": { "backend": "native" | "remotion" | "hyperframes",
//                "remotion":    { "dir": "/path/to/remotion-project", "entry": "src/index.ts", "composition": "SceneVideo", "concurrency": 1 },
//                "hyperframes": { "command": "your-cli render {plan} --out {out}", "cwd": "/optional/dir" } }
//
// A backend that is selected but not usable falls back to `native` with a warning — a render never silently
// produces nothing.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BACKENDS = ['native', 'remotion', 'hyperframes'];

function backendConfig(cfg) { return (cfg && cfg.compose && typeof cfg.compose === 'object') ? cfg.compose : {}; }
function wantedBackend(cfg, override) {
  const b = String(override || backendConfig(cfg).backend || 'native').toLowerCase();
  return BACKENDS.includes(b) ? b : 'native';
}

/** Run a program without a shell. Resolves {code, stdout, stderr} (tails only); rejects on spawn failure / abort. */
function runProcess(cmd, args, { cwd, timeoutMs = 3600000, signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
    let out = ''; let err = '';
    const tail = (s, add) => (s + add).slice(-8000);
    const feed = (chunk, isErr) => { const t = String(chunk); if (isErr) err = tail(err, t); else out = tail(out, t); if (onLine) for (const l of t.split(/\r?\n/)) if (l.trim()) onLine(l.trim()); };
    child.stdout.on('data', (c) => feed(c, false));
    child.stderr.on('data', (c) => feed(c, true));
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    if (timer.unref) timer.unref();
    const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } reject(new Error('cancelled')); };
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); }
    child.on('error', (e) => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new Error(`${cmd} is not installed or not on PATH`) : e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }); });
  });
}

/** Is `dir` a usable Remotion project? */
function detectRemotion(dir) {
  if (!dir) return { ok: false, reason: 'compose.remotion.dir is not set' };
  const pkg = path.join(dir, 'package.json');
  if (!fs.existsSync(pkg)) return { ok: false, reason: `no package.json in ${dir}` };
  let j; try { j = JSON.parse(fs.readFileSync(pkg, 'utf8')); } catch { return { ok: false, reason: 'package.json is not valid JSON' }; }
  const deps = { ...(j.dependencies || {}), ...(j.devDependencies || {}) };
  if (!deps.remotion && !deps['@remotion/cli']) return { ok: false, reason: 'remotion is not listed in package.json' };
  if (!fs.existsSync(path.join(dir, 'node_modules'))) return { ok: false, reason: 'run `npm install` in the Remotion project first' };
  return { ok: true };
}

/** The plan as the compositions expect it: asset files copied into <remotion>/public/afs/<slug>/ and referenced relatively. */
function stagePlanForRemotion({ plan, assets, workDir, remotionDir, slug }) {
  const pub = path.join(remotionDir, 'public', 'afs', slug);
  fs.mkdirSync(pub, { recursive: true });
  const abs = (p) => (p ? (path.isAbsolute(p) ? p : path.join(workDir, p)) : null);
  const stage = (p) => {
    const a = abs(p);
    if (!a || !fs.existsSync(a)) return null;
    const name = path.basename(a);
    fs.copyFileSync(a, path.join(pub, name));
    return `afs/${slug}/${name}`;
  };
  const scenes = plan.scenes.map((s) => {
    const a = (assets.scenes && assets.scenes[s.id]) || {};
    return { ...s, duration: Number(a.duration) || s.duration, clip: stage(a.clip), audio: null };
  });
  return { ...plan, scenes, audio: stage(assets.voice) };
}

async function composeRemotion({ plan, assets, cfg, workDir, outAbs, slug, signal, onProgress, run = runProcess }) {
  const rc = backendConfig(cfg).remotion || {};
  const det = detectRemotion(rc.dir);
  if (!det.ok) throw new Error(`Remotion unavailable: ${det.reason}`);
  const staged = stagePlanForRemotion({ plan, assets, workDir, remotionDir: rc.dir, slug });
  const propsFile = path.join(rc.dir, 'public', 'afs', slug, 'plan.json');
  fs.writeFileSync(propsFile, JSON.stringify({ plan: staged }, null, 2));
  const args = ['remotion', 'render', rc.entry || 'src/index.ts', rc.composition || 'SceneVideo', outAbs, `--props=${propsFile}`, `--concurrency=${Number(rc.concurrency) || 1}`, '--log=info'];
  const r = await run('npx', args, { cwd: rc.dir, signal, timeoutMs: Number(rc.timeoutMs) || 3600000, onLine: (l) => { const m = /(\d+)\/(\d+)/.exec(l); if (m && onProgress) onProgress(Number(m[1]) / Math.max(1, Number(m[2]))); } });
  if (r.code !== 0) throw new Error(`remotion render failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`);
  if (!fs.existsSync(outAbs)) throw new Error('remotion finished but wrote no file');
  return { video: outAbs, backend: 'remotion' };
}

/** Split a configured command line into argv without a shell, keeping quoted paths and arguments intact. */
function splitCommand(template) {
  const out = []; let cur = ''; let quote = ''; let started = false;
  const text = String(template || '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = ''; continue; }
      if (ch === '\\' && quote === '"' && (text[i + 1] === '"' || text[i + 1] === '\\')) { cur += text[++i]; started = true; continue; }
      cur += ch; started = true; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (ch === '\\' && i + 1 < text.length && /[\s"'\\]/.test(text[i + 1])) { cur += text[++i]; started = true; continue; }
    if (/\s/.test(ch)) { if (started || cur) { out.push(cur); cur = ''; started = false; } continue; }
    cur += ch; started = true;
  }
  if (quote) throw new Error('unterminated quote in compose.hyperframes.command');
  if (started || cur) out.push(cur);
  return out;
}

/** HyperFrames: only runs a command YOU configured. Placeholders: {plan} {out} {dir}. */
async function composeHyperframes({ plan, assets, cfg, workDir, outAbs, slug, signal, run = runProcess }) {
  const hc = backendConfig(cfg).hyperframes || {};
  const template = String(hc.command || '').trim();
  if (!template) throw new Error('HyperFrames unavailable: set compose.hyperframes.command in config.json (placeholders {plan} {out} {dir})');
  const dir = path.join(workDir, 'autoforge', slug);
  fs.mkdirSync(dir, { recursive: true });
  const abs = (p) => (p ? (path.isAbsolute(p) ? p : path.join(workDir, p)) : null);
  const planFile = path.join(dir, 'compose-plan.json');
  fs.writeFileSync(planFile, JSON.stringify({ ...plan, audio: abs(assets.voice), scenes: plan.scenes.map((s) => { const a = (assets.scenes && assets.scenes[s.id]) || {}; return { ...s, duration: Number(a.duration) || s.duration, clip: abs(a.clip) }; }) }, null, 2));
  const argv = splitCommand(template).map((t) => t.replace('{plan}', planFile).replace('{out}', outAbs).replace('{dir}', dir));
  const r = await run(argv[0], argv.slice(1), { cwd: hc.cwd || dir, signal, timeoutMs: Number(hc.timeoutMs) || 3600000 });
  if (r.code !== 0) throw new Error(`hyperframes command failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`);
  if (!fs.existsSync(outAbs)) throw new Error('the HyperFrames command finished but wrote no file at {out}');
  return { video: outAbs, backend: 'hyperframes' };
}

const CAPTION_KINDS = new Set(['illustrated', 'cartoon', 'footage']);   // the other kinds already carry their own on-screen text

/**
 * Word-by-word captions for the whole video as ONE .ass file, timed from the scene durations (the scene clips are
 * cut back to back, so scene n starts where the sum of the earlier scenes ends). Returns {file, count} or null.
 * cfg.studio.captions: 'auto' (default) | true (every scene with narration) | false.
 */
function buildCaptionsAss({ plan, assets, cfg, outAbs }) {
  const mode = cfg && cfg.studio ? cfg.studio.captions : 'auto';
  if (mode === false || mode === 'off' || (cfg && cfg.textAnimation && cfg.textAnimation.enabled === false)) return null;
  const all = mode === true || mode === 'on' || mode === 'all';
  const kinetic = require('./kinetic-text');
  const timed = []; let t = 0;
  for (const s of plan.scenes) {
    const a = (assets.scenes && assets.scenes[s.id]) || {};
    const dur = Number(a.duration) || Number(s.duration) || 0;
    const text = String(s.narration || '').trim();
    if (a.clip && text && dur > 0.6 && (all || CAPTION_KINDS.has(s.kind))) timed.push({ line: timed.length, text, start: t + 0.05, end: t + dur - 0.2 });
    if (a.clip) t += dur;
  }
  if (!timed.length) return null;
  const overlays = kinetic.planWordCaptions({ timed, cfg });
  const built = kinetic.buildAss(overlays, { aspect: plan.aspect });
  if (!built) return null;
  const file = String(outAbs).replace(/\.mp4$/i, '') + '.captions.ass';
  fs.writeFileSync(file, built.ass);
  return { file, count: built.count };
}

/** Built-in path: the scene clips become cuts of the existing render worker (voice + music bed handled there). */
async function composeNative({ plan, assets, cfg, outAbs, executeTool, signal, onProgress }) {
  const cuts = [];
  for (const s of plan.scenes) {
    const a = (assets.scenes && assets.scenes[s.id]) || {};
    if (a.clip) cuts.push({ file: a.clip, start: 0, dur: Number(a.duration) || s.duration, fit: s.kind === 'cartoon' && plan.aspect !== '16:9' ? 'contain' : 'cover' });
  }
  if (!cuts.length) throw new Error('no scene clips to compose');
  let captions = null; const notes = [];
  try { captions = buildCaptionsAss({ plan, assets, cfg, outAbs }); } catch (e) { notes.push(`captions skipped: ${e.message}`); }
  const res = await executeTool('render_video', JSON.stringify({ cuts, audio: assets.voice || undefined, aspect: plan.aspect, out: outAbs, keepTemp: false, overlayAss: captions ? captions.file : undefined }), { cfg, signal, onProgress });
  let body = res && res.content;
  try { body = typeof body === 'string' ? JSON.parse(body) : body; } catch { /* keep text */ }
  if (!body || body.error || (!body.video && !body.stub)) throw new Error(`render_video failed: ${String((res && res.content) || 'no result').slice(0, 300)}`);
  if (body.stub) throw new Error('the render worker is offline (stub result) — start workers/render');
  return { video: body.video || outAbs, backend: 'native', detail: body, captions: captions ? captions.count : 0, ...(notes.length ? { warnings: notes } : {}) };
}

/** Pick the backend, run it, fall back to native when the chosen one is not usable. */
async function compose(opts) {
  const warnings = [];
  const want = wantedBackend(opts.cfg, opts.backend);
  const table = { native: composeNative, remotion: composeRemotion, hyperframes: composeHyperframes };
  if (want !== 'native') {
    try { const r = await table[want](opts); return { ...r, warnings: [...warnings, ...(r.warnings || [])] }; } catch (e) {
      if (opts.signal && opts.signal.aborted) throw e;
      warnings.push(`${want} backend failed (${e.message}) — used the built-in renderer instead`);
    }
  }
  const r = await composeNative(opts);
  return { ...r, warnings: [...warnings, ...(r.warnings || [])] };
}

module.exports = { BACKENDS, CAPTION_KINDS, buildCaptionsAss, wantedBackend, runProcess, detectRemotion, stagePlanForRemotion, composeNative, composeRemotion, composeHyperframes, compose };
