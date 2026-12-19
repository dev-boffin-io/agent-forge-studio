#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { spawn } = require('node:child_process');

const cfg = require('./lib/config');
const llm = require('./lib/llm');
const mcp = require('./lib/mcp');
const wan2gp = require('./lib/wan2gp');
const mediagen = require('./lib/mediagen');
const lsp = require('./lib/lsp');
const snapshot = require('./lib/snapshot');
const skills = require('./lib/skills');
const procs = require('./lib/procs');
const workers = require('./lib/workers');
const terminal = require('./lib/terminal');
const ws = require('./lib/workspace');
const sessions = require('./lib/sessions');
const agents = require('./lib/agents');
const { runAgent, compactSession, generateTitle, resolveConfig, contextSize } = require('./lib/agent');
const journal = require('./lib/journal');
const commands = require('./lib/commands');
const attach = require('./lib/attach');
const runtime = require('./lib/runtime');
const log = require('./lib/log');
const { statusFor, explain } = require('./lib/errors');
const timeline = require('./lib/timeline');
const project = require('./lib/project');
const projectAssets = require('./lib/project-assets');
const tempwork = require('./lib/tempwork');
const renderWatch = require('./lib/render-watch');
const procGuard = require('./lib/proc-guard');
const { serveFile, downloadBlockedReason } = require('./lib/serve-file');
const { createWaker } = require('./lib/wake');
const { createGuard, hostOnly, parseCookies: parseGuardCookies } = require('./lib/guard');

// A bug in one request/tool must never take the whole studio (and a running agent) down: log it and keep serving.
let crashCount = 0;
process.on('uncaughtException', (err) => { crashCount++; log.error('process', 'uncaught exception', err); if (crashCount > 50) process.exit(1); });
process.on('unhandledRejection', (err) => { log.error('process', 'unhandled promise rejection', err instanceof Error ? err : new Error(String(err))); });

/* ---------- CLI:  agent-forge-studio [dir] [--port N] [--host H] [-c | --continue] [-s ID] [--agent NAME] ---------- */

function parseArgs(argv) {
  const o = { dir: null, port: Number(process.env.PORT || 4312), host: process.env.HOST || '127.0.0.1', cont: false, session: null, agent: null, requireToken: /^(1|true|yes)$/i.test(process.env.AGENT_STUDIO_REQUIRE_TOKEN || process.env.YOUTUBE_STUDIO_REQUIRE_TOKEN || process.env.OLLAMA_STUDIO_REQUIRE_TOKEN || ''), allowHosts: [], allowOrigins: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') o.port = Number(argv[++i]);
    else if (a === '--host') o.host = argv[++i];
    else if (a === '--dir' || a === '-d') o.dir = argv[++i];
    else if (a === '--continue' || a === '-c') o.cont = true;
    else if (a === '--session' || a === '-s') o.session = argv[++i];
    else if (a === '--agent') o.agent = argv[++i];
    else if (a === '--allow-host') o.allowHosts.push(argv[++i]);
    else if (a === '--allow-origin') o.allowOrigins.push(argv[++i]);
    else if (a === '--require-token') o.requireToken = true;
    else if (a === '-h' || a === '--help') {
      console.log('usage: agent-forge-studio [dir] [--port N] [--host H] [-c|--continue] [-s <session-id>] [--agent <name>] [--require-token] [--allow-host NAME] [--allow-origin URL]');
      process.exit(0);
    } else if (!a.startsWith('-') && !o.dir) o.dir = a;
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));

const guard = createGuard({
  bindHost: args.host,
  token: process.env.AGENT_STUDIO_TOKEN || process.env.YOUTUBE_STUDIO_TOKEN || process.env.OLLAMA_STUDIO_TOKEN || '',
  requireToken: args.requireToken,
  extraHosts: [
    ...String(process.env.AGENT_STUDIO_ALLOWED_HOSTS || process.env.YOUTUBE_STUDIO_ALLOWED_HOSTS || process.env.OLLAMA_STUDIO_ALLOWED_HOSTS || '').split(','),
    ...args.allowHosts,
  ],
  extraOrigins: [
    ...String(process.env.AGENT_STUDIO_ALLOWED_ORIGINS || process.env.YOUTUBE_STUDIO_ALLOWED_ORIGINS || process.env.OLLAMA_STUDIO_ALLOWED_ORIGINS || '').split(','),
    ...args.allowOrigins,
  ],
});

function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  return guard.tokenRequired || guard.allowedHosts.has(hostOnly(hostHeader));
}

function originAllowed(origin) {
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const h = hostOnly(u.host);
  return guard.tokenRequired || guard.allowedHosts.has(h);
}

function requestAllowed(headers = {}, method = 'GET', pathname = '/') {
  return guard.check({ method, headers }, new URL(pathname, 'http://localhost')).ok;
}

function parseCookies(req) {
  const header = (req && req.headers && req.headers.cookie) || (typeof req === 'string' ? req : '');
  return parseGuardCookies(header);
}

const PUBLIC_DIR = cfg.APP_ROOT ? path.join(cfg.APP_ROOT, 'public') : null; // null in the single-executable build (assets are embedded)

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
};

function sendJson(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(data);
}

function projectWorkerPayload(view) {
  // The render worker may run from a different cwd; give it absolute source paths but keep the
  // revisioned project document unchanged for the UI.
  const copy = JSON.parse(JSON.stringify(view));
  const abs = (value) => {
    if (!value) return value;
    try { return ws.safeResolve(value); } catch { return value; }
  };
  for (const clip of copy.clips || []) {
    if (clip.file) clip.file = abs(clip.file);
    if (clip.effects && typeof clip.effects === 'object') {
      for (const key of ['file', 'lut', 'fontFile', 'overlayFile', 'maskFile']) {
        if (clip.effects[key]) clip.effects[key] = abs(clip.effects[key]);
      }
    }
    if (clip.transition && typeof clip.transition === 'object' && clip.transition.file) {
      clip.transition.file = abs(clip.transition.file);
    }
  }
  if (copy.settings && copy.settings.musicFile) copy.settings.musicFile = abs(copy.settings.musicFile);
  return copy;
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}


function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const send = (ext, data) => { res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(data); };
  const notFound = () => { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); };

  if (runtime.isSea()) {                       // single executable: files are embedded in the binary
    const key = path.posix.normalize(rel).replace(/^\/+/, '');
    if (key.startsWith('..')) { res.writeHead(403); return res.end('Forbidden'); }
    const data = runtime.getAsset(key);
    return data ? send(path.extname(key), data) : notFound();
  }

  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => (err ? notFound() : send(path.extname(filePath), data)));
}

/* ---------- run/permission bookkeeping ---------- */

const running = new Map();            // sessionId -> run { ac, events, subs, base }
const pendingPermissions = new Map(); // permissionId -> { resolve, reject, sessionId }
const pendingQuestions = new Map();   // questionId -> { resolve, sessionId }
require('./lib/locks').setLiveness((id) => running.has(id));   // a path claim only blocks another agent while its owner is really running

/** Drop saved tool output older than 7 days. */
function pruneToolOutput() {
  const dir = path.join(cfg.studioDir(), 'tool-output');
  try {
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      if (Date.now() - fs.statSync(f).mtimeMs > 7 * 86400000) fs.rmSync(f, { force: true });
    }
  } catch (e) { if (e.code !== 'ENOENT') log.debug('server', 'tool-output cleanup failed', e); }
}

/** { ctx, used, tps } for a session (or a blank one when `session` is null) on `modelRef` (falls back to the configured model). */
async function contextInfo(modelRef, session) {
  const c = cfg.loadConfig();
  const ref = modelRef || (session && session.model) || c.model;
  let ctx = 0;
  try { ctx = (await resolveConfig(c, ref)).numCtx || 0; } catch (e) { log.debug('server', 'context window unknown (provider unreachable?)', e); }
  return { ctx, used: session ? contextSize(session) : 0, tps: (session && session.lastTps) || 0 };
}

const isTitled = () => false;
const agentInfo = (a) => ({ name: a.name, description: a.description || '', mode: a.mode, builtin: !!a.builtin, source: a.source || 'builtin' });

