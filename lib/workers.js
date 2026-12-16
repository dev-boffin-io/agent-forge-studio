'use strict';

// Media-worker manager: start / stop / status for the local Python workers (tts, render, captions, graphics, blender).
// Workers are launched through ONE binary — `afs-workers run <name>` (workers/afs_workers.py, or the built dist/afs-workers).
//
//  - status   : probes GET <url>/health. running = answers; stopped = doesn't; "external" = answers but this studio didn't start it
//  - start/stop: spawn `afs-workers run <name> --port <port>` / kill that process tree (only ones started here)
//  - always-on: per-worker flag (saved in the studio dir). Those are started with the studio and restarted if they crash.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const cfg = require('./config');
const log = require('./log');

const win = process.platform === 'win32';
const osName = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform;
const EXE = 'afs-workers' + (win ? '.exe' : '');
const PLATFORM_EXE = `afs-workers-${osName}-${process.arch}` + (win ? '.exe' : '');
const NAMES = ['tts', 'render', 'captions', 'graphics', 'blender', 'desktop'];
const DEFAULT_PORT = { tts: 8101, render: 8102, captions: 8103, graphics: 8104, blender: 8105, desktop: 8106 };
// never started by "start all" / auto-start: it needs a real display and the PyQt6 shell (workers/desktop/shell.py) running on that PC
const MANUAL = new Set(['desktop']);
const INFO = {
  tts: 'speech + music', render: 'ffmpeg render, proxies, thumbnails', captions: 'Whisper captions',
  graphics: 'SVG / scene graphics', blender: '3D renders (needs Blender)',
  desktop: 'screen + mouse/keyboard (Windows; needs the desktop shell)',
};
const LOG_LINES = 300;

const state = new Map(); // name -> { child, startedAt, lines[], exitCode, restarts, stopping, timer }
const get = (n) => { if (!state.has(n)) state.set(n, { child: null, startedAt: 0, lines: [], exitCode: null, restarts: 0, stopping: false, timer: null }); return state.get(n); };

const isName = (n) => NAMES.includes(n);

/* ---------- always-on flags ---------- */

const flagFile = () => path.join(cfg.studioRoot(), 'workers.json');
function loadFlags() { try { return JSON.parse(fs.readFileSync(flagFile(), 'utf8')) || {}; } catch { return {}; } }
function setAlwaysOn(name, on) {
  if (!isName(name)) throw new Error(`unknown worker: ${name}`);
  const f = loadFlags(); f.alwaysOn = { ...(f.alwaysOn || {}), [name]: !!on };
  fs.mkdirSync(path.dirname(flagFile()), { recursive: true });
  fs.writeFileSync(flagFile(), JSON.stringify(f, null, 2));
  if (on) { const s = get(name); if (!(s.child && s.child.exitCode === null)) start(name).catch(log.swallow('workers', `always-on start ${name}`)); }
  return !!on;
}
const alwaysOn = (n) => !!(loadFlags().alwaysOn || {})[n];

/* ---------- where is the launcher? ---------- */

function launcher() {
  const exeDir = path.dirname(process.execPath);
  const distDir = path.join(__dirname, '..', 'dist');
  const cands = [process.env.AFS_WORKERS_BIN, cfg.loadConfig().workersBin,
    ...[exeDir, distDir].flatMap((dir) => [path.join(dir, EXE), path.join(dir, PLATFORM_EXE)])].filter(Boolean);
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return { cmd: c, pre: [], kind: 'binary' }; } catch { /* next */ } }
  for (const name of [EXE, PLATFORM_EXE]) {
    const onPath = spawnSync(win ? 'where' : 'which', [name], { encoding: 'utf8' });
    if (onPath.status === 0 && onPath.stdout.trim()) return { cmd: onPath.stdout.split(/\r?\n/)[0].trim(), pre: [], kind: 'binary' };
  }
  const script = path.join(__dirname, '..', 'workers', 'afs_workers.py');
  if (fs.existsSync(script)) return { cmd: process.env.AFS_PYTHON || (win ? 'python' : 'python3'), pre: [script], kind: 'python source' };
  return null;
}