/* ---------- API ---------- */

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  const seg = pathname.split('/').filter(Boolean); // ['api', ...]

  if (pathname.startsWith('/auth/')) return handleAuth(req, res, url);
  if (/^\/api\/(youtube|instagram|facebook|google|github)\/(connect|status|credentials)$/.test(pathname)) return handleAuthApi(req, res, url);

  if (pathname === '/api/state' && method === 'GET') {
    return sendJson(res, 200, {
      workDir: cfg.getWorkDir(),
      startup: startup,
      agents: agents.primaryAgents().map(agentInfo),
      subagents: agents.subagents().map(agentInfo),
      commands: Object.values(commands.loadCommands()).map((c) => ({ name: c.name, description: c.description })),
      skills: Object.values(skills.loadSkills(cfg.loadConfig())).map((x) => ({ name: x.name, description: x.description })),
      lsp: lsp.available(cfg.loadConfig()),
      terminal: cfg.loadConfig().terminal !== false,
    });
  }

  if (pathname === '/api/workdir' && method === 'POST') {
    if (running.size) throw new Error('stop running agents before changing directory');
    const body = await readBody(req);
    const dir = cfg.setWorkDir(body.dir);
    mcp.stop(); lsp.stop(); procs.killAll();
    pruneToolOutput();
    if (cfg.loadConfig().snapshots !== false) snapshot.warmUp().catch(log.swallow('snapshot', 'warm-up failed'));
    return sendJson(res, 200, { workDir: dir, latest: await sessions.latest() });
  }

  if (pathname === '/api/config' && method === 'GET') return sendJson(res, 200, llm.maskConfig(cfg.loadConfig()));
  if (pathname === '/api/config' && (method === 'PUT' || method === 'POST')) return sendJson(res, 200, llm.maskConfig(cfg.saveConfig(await readBody(req))));
  // context usage badge: window of the model + tokens used by the session (0 for a new session)
  if (pathname === '/api/context' && method === 'GET') {
    const sid = url.searchParams.get('session');
    return sendJson(res, 200, await contextInfo(url.searchParams.get('model'), sid ? await sessions.get(sid).catch(() => null) : null));
  }

  if (pathname === '/api/defaults' && method === 'GET') return sendJson(res, 200, cfg.DEFAULT_CONFIG);

  if (pathname === '/api/models' && method === 'GET') {
    const models = await llm.listAll(cfg.loadConfig());
    return sendJson(res, 200, { models, providers: Object.values(llm.providersOf(cfg.loadConfig())).map((p) => ({ id: p.id, type: p.type, endpoint: p.endpoint })) });
  }

  if (pathname === '/api/providers/test' && method === 'POST') {
    const b = await readBody(req);
    const saved = llm.providersOf(cfg.loadConfig())[b.id] || {};
    const key = typeof b.apiKey === 'string' && !b.apiKey.startsWith('••••') ? b.apiKey : saved.apiKey;
    const type = ['openai', 'anthropic'].includes(b.type) ? b.type : 'ollama';
    const models = await llm.listModels({ type, endpoint: b.endpoint, apiKey: key, headers: b.headers });
    return sendJson(res, 200, { ok: true, count: models.length, models: models.slice(0, 50).map((m) => m.name) });
  }

  if (pathname === '/api/workers' && method === 'GET') return sendJson(res, 200, await workers.list());
  if (pathname === '/api/workers/start-all' && method === 'POST') { await workers.startAll(); return sendJson(res, 200, await workers.list()); }
  if (pathname === '/api/workers/stop-all' && method === 'POST') { await workers.stopAll(); return sendJson(res, 200, await workers.list()); }
  if (seg[1] === 'workers' && seg.length === 4 && workers.NAMES.includes(seg[2])) {
    const w = seg[2], act = seg[3];
    if (act === 'logs' && method === 'GET') return sendJson(res, 200, { name: w, lines: workers.logs(w) });
    if (method === 'POST' && act === 'start') { try { return sendJson(res, 200, await workers.start(w)); } catch (e) { return sendJson(res, 400, { error: e.message }); } }
    if (method === 'POST' && act === 'stop') return sendJson(res, 200, await workers.stop(w));
    if (method === 'POST' && act === 'restart') { await workers.stop(w); try { return sendJson(res, 200, await workers.start(w)); } catch (e) { return sendJson(res, 400, { error: e.message }); } }
    if ((method === 'PUT' || method === 'POST') && act === 'always-on') { const b = await readBody(req); workers.setAlwaysOn(w, !!b.enabled); return sendJson(res, 200, await workers.status(w)); }
  }

  if (pathname === '/api/processes' && method === 'GET') {
    const sid = url.searchParams.get('sessionId');
    return sendJson(res, 200, { processes: procs.list(), ...(sid ? { sessionRunning: running.has(sid) } : {}) });
  }
  if (seg[1] === 'processes' && seg.length === 3 && method === 'DELETE') return sendJson(res, 200, procs.kill(seg[2]));

  if (pathname === '/api/terminal' && method === 'GET') return sendJson(res, 200, { terminals: terminal.list() });
  if (pathname === '/api/terminal' && method === 'POST') {
    if (cfg.loadConfig().terminal === false) return sendJson(res, 403, { error: 'the terminal is disabled in the config' });
    const b = await readBody(req);
    return sendJson(res, 200, terminal.start(b.command, cfg.loadConfig()));
  }
  if (seg[1] === 'terminal' && seg.length === 3 && method === 'DELETE') return sendJson(res, 200, terminal.stop(seg[2]));
  if (seg[1] === 'terminal' && seg.length === 4 && seg[3] === 'stream' && method === 'GET') {
    const t = terminal.get(seg[2]);
    if (!t) return sendJson(res, 404, { error: 'no such terminal' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    sse(res, { type: 'start', id: t.id, command: t.command, cwd: t.cwd, pid: t.pid, running: t.running });
    for (const c of t.chunks) sse(res, { type: 'output', stream: c.stream, text: c.text, seq: c.seq });
    if (!t.running) {
      sse(res, { type: 'exit', code: t.exit_code, durationMs: t.elapsed_ms, killed: t.killed });
      return res.end();
    }
    const unsub = terminal.subscribe(t.id, (ev) => {
      sse(res, ev);
      if (ev.type === 'exit') { unsub(); try { res.end(); } catch { /* closed */ } }
    }) || (() => {});
    // the process may have exited between the snapshot above and subscribe(): close the race
    const now = terminal.get(t.id);
    if (now && !now.running) {
      sse(res, { type: 'exit', code: now.exit_code, durationMs: now.elapsed_ms, killed: now.killed });
      unsub();
      return res.end();
    }
    res.on('close', () => { if (unsub) unsub(); });
    return;
  }

  if (pathname === '/api/mcp' && method === 'GET') {
    await mcp.ensureStarted(cfg.loadConfig());
    return sendJson(res, 200, { servers: mcp.status() });
  }
  // Settings → Wan2GP "Test connection": uses the form values (not yet saved); a masked token means "keep the stored one"
  if (pathname === '/api/wan2gp/test' && method === 'POST') {
    const body = await readBody(req);
    const c = cfg.loadConfig();
    const old = c.wan2gp || {};
    const w = { ...old, ...((body && body.wan2gp) || {}), enabled: true };
    if (typeof w.token === 'string' && w.token.startsWith('••••')) w.token = old.token || '';
    return sendJson(res, 200, await wan2gp.status({ ...c, wan2gp: w }));
  }
  // Settings → provider image/video/audio generation "Check": which backend/provider/wire format a request would use (form values, no network call, no cost)
  if (pathname === '/api/mediagen/check' && method === 'POST') {
    const body = await readBody(req);
    const c = cfg.loadConfig();
    const next = { ...c };
    for (const k of ['imageGen', 'videoGen', 'audioGen']) {
      if (!(body && body[k] && typeof body[k] === 'object')) continue;
      next[k] = { ...(c[k] || {}), ...body[k] };
      if (typeof next[k].apiKey === 'string' && next[k].apiKey.startsWith('••••')) next[k].apiKey = (c[k] && c[k].apiKey) || '';   // the browser only holds the mask
    }
    return sendJson(res, 200, mediagen.describe(next));
  }
  // Settings → separate provider "Fetch models": model ids of that endpoint (form values; the key may arrive masked)
  if (pathname === '/api/mediagen/models' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const kind = String(body.kind || '');
    if (!mediagen.KINDS.includes(kind)) return sendJson(res, 400, { error: 'kind must be image, video or audio' });
    const saved = (cfg.loadConfig()[kind + 'Gen']) || {};
    const key = typeof body.apiKey === 'string' && !body.apiKey.startsWith('••••') ? body.apiKey : (saved.apiKey || '');
    try { return sendJson(res, 200, await mediagen.listModels(kind, { endpoint: body.endpoint, apiKey: key, api: body.api })); }
    catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/mcp/reload' && method === 'POST') return sendJson(res, 200, { servers: await mcp.reload(cfg.loadConfig()) });

  if (pathname === '/api/agents' && method === 'GET') {
    return sendJson(res, 200, { agents: Object.values(agents.loadAgents()).map(agentInfo) });
  }

  /* --- files in the working directory --- */
  // one directory level at a time (the UI expands folders lazily, so a huge folder never freezes anything)
  if (pathname === '/api/tree' && method === 'GET') {
    const dir = ws.safeResolve(url.searchParams.get('path') || '') && (url.searchParams.get('path') || '');
    const level = await ws.listDir(dir);
    return sendJson(res, 200, { workDir: cfg.getWorkDir(), ...level, tree: level.entries });
  }
  if (pathname === '/api/download' && (method === 'GET' || method === 'HEAD')) {
    const rel = url.searchParams.get('path') || '';
    const full = ws.safeResolve(rel);
    const st = await fsp.stat(full).catch(() => null);
    if (!st) throw new Error('not found');
    // never hand out a build output that a running process is still writing (partial / corrupt file)
    const blocked = downloadBlockedReason(rel, st, procs.list().some((p) => p.running));
    if (blocked) return sendJson(res, 409, { error: blocked, busy: true });
    if (st.isDirectory()) {
      const base = path.basename(full) || 'folder';
      const safeName = base.replace(/[^\w.-]+/g, '_') || 'folder';
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${safeName}.zip"` });
      if (method === 'HEAD') return res.end();
      const args = ['-r', '-q', '-', '.'];
      const proc = spawn('zip', args, { cwd: full, stdio: ['ignore', 'pipe', 'pipe'] });
      proc.stdout.pipe(res);
      proc.stderr.on('data', () => {});
      proc.on('error', (e) => { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' }); if (!res.writableEnded) res.end('zip failed: ' + e.message); });
      proc.on('close', (code) => { if (!res.writableEnded) { if (code !== 0 && !res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('zip failed'); } else if (res.writableEnded) {} else res.end(); } });
      res.on('close', () => { try { proc.kill('SIGKILL'); } catch { /* already finished */ } });   // client left: stop zipping
      return;
    }
    // regular file: Content-Length + Range (Pause/Resume), streamed from disk
    return serveFile(req, res, full, st, { filename: path.basename(full) });
  }
  if (pathname === '/api/logs' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(log.tail(Number(url.searchParams.get('lines')) || 200) + '\n');
  }
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, node: process.version, workDir: cfg.getWorkDir(), studioDir: cfg.studioDir(), running: running.size, snapshots: snapshot.status() || 'on', uptime: Math.round(process.uptime()) });
  }
  if (pathname === '/api/file') {
    const rel = url.searchParams.get('path') || '';
    if (method === 'GET') return sendJson(res, 200, { path: rel, content: await ws.readFile(rel) });
    if (method === 'PUT') { const b = await readBody(req, 64 * 1024 * 1024); return sendJson(res, 200, await ws.writeFile(b.path || rel, b.content)); }
    if (method === 'DELETE') return sendJson(res, 200, await ws.deleteFile(rel));
  }

  /* --- sessions --- */
  if (seg[1] === 'sessions') {
    if (seg.length === 2) {
      if (method === 'GET') {
        const projectId = url.searchParams.get('projectId');
        let list = await sessions.list();
        if (projectId) list = list.filter((r) => r.projectId === projectId);
        return sendJson(res, 200, { sessions: list.map((r) => ({ ...r, running: running.has(r.id) })) });
      }
      if (method === 'POST') {
        const b = await readBody(req);
        const c = cfg.loadConfig();
        const projectId = b.projectId ? String(b.projectId) : null;
        if (projectId) {
          try { project.get(projectId); } catch (e) {
            if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code });
            throw e;
          }
        }
        return sendJson(res, 201, await sessions.create({ agent: b.agent || c.agent || 'build', model: b.model || c.model, title: b.title || '', projectId }));
      }
    }
    const id = seg[2];
    if (seg.length === 3) {
      if (method === 'GET') {
        const s = await sessions.get(id);
        // `history` = messages that were summarised out of the model's context: the chat still shows them unchanged (huge tool output is clipped for transport)
        const history = (await sessions.archiveRead(id, s.archived || 0)).map((m) => (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 20000 ? { ...m, content: m.content.slice(0, 20000) + '\n… (clipped in the chat view; /export has everything)' } : m));
        return sendJson(res, 200, { ...s, history, running: running.has(id), context: await contextInfo(s.model, s) });
      }
      if (method === 'DELETE') { running.get(id)?.ac.abort(); return sendJson(res, 200, await sessions.remove(id)); }
      if (method === 'PUT' || method === 'PATCH') {
        const b = await readBody(req);
        const s = await sessions.get(id);
        if (typeof b.title === 'string') s.title = b.title.slice(0, 120);
        if (typeof b.agent === 'string' && agents.getAgent(b.agent)) s.agent = b.agent;
        if (typeof b.model === 'string') s.model = b.model;
        await sessions.save(s);
        return sendJson(res, 200, sessions.summary(s));
      }
    }
    if (seg.length === 4 && seg[3] === 'fork' && method === 'POST') {
      const b = await readBody(req);
      return sendJson(res, 201, await sessions.fork(id, b.upTo));
    }
    if (seg.length === 4 && seg[3] === 'rewind' && method === 'POST') {          // drop a user message and everything after it (Edit / Resend)
      if (running.has(id)) throw new Error('session is running; stop it first');
      const b = await readBody(req);
      const s = await sessions.get(id);
      const i = Number(b.index);
      if (!Number.isInteger(i) || i < 0 || i >= s.messages.length || s.messages[i].role !== 'user' || s.messages[i].summary) throw new Error('can only rewind to one of your own messages');
      s.messages = s.messages.slice(0, i);
      s.lastPrompt = 0; s.lastCount = 0; s.revert = null; s.interrupted = false;
      await sessions.save(s);
      return sendJson(res, 200, { ok: true, messages: i });
    }
    if (seg.length === 5 && seg[3] === 'messages' && (method === 'PATCH' || method === 'PUT')) {   // edit an assistant reply in place
      if (running.has(id)) throw new Error('session is running; stop it first');
      const b = await readBody(req);
      const s = await sessions.get(id);
      const m = s.messages[parseInt(seg[4], 10)];
      if (!m || m.summary || m.role !== 'assistant' || typeof b.content !== 'string') throw new Error('only assistant replies can be edited in place');
      m.content = b.content;
      await sessions.save(s);
      return sendJson(res, 200, { ok: true });
    }
    if (seg.length === 4 && seg[3] === 'compact' && method === 'POST') {
      const c = cfg.loadConfig();
      const s = await sessions.get(id);
      const r = await compactSession({ session: s, model: s.model || c.model, config: c });
      return sendJson(res, 200, r);
    }
    if (seg.length === 4 && (seg[3] === 'undo' || seg[3] === 'redo') && method === 'POST') {
      if (running.has(id)) throw new Error('session is running; stop it first');
      const s = await sessions.get(id);
      const r = seg[3] === 'undo' ? await journal.undo(s) : await journal.redo(s);
      await sessions.save(s);
      return sendJson(res, 200, r);
    }
    if (seg.length === 4 && seg[3] === 'export' && method === 'GET') {
      const format = url.searchParams.get('format') === 'json' ? 'json' : 'md';
      if (format === 'json') return sendJson(res, 200, await sessions.exportTree(id), { 'Content-Disposition': `attachment; filename="${id}.json"` });
      const s = await sessions.get(id);
      const md = require('./lib/export').toMarkdown(s, await sessions.transcript(s));
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${id}.md"` });
      return res.end(md);
    }
    if (seg.length === 4 && seg[3] === 'summaries' && method === 'GET') {
      const s = await sessions.get(id);
      let list = s.summaries || [];
      if (!list.length) {   // sessions summarised before summaries were recorded: show the live one
        const live = s.messages.find((x) => x.summary && x.role === 'user');
        if (live) list = [{ n: 1, ts: s.updatedAt, text: live.content.replace(/^Summary of the earlier conversation:\n/, ''), covered: null, legacy: true }];
      }
      return sendJson(res, 200, { summaries: list, archived: s.archived || 0, compactions: s.compactions || 0 });
    }
  }

  if (pathname === '/api/upload' && method === 'POST') {
    const limit = (Number(cfg.loadConfig().maxUploadMB) || 500) * 1048576;
    return sendJson(res, 200, await attach.store(req, url.searchParams.get('name') || 'file', limit));
  }
  const up = pathname.match(/^\/api\/uploads\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  if (up && method === 'GET') {
    const file = attach.fileOf(up[1]);
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st) return sendJson(res, 404, { error: 'no such attachment' });
    const ext = attach.extOf(up[1]);
    const inlineImg = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext];
    res.writeHead(200, {
      'Content-Type': inlineImg || 'application/octet-stream', 'Content-Length': st.size, 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
      ...(inlineImg ? {} : { 'Content-Disposition': `attachment; filename="${up[1].slice(9)}"` }),   // never render uploaded html/svg from our origin
    });
    return fs.createReadStream(file).pipe(res);
  }

  if (pathname === '/api/permission' && method === 'POST') {
    const b = await readBody(req);
    const p = pendingPermissions.get(b.id);
    if (!p) throw new Error('no such pending permission');
    pendingPermissions.delete(b.id);
    p.resolve(['once', 'always'].includes(b.reply) ? b.reply : 'reject');
    if (running.get(p.sessionId)) publish(running.get(p.sessionId), { type: 'permission_resolved', id: b.id, reply: b.reply });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/answer' && method === 'POST') {
    const b = await readBody(req);
    const q = pendingQuestions.get(b.id);
    if (!q) throw new Error('no such pending question');
    pendingQuestions.delete(b.id);
    q.resolve(String(b.answer ?? ''));
    if (running.get(q.sessionId)) publish(running.get(q.sessionId), { type: 'question_resolved', id: b.id, answer: String(b.answer ?? '') });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/shutdown' && method === 'POST') {
    // refuse cross-site requests so a random web page (or another local process) can't stop the studio
    if (!guard.canControl(req)) return sendJson(res, 403, { error: 'forbidden' });
    sendJson(res, 200, { ok: true });
    console.log('shutdown requested from the UI');
    setTimeout(() => process.exit(0), 150);   // 'exit' hooks stop background processes, MCP and LSP children
    return;
  }

  if (pathname === '/api/abort' && method === 'POST') {
    const b = await readBody(req);
    running.get(b.sessionId)?.ac.abort();
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/quit' && method === 'POST') {
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 150);
    return;
  }

  /* --- agent-forge platform: skill hub, research, downloads, Auto-Forge, browser --- */
  if (pathname === '/api/commands' && method === 'GET') {
    return sendJson(res, 200, { commands: Object.values(commands.loadCommands()) });
  }
  if (pathname === '/api/skills/discover' && method === 'GET') {
    const hub = require('./lib/skillhub');
    try {
      const data = await hub.discoverSkills(url.searchParams.get('q') || '', { limit: Number(url.searchParams.get('limit')) || 10 });
      return sendJson(res, 200, { ok: true, ...data, installed: hub.installedSkills() });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message, repos: [] }); }
  }
  if (pathname === '/api/skills/repo' && method === 'GET') {
    const hub = require('./lib/skillhub');
    try { return sendJson(res, 200, { ok: true, ...(await hub.listGitHubSkills(url.searchParams.get('source') || '')) }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: e.message, skills: [] }); }
  }
  if (pathname === '/api/skills/install/preview' && method === 'POST') {
    const b = await readBody(req); const hub = require('./lib/skillhub');
    try { return sendJson(res, 200, await hub.previewInstall(String(b.source || ''), { id: b.id ? String(b.id) : undefined, path: b.path ? String(b.path) : undefined, all: !!b.all })); }
    catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if ((pathname === '/api/skills/install' || pathname === '/api/skills/install/confirm') && method === 'POST') {
    const b = await readBody(req); const hub = require('./lib/skillhub');
    try {
      if (b.sha || b.commit || b.previewToken || b.token || pathname.endsWith('/confirm')) {
        const out = await hub.confirmInstall(String(b.source || ''), { sha: String(b.sha || b.commit || ''), previewToken: String(b.previewToken || b.token || ''), force: !!b.force });
        return sendJson(res, 200, { ...out, skills: skills.listSkills(), installed: hub.installedSkills() });
      }
      return sendJson(res, 200, await hub.previewInstall(String(b.source || ''), { id: b.id ? String(b.id) : undefined, path: b.path ? String(b.path) : undefined, all: !!b.all }));
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message, skills: skills.listSkills() }); }
  }
  if (pathname === '/api/skills/uninstall' && method === 'POST') {
    const b = await readBody(req); const hub = require('./lib/skillhub');
    try { const out = hub.uninstallSkill(String(b.id || '')); return sendJson(res, 200, { ...out, skills: skills.listSkills(), installed: hub.installedSkills() }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/skills/installed' && method === 'GET') {
    const hub = require('./lib/skillhub');
    return sendJson(res, 200, { installed: hub.installedSkills(), skills: skills.listSkills() });
  }
  if (pathname === '/api/research' && method === 'GET') {
    const web = require('./lib/web');
    try { return sendJson(res, 200, { ok: true, ...(await web.research(url.searchParams.get('q') || '', { count: Number(url.searchParams.get('count')) || 8, fetchCount: Number(url.searchParams.get('fetch')) || 4 })) }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: e.message, results: [] }); }
  }
  if (pathname === '/api/download' && method === 'POST') {
    const b = await readBody(req); const web = require('./lib/web');
    try {
      const dest = String(b.path || '').replace(/\\/g, '/');
      const out = await web.downloadUrl(String(b.url || ''), {
        destDir: dest ? (path.posix.dirname(dest) === '.' ? '' : path.posix.dirname(dest)) : undefined,
        filename: dest ? path.posix.basename(dest) : b.filename,
        overwrite: !!b.overwrite,
      });
      return sendJson(res, 200, out);
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/files' && method === 'GET') {
    const dir = url.searchParams.get('path') || '.';
    const level = await ws.listDir(dir === '.' ? '' : dir);
    return sendJson(res, 200, { files: level.entries, cwd: dir });
  }
  /* --- Editor projects: persistent multi-layer documents shared by the UI and the chat agent --- */
  if (pathname === '/api/projects' && method === 'GET') return sendJson(res, 200, { projects: project.listProjects() });
  if (pathname === '/api/projects' && method === 'POST') {
    const b = await readBody(req);
    try {
      const created = project.create({ id: b.id, name: b.name, settings: b.settings, tracks: b.tracks, clips: b.clips, author: b.author });
      return sendJson(res, 201, { project: created });
    } catch (e) {
      if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code });
      throw e;
    }
  }
  if ((pathname === '/api/assets' || pathname === '/api/library/assets') && method === 'GET') {
    return sendJson(res, 200, { assets: projectAssets.listAssets() });
  }
  if ((pathname === '/api/assets/import' || pathname === '/api/library/assets/import') && method === 'POST') {
    const b = await readBody(req);
    try { return sendJson(res, 201, { asset: projectAssets.importAsset({ source: b.source, as: b.as, overwrite: !!b.overwrite }) }); }
    catch (e) {
      if (e instanceof projectAssets.AssetError) return sendJson(res, e.status, { error: e.message, code: e.code });
      throw e;
    }
  }
  /* --- Editor: start a project from a topic (script → temp folder → footage → frame-matched timeline, done by the agent) --- */
  if (pathname === '/api/projects/start' && method === 'POST') {
    const b = await readBody(req);
    const topic = String(b.topic || '').trim();
    if (!topic) return sendJson(res, 400, { error: 'a topic is required' });
    try {
      const created = project.create({ name: String(b.name || topic).slice(0, 80), settings: { mode: 'direct' }, author: 'user' });
      const temp = tempwork.forProject(created.id, topic);
      const kickoff = require('./lib/editor-flow').kickoffPrompt({ topic, script: b.script ? String(b.script) : '', temp, projectId: created.id });
      return sendJson(res, 201, { project: created, temp: { id: temp.id, dir: temp.dirRel, footage: temp.footageRel }, kickoff });
    } catch (e) {
      if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code });
      throw e;
    }
  }
  if (pathname === '/api/temp' && method === 'GET') return sendJson(res, 200, { temp: tempwork.list() });
  if (seg[1] === 'projects' && seg.length === 4 && seg[3] === 'temp' && (method === 'GET' || method === 'DELETE')) {
    const id = seg[2];
    try { project.get(id); } catch (e) { if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code }); throw e; }
    const found = tempwork.findForProject(id);
    if (method === 'GET') {
      return sendJson(res, 200, { exists: !!found, ...(found ? { dir: found.dirRel, ...tempwork.sizeOf(found.dir), locked: tempwork.isLocked(found.id) } : {}), cleaned: tempwork.tombstone(`proj-${tempwork.safeId(id)}`) });
    }
    if (!found) return sendJson(res, 200, { ok: true, removed: false, note: 'nothing to delete' });
    return sendJson(res, 200, tempwork.cleanupProject(id, { reason: 'deleted by the user' }));
  }
  if (seg[1] === 'projects' && seg.length >= 3) {
    const id = seg[2];
    if (seg.length === 4 && seg[3] === 'events' && method === 'GET') {
      let initial;
      try { initial = project.openProject(id); } catch (e) {
        if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code });
        throw e;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      sse(res, { type: 'ready', project: initial });
      const unsub = project.onChange(id, (event) => sse(res, event));
      const keep = setInterval(() => { try { if (!res.writableEnded) res.write(': ping\n\n'); } catch { /* closed */ } }, 25000);
      if (keep.unref) keep.unref();
      res.on('close', () => { clearInterval(keep); unsub(); });
      return;
    }
    try {
      if (seg.length === 3 && method === 'GET') return sendJson(res, 200, { project: project.openProject(id) });
      if (seg.length === 4 && seg[3] === 'suggest' && method === 'POST') {
        const b = await readBody(req);
        return sendJson(res, 201, { project: project.suggest(id, { baseRevision: b.baseRevision, ops: b.ops, author: b.author || 'user' }) });
      }
      if (seg.length === 6 && seg[3] === 'suggestions' && (seg[5] === 'accept' || seg[5] === 'reject') && method === 'POST') {
        const b = await readBody(req);
        const view = seg[5] === 'accept'
          ? project.acceptSuggestion(id, seg[4], { author: b.author || 'user' })
          : project.rejectSuggestion(id, seg[4], { author: b.author || 'user' });
        return sendJson(res, 200, { project: view });
      }
      if (seg.length === 4 && seg[3] === 'renders' && method === 'GET') {
        project.get(id);
        const f = project.projectFiles(id);
        fs.mkdirSync(f.renders, { recursive: true });
        const files = [];
        for (const entry of fs.readdirSync(f.renders, { withFileTypes: true })) {
          if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) continue;
          const full = path.join(f.renders, entry.name);
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          const rel = ws.rel(full);
          files.push({
            name: entry.name, file: rel, size: st.size, mtime: st.mtimeMs,
            url: '/api/projects/' + encodeURIComponent(id) + '/renders/' + encodeURIComponent(entry.name),
            download: '/api/download?path=' + encodeURIComponent(rel),
          });
        }
        files.sort((a, b) => b.mtime - a.mtime);
        return sendJson(res, 200, { renders: files });
      }
      if (seg.length === 5 && seg[3] === 'renders' && (method === 'GET' || method === 'HEAD')) {
        const name = String(seg[4] || '');
        if (path.basename(name) !== name || !/\.mp4$/i.test(name)) return sendJson(res, 400, { error: 'invalid render name' });
        project.get(id);
        const full = path.join(project.projectFiles(id).renders, name);
        let st = null;
        try { st = fs.statSync(full); } catch { /* missing */ }
        if (!st || !st.isFile()) return sendJson(res, 404, { error: 'render not found' });
        return serveFile(req, res, full, st, { filename: name, contentType: 'video/mp4', inline: true });
      }
      if (seg.length === 4 && seg[3] === 'render' && method === 'POST') {
        const b = await readBody(req);
        let view;
        try { view = project.openProject(id); } catch (e) {
          if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code });
          throw e;
        }
        if (!view.clips || !view.clips.length) return sendJson(res, 400, { error: 'add at least one clip before rendering' });
        const f = project.projectFiles(id);
        fs.mkdirSync(f.renders, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
        const name = `export-r${view.revision}-${stamp}-${crypto.randomBytes(3).toString('hex')}.mp4`;
        const outAbs = path.join(f.renders, name);
        const resolution = Math.max(144, Math.min(2160, Math.trunc(Number(b.resolution) || Number(view.settings.resolution) || 720)));
        const platform = require('./lib/platform-tools');
        try {
          const started = await platform.workerRequest(cfg.loadConfig(), 'render', '/project/jobs', {
            method: 'POST',
            payload: { project: projectWorkerPayload(view), out: outAbs, resolution },
            timeoutMs: 30000,
          });
          if (!started || !started.jobId) throw new Error('render worker returned no jobId');
          // The server (not the browser tab) owns the end of the job: it waits for the worker with a deadline, cancels a
          // stuck encode, and — once the final MP4 exists — deletes the project's temporary footage folder.
          const tmp = tempwork.findForProject(id);
          renderWatch.watch({
            platform, cfg: cfg.loadConfig(), jobId: started.jobId, out: outAbs, tempId: tmp && tmp.id,
            deadlineMs: Number(cfg.loadConfig().renderDeadlineMs) || undefined,
            onEvent: (ev) => {
              if (ev.state === 'succeeded' && ev.cleaned && ev.cleaned.removed) project.notify(id, { kind: 'temp-cleaned', freedBytes: ev.cleaned.freedBytes, files: ev.cleaned.files, message: `Temporary footage deleted (${(ev.cleaned.freedBytes / 1048576).toFixed(1)} MB freed).` });
              else if (ev.state !== 'succeeded') project.notify(id, { kind: 'render-' + ev.state, message: ev.error || ev.state });
            },
          }).catch((e) => log.warn('server', 'render watcher failed', e));
          return sendJson(res, 202, {
            jobId: started.jobId, file: ws.rel(outAbs), out: outAbs,
            name, resolution, revision: view.revision, status: started.status || 'queued',
            tempCleanup: tmp ? 'after the render succeeds' : null,
          });
        } catch (e) {
          return sendJson(res, 502, { error: `render worker unavailable: ${e.message}` });
        }
      }
      if (seg.length === 5 && seg[3] === 'render' && method === 'GET') {
        const jobId = String(seg[4] || '');
        if (!/^[A-Za-z0-9_-]+$/.test(jobId)) return sendJson(res, 400, { error: 'invalid job id' });
        const platform = require('./lib/platform-tools');
        try {
          const job = await platform.workerJobStatus(cfg.loadConfig(), 'render', jobId);
          let file = null;
          const video = job && job.result && job.result.video;
          if (video) { try { file = ws.rel(video); } catch { /* outside the workspace */ } }
          const name = file ? path.basename(file) : null;
          return sendJson(res, 200, {
            ...job, file, name,
            url: name ? '/api/projects/' + encodeURIComponent(id) + '/renders/' + encodeURIComponent(name) : null,
            download: file ? '/api/download?path=' + encodeURIComponent(file) : null,
          });
        } catch (e) {
          return sendJson(res, 502, { error: `render worker unavailable: ${e.message}` });
        }
      }
      if (seg.length === 6 && seg[3] === 'render' && seg[5] === 'cancel' && method === 'POST') {
        const jobId = String(seg[4] || '');
        if (!/^[A-Za-z0-9_-]+$/.test(jobId)) return sendJson(res, 400, { error: 'invalid job id' });
        const platform = require('./lib/platform-tools');
        try { return sendJson(res, 200, await platform.workerJobCancel(cfg.loadConfig(), 'render', jobId)); }
        catch (e) { return sendJson(res, 502, { error: `render worker unavailable: ${e.message}` }); }
      }
      if (seg.length === 4 && seg[3] === 'history' && method === 'GET') {
        return sendJson(res, 200, { history: project.history(id, { limit: Number(url.searchParams.get('limit')) || 200 }) });
      }
      if (seg.length === 4 && seg[3] === 'assets' && method === 'GET') {
        return sendJson(res, 200, { assets: projectAssets.listAssets({ projectId: id }) });
      }
      if (seg.length === 5 && seg[3] === 'assets' && seg[4] === 'import' && method === 'POST') {
        const b = await readBody(req);
        return sendJson(res, 201, { asset: projectAssets.importAsset({ projectId: id, source: b.source, as: b.as, overwrite: !!b.overwrite }) });
      }
      if (seg.length === 4 && ['proxy', 'thumbs', 'waveform'].includes(seg[3]) && method === 'POST') {
        const b = await readBody(req);
        if (!b.file) return sendJson(res, 400, { error: 'file is required' });
        project.get(id);
        let src;
        try { src = ws.safeResolve(b.file); } catch (e) { return sendJson(res, 400, { error: e.message }); }
        let stat;
        try { stat = fs.statSync(src); } catch { return sendJson(res, 404, { error: `file not found: ${b.file}`, code: 'not_found' }); }
        if (!stat.isFile()) return sendJson(res, 400, { error: 'file must be a regular file' });
        const kind = seg[3];
        const opts = kind === 'proxy'
          ? { shortSide: Math.max(120, Math.min(1080, Math.trunc(Number(b.shortSide) || 360))) }
          : kind === 'thumbs'
            ? { count: Math.max(1, Math.min(60, Math.trunc(Number(b.count) || 10))), width: Math.max(64, Math.min(640, Math.trunc(Number(b.width) || 160))), columns: Math.max(1, Math.min(10, Math.trunc(Number(b.columns) || 5))) }
            : { width: Math.max(64, Math.min(4000, Math.trunc(Number(b.width) || 800))), height: Math.max(32, Math.min(1000, Math.trunc(Number(b.height) || 160))) };
        const suffix = kind === 'proxy' ? '.mp4' : kind === 'thumbs' ? '.jpg' : '.png';
        const hash = crypto.createHash('sha1')
          .update([ws.rel(src), stat.size, stat.mtimeMs, kind, JSON.stringify(opts)].join('|'))
          .digest('hex').slice(0, 20);
        const outAbs = path.join(project.projectFiles(id).proxies, `${kind}-${hash}${suffix}`);
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        const file = ws.rel(outAbs);
        if (fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) return sendJson(res, 200, { file, cached: true, ...opts });
        const platform = require('./lib/platform-tools');
        const payload = { path: src, out: outAbs, ...opts };
        try {
          const result = await platform.workerPost(cfg.loadConfig(), 'render', '/' + kind, payload);
          return sendJson(res, 200, { file, cached: !!result.cached, ...opts, ...result, [kind === 'proxy' ? 'proxy' : kind === 'thumbs' ? 'strip' : 'waveform']: file });
        } catch (e) {
          return sendJson(res, 502, { error: `render worker unavailable: ${e.message}` });
        }
      }
      if (seg.length === 4 && seg[3] === 'ops' && method === 'POST') {
        const b = await readBody(req);
        if (b.baseRevision === undefined || b.baseRevision === null) return sendJson(res, 400, { error: 'baseRevision is required' });
        return sendJson(res, 200, { project: project.apply(id, { baseRevision: b.baseRevision, ops: b.ops, author: b.author }) });
      }
      if (seg.length === 4 && seg[3] === 'undo' && method === 'POST') {
        const b = await readBody(req);
        return sendJson(res, 200, { project: project.undo(id, { author: b.author }) });
      }
      if (seg.length === 4 && seg[3] === 'redo' && method === 'POST') {
        const b = await readBody(req);
        return sendJson(res, 200, { project: project.redo(id, { author: b.author }) });
      }
      if (seg.length === 4 && seg[3] === 'revert' && method === 'POST') {
        const b = await readBody(req);
        return sendJson(res, 200, { project: project.revert(id, { revision: b.revision, author: b.author }) });
      }
    } catch (e) {
      if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code, ...(e.project ? { project: e.project } : {}) });
      if (e instanceof projectAssets.AssetError) return sendJson(res, e.status, { error: e.message, code: e.code });
      throw e;
    }
  }
  /* --- Auto-Forge timeline review: the person and the chat agent edit the same cut list --- */
  if (pathname === '/api/autoforge/timeline' && method === 'GET') return sendJson(res, 200, { timeline: timeline.get() });
  if (pathname === '/api/autoforge/frame' && method === 'GET') {
    const file = url.searchParams.get('file');
    if (!file) return sendJson(res, 400, { error: 'file is required' });
    let abs;
    try { abs = ws.safeResolve(file); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    const platform = require('./lib/platform-tools');
    const target = new URL('/frame', platform.workerUrl(cfg.loadConfig(), 'render'));
    target.searchParams.set('path', abs);
    target.searchParams.set('at', String(Math.max(0, Number(url.searchParams.get('at')) || 0)));
    target.searchParams.set('w', String(Math.max(80, Math.min(640, Math.trunc(Number(url.searchParams.get('w')) || 320)))));
    try {
      const r = await fetch(target, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) {
        const detail = await r.text().catch(() => '');
        return sendJson(res, r.status >= 400 && r.status < 500 ? r.status : 502, { error: detail || 'thumbnail worker failed' });
      }
      const body = Buffer.from(await r.arrayBuffer());
      res.writeHead(200, { 'content-type': r.headers.get('content-type') || 'image/jpeg', 'content-length': body.length, 'cache-control': 'private, max-age=3600' });
      return res.end(body);
    } catch (e) {
      return sendJson(res, 502, { error: `render worker unavailable: ${e.message}` });
    }
  }
  if ((pathname === '/api/autoforge/timeline' || pathname === '/api/autoforge/timeline/decide') && method === 'POST') {
    const b = await readBody(req);
    try {
      if (pathname.endsWith('/decide')) return sendJson(res, 200, timeline.decide({ action: b.action, baseRevision: b.baseRevision }));
      if (b.baseRevision === undefined || b.baseRevision === null) return sendJson(res, 400, { error: 'baseRevision is required' });
      return sendJson(res, 200, { timeline: timeline.apply({ baseRevision: b.baseRevision, ops: b.ops }) });
    } catch (e) {
      if (e instanceof timeline.TimelineError) return sendJson(res, e.status, { error: e.message, code: e.code, timeline: e.timeline || timeline.get() });
      throw e;
    }
  }
  if (pathname === '/api/workflow/autoforge' && method === 'POST') {
    const b = await readBody(req);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const emit = (event, data) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ } };
    res.write(':ok\n\n');
    const idea = String(b.idea || '').trim();
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    try {
      if (!idea) { emit('error', { message: 'an idea is required to start Auto-Forge' }); emit('done', { text: '' }); return res.end(); }
      const autoforge = require('./lib/autoforge');
      const c = { ...cfg.loadConfig(), signal: controller.signal };
      if (b.model) c.model = String(b.model);
      const onQuestion = async (question, options) => new Promise((resolve) => {
        const id = 'q_' + crypto.randomUUID().slice(0, 8);
        pendingQuestions.set(id, { resolve, sessionId: 'autoforge' });
        emit('question', { id, question, options });
        setTimeout(() => { if (pendingQuestions.has(id)) { pendingQuestions.delete(id); resolve(''); } }, 600000);
      });
      const result = await autoforge.runAutoForge({ idea, cfg: c, emit, signal: controller.signal, onQuestion, review: b.review === true, toEditor: b.toEditor === true });
      if (!result.ok) emit('error', { message: `Error in Auto-Forge step "${result.failedStep}"`, failedStep: result.failedStep });
    } catch (e) {
      log.error('server', 'autoforge failed', e);
      emit('error', { message: explain(e) });
    }
    emit('done', { text: '' });
    return res.end();
  }
  if (pathname === '/api/storyboard/list' && method === 'GET') {
    const sb = require('./lib/storyboard');
    sb.loadAll(cfg.getWorkDir());
    return sendJson(res, 200, { boards: sb.list() });
  }
  if (pathname === '/api/storyboard' && method === 'GET') {
    const sb = require('./lib/storyboard');
    const slug = String(new URL(req.url, 'http://x').searchParams.get('slug') || '');
    if (slug && !sb.get(slug)) sb.load(slug, path.join(cfg.getWorkDir(), 'autoforge', slug));
    return sendJson(res, 200, { board: slug ? sb.view(slug) : null });
  }
  if (pathname === '/api/workflow/studio' && method === 'POST') {
    const b = await readBody(req);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const emit = (event, data) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ } };
    res.write(':ok\n\n');
    const idea = String(b.idea || '').trim();
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    try {
      if (!idea) { emit('error', { message: 'an idea is required to start the studio flow' }); emit('done', { text: '' }); return res.end(); }
      const studio = require('./lib/studio-flow');
      const c = { ...cfg.loadConfig(), signal: controller.signal };
      if (b.model) c.model = String(b.model);
      const onQuestion = async (question, options) => new Promise((resolve) => {
        const id = 'q_' + crypto.randomUUID().slice(0, 8);
        pendingQuestions.set(id, { resolve, sessionId: 'autoforge' });
        emit('question', { id, question, options });
        setTimeout(() => { if (pendingQuestions.has(id)) { pendingQuestions.delete(id); resolve(''); } }, 600000);
      });
      const result = await studio.runStudioFlow({ idea, cfg: c, emit, signal: controller.signal, onQuestion, videoType: b.videoType ? String(b.videoType) : undefined, backend: b.backend ? String(b.backend) : undefined });
      if (!result.ok) emit('error', { message: `Error in studio step "${result.failedStep}"`, failedStep: result.failedStep });
    } catch (e) {
      log.error('server', 'studio flow failed', e);
      emit('error', { message: explain(e) });
    }
    emit('done', { text: '' });
    return res.end();
  }
  if (pathname === '/api/browser/open' && method === 'POST') {
    const browser = require('./lib/browser');
    if (typeof browser.haveBrowser === 'function' && !browser.haveBrowser()) {
      return sendJson(res, 200, { ok: false, error: (browser.browserInfo().error || 'no supported browser found') });
    }
    try {
      const { page } = await browser.ensureBrowser({ headless: false });
      if (!/studio\.youtube\.com/.test(page.url())) await page.goto('https://studio.youtube.com', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      return sendJson(res, 200, { ok: true, url: page.url(), browser: (browser.lastBrowserInfo() || {}).label, auth: typeof browser.authInfo === 'function' ? browser.authInfo() : {} });
    } catch (e) { log.warn('browser', 'open failed', e); return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/browser/close' && method === 'POST') {
    const browser = require('./lib/browser');
    const r = typeof browser.closeBrowser === 'function' ? await browser.closeBrowser() : {};
    return sendJson(res, 200, { ok: true, ...r });
  }

  return sendJson(res, 404, { error: 'not found' });
}

/* ---------- chat runs (SSE) ----------
   A run lives on the server, independent of the browser connection: if the tab is closed or the phone suspends the
   browser, the agent keeps working. Clients (re)attach with GET /api/sessions/:id/attach and get the whole run replayed. */

const sse = (res, ev) => {
  try { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch (e) { log.debug('server', 'client stream write failed', e); }
};

function publish(run, ev) {
  const last = run.events[run.events.length - 1];
  if (last && (ev.type === 'token' || ev.type === 'thinking') && last.type === ev.type) last.text += ev.text; // coalesce for replay
  else run.events.push({ ...ev });
  if (run.events.length > 30000) run.events.splice(0, 5000);
  for (const r of run.subs) sse(r, ev);
}

function subscribe(run, res, { attach }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (attach) {
    sse(res, { type: 'attach', sessionId: run.id, messages: run.base || [] });
    for (const ev of run.events) sse(res, ev);
  }
  run.subs.add(res);
  res.on('close', () => run.subs.delete(res));
}

async function handleAttach(res, id) {
  const run = running.get(id);
  if (!run) return sendJson(res, 404, { error: 'not running' });
  subscribe(run, res, { attach: true });
}

async function handleChat(req, res) {
  const body = await readBody(req, 32 * 1024 * 1024);
  const config = cfg.loadConfig();
  const text = String(body.text || '').trim();
  const att = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 12).map((a) => ({ id: String(a.id || ''), name: String(a.name || a.id || '') }));
  for (const a of att) { try { if (!fs.existsSync(attach.fileOf(a.id))) throw new Error('missing'); } catch { return sendJson(res, 400, { error: `attachment not found: ${a.name || a.id}` }); } }
  if (!text && !att.length) return sendJson(res, 400, { error: 'empty message' });

  if (body.sessionId && running.has(body.sessionId)) {
    if (!body.interrupt) return sendJson(res, 409, { error: 'this session is still running — press Stop first (or it will be attached automatically)', running: true });
    running.get(body.sessionId).ac.abort();
    for (let i = 0; i < 60 && running.has(body.sessionId); i++) await new Promise((r) => setTimeout(r, 100));
    if (running.has(body.sessionId)) return sendJson(res, 409, { error: 'could not stop the running session', running: true });
  }

  const requestedProject = body.projectId ? String(body.projectId) : null;
  if (requestedProject) {
    try { project.get(requestedProject); } catch (e) {
      if (e instanceof project.ProjectError) return sendJson(res, e.status, { error: e.message, code: e.code });
      throw e;
    }
  }
  const session = body.sessionId
    ? await sessions.get(body.sessionId)
    : await sessions.create({ agent: body.agent || config.agent, model: body.model || config.model, projectId: requestedProject });
  if (requestedProject) {
    if (session.projectId && session.projectId !== requestedProject) return sendJson(res, 409, { error: 'this chat belongs to a different editor project' });
    if (!session.projectId) session.projectId = requestedProject;
    await sessions.save(session);
  }
  if (body.agent && agents.getAgent(body.agent)) session.agent = body.agent;
  if (body.model) session.model = body.model;
  const model = session.model || config.model;
  if (!model) return sendJson(res, 400, { error: 'no model selected' });
  let agent = agents.getAgent(session.agent) || agents.getAgent('build');
  if (agent.mode === 'subagent') return sendJson(res, 400, { error: `"${agent.name}" is a subagent; pick a primary agent` });

  waker.onUserMessage(session.id);
  launchRun({ session, config, agent, model, text, att, res });
}

/**
 * Start an agent run on a session. `res` = the SSE response of the browser that sent the message (null for a
 * wake-up turn started by the studio itself: the browser then attaches via /api/sessions/:id/attach).
 */
function launchRun({ session, config, agent, model, text, att, res, wake = false, wakeDisplay }) {
  const run = { id: session.id, ac: new AbortController(), events: [], subs: new Set(), base: null, lastEvent: Date.now() };
  running.set(session.id, run);
  if (res) subscribe(run, res, { attach: false });
  const emit = (ev) => { run.lastEvent = Date.now(); publish(run, ev); };
  const myPermissions = new Set();
  const myQuestions = new Set();
  const askPermission = ({ tool, category, summary }) => new Promise((resolve, reject) => {
    const id = 'perm_' + crypto.randomBytes(4).toString('hex');
    myPermissions.add(id);
    pendingPermissions.set(id, { resolve, reject, sessionId: session.id });
    run.ac.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    emit({ type: 'permission_request', id, tool, category, summary });
  });
  const askUser = ({ question, options }) => new Promise((resolve, reject) => {
    const id = 'q_' + crypto.randomBytes(4).toString('hex');
    myQuestions.add(id);
    pendingQuestions.set(id, { resolve, sessionId: session.id });
    run.ac.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    emit({ type: 'question', id, question, options });
  });
  // Safety net: a run that produces no event at all for a long time (a tool ignoring its deadline, a dead model
  // connection) is aborted so it can never stay "running" forever. Waiting for the person's answer does not count.
  const idleMs = Math.max(5 * 60000, Number(config.agentIdleTimeoutMs) || 45 * 60000);
  const stallWatch = setInterval(() => {
    if (run.ac.signal.aborted) return;
    const waitingOnPerson = [...pendingPermissions.values(), ...pendingQuestions.values()].some((p) => p.sessionId === session.id);
    if (waitingOnPerson) { run.lastEvent = Date.now(); return; }
    if (Date.now() - run.lastEvent > idleMs) {
      log.warn('server', `session ${session.id} had no activity for ${Math.round(idleMs / 60000)} min — aborting it`);
      emit({ type: 'warning', message: `⏱ No activity for ${Math.round(idleMs / 60000)} minutes — the run was stopped so nothing stays hanging. Completed work is saved; send a message to continue.` });
      run.ac.abort();
    }
  }, 30000);
  if (stallWatch.unref) stallWatch.unref();
  const heartbeat = setInterval(() => { for (const r of run.subs) { try { if (!r.writableEnded) r.write(': keepalive\n\n'); } catch (e) { log.debug('server', 'keepalive failed', e); } } }, 15000);

  // The run continues even if every client disconnects.
  (async () => {
    try {
      if (!session.title) { session.title = (text || (att[0] && att[0].name) || 'attachment').replace(/\s+/g, ' ').slice(0, 60); session.autoTitle = !!text; }
      let content = text;
      let display = wake ? wakeDisplay : undefined;
      let attachments;
      const exp = text && !wake ? await commands.expand(text) : null;
      if (exp) {
        content = exp.text; display = text;
        if (exp.command.agent) { const ag = agents.getAgent(exp.command.agent); if (ag && ag.mode !== 'subagent') { session.agent = ag.name; agent = ag; } }
      }
      if (att.length) {
        emit({ type: 'info', text: `📎 reading ${att.length} attachment${att.length > 1 ? 's' : ''}…` });
        const prep = await attach.prepare({ items: att, config, model, signal: run.ac.signal, emit });
        content = (content ? content + '\n\n' : '') + prep.blocks;
        attachments = prep.attachments;
        if (display === undefined) display = text;     // the chat shows what was typed + chips, not the extracted file text
      }
      session.turn = (session.turn || 0) + 1;
      session.revert = null; // a new message discards any pending redo
      session.messages.push({ role: 'user', content, turn: session.turn, ...(wake ? { notice: true } : {}), ...(display !== undefined ? { display } : {}), ...(attachments ? { attachments } : {}) });
      await sessions.save(session);
      run.base = session.messages.slice();     // shallow copy is enough (and instant): messages are replaced, not mutated, for the replay
      emit({ type: 'start', sessionId: session.id, title: session.title, agent: agent.name, model, workDir: cfg.getWorkDir() });
      session.snaps = session.snaps || {};
      const snapOn = config.snapshots !== false;
      const snapOpts = { timeoutSec: Number(config.snapshotTimeoutSec) || 25 };
      const startSnap = snapOn ? await snapshot.track(snapOpts) : null;
      if (startSnap) session.snaps[session.turn] = startSnap;
      else if (snapOn && snapshot.status() && !session.snapNoteShown) { session.snapNoteShown = true; emit({ type: 'info', text: `ℹ ${snapshot.status()}` }); }
      const result = await runAgent({ session, root: session, agent, model, config, emit, signal: run.ac.signal, askPermission, askUser, canPrompt: () => run.subs.size > 0 });
      if (startSnap) {
        const files = await snapshot.diff(startSnap, await snapshot.track(snapOpts));
        if (files.length) emit({ type: 'changes', files });
      }
      if (session.autoTitle) {
        const t = await generateTitle({ session, model, config, signal: run.ac.signal });
        if (t) { session.title = t; emit({ type: 'title', title: t }); }
        session.autoTitle = false;
      }
      emit({ type: 'done', iterations: result.iterations, truncated: !!result.truncated, usage: session.usage || null });
    } catch (err) {
      if (run.ac.signal.aborted) { session.interrupted = true; emit({ type: 'aborted' }); }
      else emit({ type: 'error', message: String(err && err.message ? err.message : err) });
    } finally {
      clearInterval(heartbeat);
      clearInterval(stallWatch);
      for (const id of myPermissions) pendingPermissions.delete(id);
      for (const id of myQuestions) pendingQuestions.delete(id);
      try { await sessions.save(session); } catch (e) { log.error('server', `could not save session ${session.id} at the end of the run`, e); emit({ type: 'warning', message: `Could not save the session: ${e.message}` }); }
      running.delete(session.id);
      try { require('./lib/locks').releaseAll(session.id); } catch (e) { log.debug('server', 'could not release edit claims', e); }
      for (const r of run.subs) if (!r.writableEnded) r.end();
      waker.onRunEnd(session.id);   // a background process may have finished while this run was busy
    }
  })();
}

/* ---------- wake-up when a background process finishes ---------- */

/** Start a turn on `sessionId` whose first message is the studio's notification (see lib/wake.js). false = busy, try later. */
async function startWakeRun(sessionId, notice) {
  if (running.has(sessionId)) return false;
  const config = cfg.loadConfig();
  const session = await sessions.get(sessionId);
  if (running.has(sessionId)) return false;           // a user message won the race while the session was loading
  const model = session.model || config.model;
  if (!model) throw new Error('no model selected');
  const agent = agents.getAgent(session.agent) || agents.getAgent('build');
  if (!agent || agent.mode === 'subagent') throw new Error('no primary agent for this session');
  launchRun({ session, config, agent, model, text: notice.text, att: [], res: null, wake: true, wakeDisplay: notice.display });
  return true;
}

const waker = createWaker({
  events: procs.events,
  isRunning: (id) => running.has(id),
  isSeen: (id) => procs.isSeen(id),
  enabled: () => cfg.loadConfig().wakeOnProcessExit !== false,
  start: startWakeRun,
});

function authPort() {
  try { const a = server.address(); if (a && a.port) return a.port; } catch { /* not listening */ }
  return args.port || Number(process.env.PORT) || 4312;
}

async function handleAuth(req, res, url) {
  const auth = require('./lib/auth-routes');
  return auth.handle(req, res, url, { port: authPort(), sendJson, readBody, log, parseCookies });
}

async function handleAuthApi(req, res, url) {
  const auth = require('./lib/auth-routes');
  return auth.handleApi(req, res, url, { port: authPort(), sendJson, readBody, log });
}

const server = http.createServer(async (req, res) => {
  let url;
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try { url = new URL(req.url, 'http://localhost'); }
  catch { return sendJson(res, 400, { error: 'bad request' }); }
  let verdict;
  try { verdict = guard.check(req, url); } catch (e) { log.warn('guard', `${req.method} ${url.pathname}: request guard failed`, e); return sendJson(res, 400, { error: 'bad request' }); }
  if (!verdict.ok) {
    log.warn('guard', `${req.method} ${url.pathname} refused: ${verdict.error}`);
    return sendJson(res, verdict.status, { error: verdict.error });
  }
  if (verdict.setCookie) res.setHeader('Set-Cookie', verdict.setCookie);
  if (verdict.redirect) { res.writeHead(302, { Location: verdict.redirect, 'Cache-Control': 'no-store' }); return res.end(); }   // first visit with ?token=: cookie set, token removed from the URL
  try {
    if (url.pathname.startsWith('/auth/')) return await handleAuth(req, res, url);
    if (url.pathname === '/api/chat' && req.method === 'POST') return await handleChat(req, res);
    const att = url.pathname.match(/^\/api\/sessions\/(ses_[a-z0-9]+)\/attach$/);
    if (att && req.method === 'GET') return await handleAttach(res, att[1]);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    const status = statusFor(err);
    if (status >= 500) log.error('http', `${req.method} ${url.pathname} failed`, err); else log.debug('http', `${req.method} ${url.pathname} -> ${status}`, err);
    try {
      if (!res.headersSent) sendJson(res, status, { error: explain(err) });
      else if (!res.writableEnded) res.end();
    } catch (e) { log.debug('http', 'could not send the error response', e); }
  }
});
server.on('clientError', (err, socket) => { try { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); else socket.destroy(); } catch { /* socket already gone */ } });