function target(name) {
  const url = String((cfg.loadConfig().workers || {})[name] || `http://127.0.0.1:${DEFAULT_PORT[name]}`);
  let u; try { u = new URL(url); } catch { u = new URL(`http://127.0.0.1:${DEFAULT_PORT[name]}`); }
  const local = ['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(u.hostname);
  return { url: url.replace(/\/+$/, ''), host: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname, port: Number(u.port) || 80, local };
}

/* ---------- status ---------- */

async function probe(url) {
  const t0 = Date.now();
  try {
    const r = await fetch(url + '/health', { signal: AbortSignal.timeout(1500) });
    let body = null; try { body = await r.json(); } catch { /* not json */ }
    return { up: r.ok, ms: Date.now() - t0, health: body };
  } catch { return { up: false, ms: null, health: null }; }
}

async function status(name) {
  const t = target(name), s = get(name), p = await probe(t.url);
  const managed = !!(s.child && s.child.exitCode === null);
  let st;
  if (p.up) st = managed || !t.local ? 'running' : 'external';
  else st = managed ? 'starting' : 'stopped';
  return {
    name, info: INFO[name], url: t.url, port: t.port, local: t.local, state: st, running: p.up,
    managed, pid: managed ? s.child.pid : null, uptimeSec: managed ? Math.round((Date.now() - s.startedAt) / 1000) : null,
    alwaysOn: alwaysOn(name), restarts: s.restarts, exitCode: s.exitCode, latencyMs: p.ms, health: p.health,
  };
}

async function list() {
  const l = launcher();
  return { launcher: l ? `${l.cmd}${l.pre.length ? ' ' + l.pre[0] : ''} (${l.kind})` : null, workers: await Promise.all(NAMES.map(status)) };
}

/* ---------- start / stop ---------- */

function pushLog(s, chunk) {
  for (const line of String(chunk).split(/\r?\n/)) if (line) { s.lines.push(line.slice(0, 600)); if (s.lines.length > LOG_LINES) s.lines.shift(); }
}

async function start(name) {
  if (!isName(name)) throw new Error(`unknown worker: ${name}`);
  const s = get(name), t = target(name);
  if (s.child && s.child.exitCode === null) return status(name);
  if (!t.local) throw new Error(`${name} points to ${t.url} (remote) — nothing to start locally`);
  if ((await probe(t.url)).up) return status(name); // already answering (external)
  const l = launcher();
  if (!l) throw new Error('afs-workers not found: put the binary next to agent-forge-studio, on PATH, or set AFS_WORKERS_BIN / "workersBin" in the config');
  s.lines = []; s.exitCode = null; s.stopping = false; clearTimeout(s.timer);
  const child = spawn(l.cmd, [...l.pre, 'run', name, '--host', t.host, '--port', String(t.port)], {
    detached: !win, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' },
  });
  s.child = child; s.startedAt = Date.now();
  child.stdout.on('data', (d) => pushLog(s, d));
  child.stderr.on('data', (d) => pushLog(s, d));
  child.on('error', (e) => { pushLog(s, `spawn failed: ${e.message}`); s.exitCode = -1; });
  child.on('exit', (code) => {
    s.exitCode = code; if (s.child === child) s.child = null;
    if (!s.stopping && alwaysOn(name)) {            // crashed → restart with backoff (2s, 4s … max 30s)
      s.restarts++; const wait = Math.min(30000, 1000 * 2 ** Math.min(s.restarts, 5));
      pushLog(s, `exited (${code}) — restarting in ${wait / 1000}s`);
      s.timer = setTimeout(() => start(name).catch(log.swallow('workers', `restart ${name}`)), wait);
    }
  });
  return status(name);
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (win) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGTERM');
  } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
}

async function stop(name) {
  if (!isName(name)) throw new Error(`unknown worker: ${name}`);
  const s = get(name); s.stopping = true; clearTimeout(s.timer);
  if (s.child && s.child.exitCode === null) {
    const child = s.child;
    killTree(child);
    await new Promise((res) => { const t = setTimeout(() => { try { win ? killTree(child) : process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } res(); }, 4000); child.once('exit', () => { clearTimeout(t); res(); }); });
  }
  s.restarts = 0;
  return status(name);
}

const startAll = () => Promise.all(NAMES.filter((n) => !MANUAL.has(n)).map((n) => start(n).catch((e) => ({ name: n, state: 'error', error: e.message }))));
const stopAll = () => Promise.all(NAMES.map((n) => stop(n)));
const logs = (name) => (isName(name) ? get(name).lines.slice() : []);

function killAllSync() { for (const s of state.values()) { s.stopping = true; clearTimeout(s.timer); killTree(s.child); } }
process.on('exit', killAllSync);

function autostart() { for (const n of NAMES) if (!MANUAL.has(n) && alwaysOn(n)) start(n).catch(log.swallow('workers', `autostart ${n}`)); }

module.exports = { NAMES, list, status, start, stop, startAll, stopAll, setAlwaysOn, logs, autostart, killAllSync };