/* ---------- boot: pick directory, resolve session to resume, listen (auto-bump port) ---------- */

const startup = { sessionId: null, agent: args.agent || null };

if (require.main === module) (async () => {
  let workDir;
  try { workDir = cfg.setWorkDir(args.dir || process.cwd()); } catch (e) { console.error(`cannot open the directory: ${e.message}`); log.error('boot', 'setWorkDir failed', e); process.exit(1); }
  pruneToolOutput();
  procGuard.installExitHooks();
  try {   // abandoned temporary footage (crashed run, closed tab) is removed on start and then hourly
    const swept = tempwork.sweepStale({ maxAgeMs: (Number(cfg.loadConfig().tempMaxAgeHours) || 24) * 3600 * 1000 });
    if (swept.length) log.info('boot', `removed ${swept.length} stale temporary footage folder(s)`);
    const timer = setInterval(() => { try { tempwork.sweepStale({ maxAgeMs: (Number(cfg.loadConfig().tempMaxAgeHours) || 24) * 3600 * 1000 }); } catch (e) { log.debug('boot', 'temp sweep failed', e); } }, 3600 * 1000);
    if (timer.unref) timer.unref();
  } catch (e) { log.warn('boot', 'temporary-folder sweep failed', e); }
  if (args.session) startup.sessionId = args.session;
  else if (args.cont) { try { startup.sessionId = (await sessions.latest())?.id || null; } catch (e) { log.warn('boot', 'could not find the latest session to continue', e); } }

  let port = args.port;
  const tryListen = (attempt) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && attempt < 20) { port++; tryListen(attempt + 1); }
      else { console.error(`cannot start the server on ${args.host}:${port}: ${e.code === 'EADDRINUSE' ? 'no free port found' : e.message}`); log.error('server', 'listen failed', e); process.exit(1); }
    });
    server.listen(port, args.host, () => {
      if (cfg.loadConfig().snapshots !== false) snapshot.warmUp().catch(log.swallow('boot', 'snapshot warm-up failed'));   // background: never delays a message
      workers.autostart();   // workers flagged "always on" in the Workers tab
      try {   // leftovers of crashed / killed renders in the temp folder (own folders only, older than tmpMaxAgeMinutes)
        const cl = cfg.loadConfig().cleanup || {};
        if (cl.sweepOnStart !== false && require('./lib/cleanup').normalizeMode(cl.mode) !== 'keep') {
          setTimeout(() => { try { const r = require('./lib/cleanup').sweepTmp({ olderThanMinutes: Number(cl.tmpMaxAgeMinutes) || 120 }); if (r.removed.length) log.info('cleanup', `removed ${r.removed.length} stale temp item(s), ${(r.bytes / 1048576).toFixed(1)} MB`); } catch (e) { log.warn('cleanup', 'temp sweep failed', e); } }, 3000).unref();
        }
      } catch (e) { log.warn('cleanup', 'could not schedule the temp sweep', e); }
            console.log(`agent-forge-studio  dir: ${workDir}`);
      const shownHost = /^(0\.0\.0\.0|::|::0)$/.test(args.host) ? 'localhost' : args.host;
      const tokenPart = guard.tokenRequired ? `/?token=${guard.token}` : '';
      console.log(`               url: http://${shownHost}:${server.address().port}${tokenPart}${startup.sessionId ? `   (resuming ${startup.sessionId})` : ''}`);
      if (guard.tokenRequired) console.log(`        access: a token is required${guard.loopback ? ' (--require-token)' : ' because the server is reachable from other machines'}; open the URL above once, the token is then kept in a cookie and removed from the address bar (keep that URL private)`);
      else if (!process.env.AGENT_STUDIO_ALLOWED_HOSTS && !process.env.YOUTUBE_STUDIO_ALLOWED_HOSTS && !process.env.OLLAMA_STUDIO_ALLOWED_HOSTS && !args.allowHosts.length) console.log('        access: loopback only (Host/Origin checked); use --host 0.0.0.0 for LAN access (then a token is required)');

    });
  };
  tryListen(0);
})();

module.exports = { server, handleApi, handleAuth, requestAllowed, parseCookies, hostAllowed, originAllowed, guard };
