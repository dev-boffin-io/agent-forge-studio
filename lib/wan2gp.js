'use strict';

// Wan2GP (WanGP) MCP client — image, video and audio generation on a LOCAL or REMOTE Wan2GP server.
//
// Wan2GP ships its own MCP server (`python wgp.py --mcp-webui` or `python wgp.py --mcp --mcp-transport
// streamable-http --mcp-host H --mcp-port P`), reachable at http://<host>:<port>/mcp. The models run in
// Wan2GP's own process and GPU; this module only talks to it:
//   1. connect (initialize + tools/list) and detect the tool API (v2.1 / v2 / v1)
//   2. wangp_generate (async + long-poll when the server allows it, blocking otherwise)
//   3. download the finished media into the workspace (generated/<kind>/...)
//
// Config (config.wan2gp):  { enabled, url, token, headers, timeoutMs, pollSeconds, maxDownloadMB,
//                            defaults: { image: {…settings}, video: {…}, audio: {…} } }
// Env overrides: WAN2GP_MCP_URL, WAN2GP_MCP_TOKEN.  (Wan2GP's own OAuth mode is not supported; use a
// trusted network / VPN, or a reverse proxy that accepts a static Bearer token.)

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const log = require('./log');
const ws = require('./workspace');
const { HttpTransport, withTimeout } = require('./mcp');

const PROTOCOL = '2025-03-26';
const KINDS = ['image', 'video', 'audio'];
const DEFAULTS = {
  enabled: false,
  url: 'http://127.0.0.1:8000/mcp', // Wan2GP's web-UI MCP default port; the headless examples use 7866
  token: '',
  headers: {},
  timeoutMs: 1800000, // a whole generation, 30 min
  pollSeconds: 20,
  pollIntervalMs: 3000, // v1 servers have no long-poll: delay between get_job calls
  maxDownloadMB: 2048,
  defaults: {},
};
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

const NOT_ENABLED = 'Wan2GP is not enabled. Open Settings → "Image / video / audio generation (Wan2GP MCP)", enter the server URL '
  + '(e.g. http://127.0.0.1:8000/mcp) and tick Enabled — or set WAN2GP_MCP_URL.';

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')); }, { once: true });
});

/* ---------- config ---------- */

function isLoopback(url) {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '::1' || /^127\./.test(h);
  } catch { return false; }
}

/** config.wan2gp + env -> the effective connection settings. */
function resolveConfig(cfg) {
  const raw = (cfg && cfg.wan2gp) || {};
  const envUrl = String(process.env.WAN2GP_MCP_URL || '').trim();
  const envToken = String(process.env.WAN2GP_MCP_TOKEN || '').trim();
  const w = { ...DEFAULTS, ...raw };
  const url = String(envUrl || w.url || '').trim();
  const token = String(envToken || w.token || '').trim();
  const headers = { ...(w.headers && typeof w.headers === 'object' ? w.headers : {}) };
  if (token && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) headers.Authorization = `Bearer ${token}`;
  return {
    enabled: raw.enabled != null ? raw.enabled === true : !!envUrl,
    url,
    headers,
    timeoutMs: num(w.timeoutMs, DEFAULTS.timeoutMs),
    pollSeconds: Math.min(300, Math.max(5, num(w.pollSeconds, DEFAULTS.pollSeconds))),
    pollIntervalMs: Math.min(30000, Math.max(50, num(w.pollIntervalMs, DEFAULTS.pollIntervalMs))),
    maxDownloadMB: num(w.maxDownloadMB, DEFAULTS.maxDownloadMB),
    defaults: w.defaults && typeof w.defaults === 'object' ? w.defaults : {},
    local: isLoopback(url),
  };
}

/* ---------- result parsing (tolerant: the tool contract grows between Wan2GP releases) ---------- */

function parseResult(res) {
  if (!res) return {};
  if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
  const text = (res.content || []).filter((c) => c && c.type === 'text').map((c) => c.text).join('\n').trim();
  if (!text) return {};
  try {
    const j = JSON.parse(text);
    return j && typeof j === 'object' ? j : { value: j };
  } catch { return { text }; }
}

/** Shallowest value stored under any of `keys` (checked in order at each depth). */
function findDeep(root, keys, maxDepth = 5) {
  const queue = [[root, 0]];
  while (queue.length) {
    const [node, d] = queue.shift();
    if (!node || typeof node !== 'object' || d > maxDepth) continue;
    if (!Array.isArray(node)) for (const k of keys) if (node[k] != null && node[k] !== '') return node[k];
    for (const v of Object.values(node)) if (v && typeof v === 'object') queue.push([v, d + 1]);
  }
  return undefined;
}

const brief = (data, n = 400) => {
  let t;
  try { t = typeof data === 'string' ? data : JSON.stringify(data); } catch { t = String(data); }
  return t.length > n ? t.slice(0, n) + '…' : t;
};

function errorText(data) {
  if (!data) return 'unknown error';
  if (typeof data === 'string') return data;
  const e = data.error != null ? data.error : data;
  if (typeof e === 'string') return e.slice(0, 600);
  return String(e.message || data.message || data.text || brief(data, 600));
}

function friendly(e, url) {
  const msg = String((e && e.message) || e);
  const code = e && e.cause && e.cause.code;
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/i.test(msg + ' ' + (code || ''))) {
    return new Error(`cannot reach the Wan2GP MCP server at ${url}${code ? ` (${code})` : ''}. Is Wan2GP running with --mcp-webui (or --mcp --mcp-transport streamable-http), and is the host/port reachable from here?`);
  }
  if (/\b401\b|unauthori[sz]ed/i.test(msg)) {
    return new Error('Wan2GP answered 401 Unauthorized. This client cannot do Wan2GP\'s OAuth (--mcp-auth). Run it without --mcp-auth on a trusted network/VPN, or put a reverse proxy in front that accepts a static "Authorization: Bearer <token>" and enter that token in Settings.');
  }
  return e instanceof Error ? e : new Error(msg);
}

/* ---------- connection ---------- */

class Client {
  constructor(w) { this.w = w; this.transport = null; this.tools = new Map(); this.instructions = ''; }

  async connect() {
    const t = new HttpTransport({ url: this.w.url, headers: this.w.headers, timeout: this.w.timeoutMs });
    t.start();
    try {
      const init = await withTimeout(t.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'agent-forge-studio', version: '1.0.0' } }), 30000, 'initialize');
      await t.notify('notifications/initialized');
      this.instructions = (init && init.instructions) || '';
      let cursor;
      do {
        const r = await withTimeout(t.request('tools/list', cursor ? { cursor } : {}), 30000, 'tools/list');
        for (const tool of r.tools || []) this.tools.set(tool.name, tool);
        cursor = r.nextCursor;
      } while (cursor);
    } catch (e) { t.close(); throw friendly(e, this.w.url); }
    if (!this.tools.has('wangp_generate')) {
      t.close();
      throw new Error(`${this.w.url} is an MCP server but has no "wangp_generate" tool — is this really Wan2GP's MCP endpoint (…/mcp)?`);
    }
    this.transport = t;
  }

  get v2() { return this.tools.has('wangp_session'); }
  get hasTemplates() { return this.tools.has('wangp_templates'); }
  get apiVersion() { return this.hasTemplates ? '2.1' : this.v2 ? '2' : '1'; }
  props(name) { const t = this.tools.get(name); return (t && t.inputSchema && t.inputSchema.properties) || {}; }

  async call(name, args, { timeoutMs } = {}) {
    if (!this.tools.has(name)) throw new Error(`the Wan2GP server has no "${name}" tool (API v${this.apiVersion})`);
    let res;
    try {
      res = await withTimeout(this.transport.request('tools/call', { name, arguments: args || {} }), timeoutMs || this.w.timeoutMs, `Wan2GP ${name}`);
    } catch (e) {
      if (/fetch failed|\b404\b|session/i.test(String(e.message))) invalidate(this); // restarted server / lost session: reconnect next time
      throw friendly(e, this.w.url);
    }
    const data = parseResult(res);
    if (res && res.isError) throw new Error(errorText(data));
    return data;
  }

  close() { try { this.transport && this.transport.close(); } catch (e) { log.debug('wan2gp', 'close failed', e); } }
}

let current = null; // { key, client, ready }

function invalidate(client) {
  if (current && current.client === client) { client.close(); current = null; }
}

async function getClient(cfg) {
  const w = resolveConfig(cfg);
  if (!w.enabled) throw new Error(NOT_ENABLED);
  if (!/^https?:\/\//i.test(w.url)) throw new Error(`Wan2GP URL must start with http:// or https:// (got "${w.url}")`);
  const key = JSON.stringify([w.url, w.headers]);
  if (!current || current.key !== key) {
    if (current) current.client.close();
    const client = new Client(w);
    const entry = { key, client, ready: client.connect() };
    entry.ready.catch(() => { if (current === entry) current = null; });
    current = entry;
  }
  const entry = current;
  await entry.ready;
  entry.client.w = w; // timeouts/defaults may change without a reconnect
  return entry.client;
}

/** Settings "Test" button: connect and report what the server offers. */
async function status(cfg) {
  const w = resolveConfig(cfg);
  if (!w.enabled) return { ok: false, enabled: false, error: NOT_ENABLED };
  try {
    const client = await getClient(cfg);
    const out = { ok: true, enabled: true, url: w.url, local: w.local, apiVersion: client.apiVersion, tools: [...client.tools.keys()] };
    try {
      const m = await client.call('wangp_models', client.v2 ? {} : { limit: 1 }, { timeoutMs: 20000 });
      out.modelsReachable = true;
      out.sample = brief(m, 200);
    } catch (e) { out.modelsReachable = false; out.modelsError = e.message; }
    return out;
  } catch (e) { return { ok: false, enabled: true, url: w.url, error: e.message }; }
}

/* ---------- model discovery ---------- */

async function listModels(cfg, { query, kind, limit } = {}) {
  const client = await getClient(cfg);
  const n = Math.min(50, Math.max(1, Number(limit) || 15));
  if (kind && !KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
  let args;
  if (client.v2) {
    if (kind) args = { action: 'search', arguments: { query: query || '', filters: { main_output: kind }, limit: n } };
    else args = query ? { query: String(query) } : {};
  } else {
    args = { query: query || '', limit: n };
    if (kind) args.filters = { main_output: kind };
  }
  const data = await client.call('wangp_models', args, { timeoutMs: 60000 });
  return { ok: true, apiVersion: client.apiVersion, kind: kind || 'any', models: data };
}

/* ---------- generation ---------- */

const DONE = /^(done|completed?|succeeded|success|finished)$/i;
const FAIL = /^(error|failed|failure|interrupted|cancel+ed|aborted)$/i;

function collectErrors(data) {
  const out = [];
  const errs = findDeep(data, ['errors']);
  if (Array.isArray(errs)) for (const e of errs) out.push(typeof e === 'string' ? e : String((e && e.message) || brief(e, 200)));
  const single = data && data.error;
  if (single) out.push(typeof single === 'string' ? single : String(single.message || brief(single, 200)));
  return out.slice(0, 5);
}

function jobState(data) {
  const top = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  const status = String(top.status || top.state || '').trim();
  const result = top.result && typeof top.result === 'object' ? top.result : null;
  const errors = collectErrors(top);
  if (FAIL.test(status)) return { done: true, ok: false, errors, status };
  if (DONE.test(status) || top.done === true || top.finished === true || top.completed === true) {
    return { done: true, ok: !(result && result.success === false) && top.success !== false && !errors.length, errors, status };
  }
  if (result && typeof result.success === 'boolean') return { done: true, ok: result.success, errors: collectErrors(result).concat(errors), status };
  if (typeof top.success === 'boolean' && (top.gallery_items || top.generated_files)) return { done: true, ok: top.success, errors, status };
  return { done: false, status, errors };
}

function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return undefined;
  return list.length > 1 && typeof AbortSignal.any === 'function' ? AbortSignal.any(list) : list[0];
}

async function cancelJob(client, jobId) {
  if (!jobId) return false;
  try {
    if (client.v2) await client.call('wangp_session', { action: 'cancel_job', arguments: { job_id: jobId } }, { timeoutMs: 20000 });
    else await client.call('wangp_cancel_job', { job_id: jobId }, { timeoutMs: 20000 });
    return true;
  } catch (e) { log.debug('wan2gp', 'cancel failed', e); return false; }
}

async function getJobSnapshot(client, jobId, waitS = 0) {
  if (client.v2) return client.call('wangp_session', { action: 'get_job', arguments: { job_id: jobId, wait_s: waitS } }, { timeoutMs: (waitS + 60) * 1000 });
  return client.call('wangp_get_job', { job_id: jobId }, { timeoutMs: 60000 });
}

/** Submit one generation and wait for it. Returns the final job snapshot. */
async function runJob(client, settings, { signal } = {}) {
  const w = client.w;
  const deadline = Date.now() + w.timeoutMs;
  let data;
  if (client.v2) {
    const props = client.props('wangp_generate');
    const base = { settings };
    // request_id makes a retry after a lost response return the original job instead of a second one
    if (props.request_id) base.request_id = crypto.randomUUID();
    let submitted = null;
    if (props.wait) {
      try { submitted = await client.call('wangp_generate', { ...base, wait: false }, { timeoutMs: 60000 }); } catch (e) {
        // servers started without --mcp-async refuse wait=false before queuing anything: fall back to a blocking call
        if (!/async|wait\s*=?\s*false|mcp-async/i.test(String(e.message))) throw e;
      }
    }
    if (!submitted) {
      const blocking = { ...base };
      if (props.wait) blocking.wait = true;
      if (props.timeout_s) blocking.timeout_s = Math.max(30, Math.floor(w.timeoutMs / 1000));
      submitted = await client.call('wangp_generate', blocking);
    }
    data = submitted;
  } else {
    data = await client.call('wangp_generate', { source: settings, wait: false }, { timeoutMs: 60000 });
  }
  const jobId = findDeep(data, ['job_id', 'jobId']);
  let state = jobState(data);
  // an abort must interrupt a running long-poll / sleep at once and cancel the job on the server
  const aborted = signal ? new Promise((_, reject) => {
    if (signal.aborted) reject(new Error('cancelled'));
    else signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
  }) : null;
  if (aborted) aborted.catch(() => {});
  const guard = (p) => { if (!aborted) return p; p.catch(() => {}); return Promise.race([p, aborted]); };
  while (!state.done) {
    if (!jobId) throw new Error(`Wan2GP did not return a job id: ${brief(data)}`);
    if (Date.now() > deadline) {
      let last = null;
      try { last = await getJobSnapshot(client, jobId, 0); } catch (e) { log.debug('wan2gp', 'final job check failed', e); }
      if (last) {
        const lastState = jobState(last);
        if (lastState.done) { data = last; state = lastState; break; }
      }
      const cancelled = await cancelJob(client, jobId);
      throw new Error(`timed out after ${Math.round(w.timeoutMs / 60000)} min waiting for job ${jobId}; ${cancelled ? 'cancelled it on the server — use wan2gp_job_status to confirm it stopped' : 'could not cancel it — use wan2gp_cancel with this job id'}`);
    }
    try {
      if (client.v2) data = await guard(getJobSnapshot(client, jobId, w.pollSeconds));
      else {
        await guard(sleep(w.pollIntervalMs, signal));
        data = await guard(getJobSnapshot(client, jobId));
      }
    } catch (e) {
      if (e && e.message === 'cancelled') await cancelJob(client, jobId);
      throw e;
    }
    state = jobState(data);
  }
  if (!state.ok) throw new Error(`Wan2GP generation failed${state.errors.length ? ': ' + state.errors.join('; ') : ` (status ${state.status || 'unknown'})`}`);
  return { data, jobId: jobId || null };
}

const normItem = (it) => ({
  id: it.media_id != null ? String(it.media_id) : it.mediaId != null ? String(it.mediaId) : it.id != null ? String(it.id) : '',
  path: it.path || it.virtual_path || it.file_path || it.file || '',
  filename: it.filename || it.name || '',
  type: it.media_type || it.type || '',
  role: it.role || '',
});

/** Output records of a finished job: gallery_items (media ids) first, then generated_files / artifacts. */
function collectOutputs(data) {
  let items = [];
  const gi = findDeep(data, ['gallery_items']);
  if (Array.isArray(gi)) items = gi.map((it) => (it && typeof it === 'object' ? normItem(it) : { id: String(it), path: '', filename: '', type: '', role: '' }));
  if (!items.length) {
    const gf = findDeep(data, ['generated_files', 'output_files']);
    if (Array.isArray(gf)) items = gf.map((f) => (typeof f === 'string' ? { id: '', path: f, filename: '', type: '', role: '' } : normItem(f || {})));
  }
  if (!items.length) {
    const ar = findDeep(data, ['artifacts']);
    if (Array.isArray(ar)) items = ar.filter((a) => a && typeof a === 'object').map(normItem);
  }
  const seen = new Set();
  items = items.filter((i) => { const k = i.id || i.path; if (!k || seen.has(k)) return false; seen.add(k); return true; });
  const finals = items.filter((i) => i.role !== 'intermediate');
  return finals.length ? finals : items;
}

/* ---------- transfers (always against the configured server: a returned host is never followed) ---------- */

/** Keep only path+query of a server-supplied URL and apply it to the configured origin (no SSRF, works behind proxies). */
function onServer(w, raw) {
  const base = new URL(w.url);
  const u = new URL(String(raw), base);
  return new URL(base.origin + u.pathname + u.search);
}

async function fetchServer(target, init) {
  const res = await fetch(target, { ...init, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) throw new Error(`refused redirect from ${target.origin}${target.pathname} (HTTP ${res.status})`);
  return res;
}

const MIME_EXT = {
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv',
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mpeg': '.mp3', 'audio/flac': '.flac', 'audio/mp4': '.m4a', 'audio/ogg': '.ogg',
};
const EXT_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };
const DEFAULT_EXT = { image: '.png', video: '.mp4', audio: '.wav' };
const cleanExt = (e) => (/^\.[a-z0-9]{2,5}$/i.test(e || '') ? e.toLowerCase() : '');

async function httpDownload(w, target, destBase, { kind, hintName, signal }) {
  const res = await fetchServer(target, { headers: w.headers, signal: anySignal([signal, AbortSignal.timeout(w.timeoutMs)]) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} from ${target.origin}${target.pathname}`);
  const max = w.maxDownloadMB * 1024 * 1024;
  const len = Number(res.headers.get('content-length'));
  if (len > max) throw new Error(`file is ${Math.round(len / 1048576)} MB, above wan2gp.maxDownloadMB (${w.maxDownloadMB})`);
  const disp = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(res.headers.get('content-disposition') || '');
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const ext = cleanExt(path.extname(disp ? decodeURIComponent(disp[1]) : '')) || cleanExt(MIME_EXT[type]) || cleanExt(path.extname(hintName || '')) || DEFAULT_EXT[kind];
  const final = destBase + ext;
  const tmp = final + '.part';
  let bytes = 0;
  const limiter = new Transform({ transform(chunk, _e, cb) { bytes += chunk.length; cb(bytes > max ? new Error(`download exceeds wan2gp.maxDownloadMB (${w.maxDownloadMB})`) : null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(res.body), limiter, fs.createWriteStream(tmp));
    await fsp.rename(tmp, final);
  } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
  return { abs: final, bytes };
}

async function fetchOutput(client, item, destBase, { kind, signal }) {
  const w = client.w;
  const sources = [item.id, item.path].filter(Boolean);
  let lastErr;
  for (const source of sources) {
    try {
      const desc = client.v2
        ? await client.call('wangp_session', { action: 'create_file_download', arguments: { source } }, { timeoutMs: 60000 })
        : await client.call('wangp_create_gallery_download', { media_id: source }, { timeoutMs: 60000 });
      const url = findDeep(desc, ['download_url', 'url']);
      if (!url) throw new Error(`no download URL in the server reply: ${brief(desc, 200)}`);
      return await httpDownload(w, onServer(w, url), destBase, { kind, hintName: item.filename || item.path, signal });
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('the server reported an output without an id or path');
}

async function uploadInput(client, rel, signal) {
  const w = client.w;
  const abs = ws.safeResolve(rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new Error(`input file not found in the workspace: ${rel}`);
  if (st.size > MAX_UPLOAD_BYTES) throw new Error(`input ${rel} is ${Math.round(st.size / 1048576)} MB (limit ${MAX_UPLOAD_BYTES / 1048576} MB)`);
  const filename = path.basename(abs);
  const desc = client.v2
    ? await client.call('wangp_session', { action: 'create_gallery_upload', arguments: { filename } }, { timeoutMs: 60000 })
    : await client.call('wangp_create_gallery_upload', { filename }, { timeoutMs: 60000 });
  const putUrl = findDeep(desc, ['upload_url', 'put_url', 'url']);
  if (!putUrl) throw new Error(`the server gave no upload URL for ${filename}: ${brief(desc, 200)}`);
  const res = await fetchServer(onServer(w, putUrl), {
    method: 'PUT',
    headers: { ...w.headers, 'content-type': EXT_MIME[path.extname(filename).toLowerCase()] || 'application/octet-stream' },
    body: await fsp.readFile(abs),
    signal: anySignal([signal, AbortSignal.timeout(Math.min(w.timeoutMs, 600000))]),
  });
  if (!res.ok) throw new Error(`upload of ${filename} failed: HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  const id = findDeep(body, ['media_id', 'mediaId', 'id']);
  if (!id) throw new Error(`upload of ${filename} succeeded but the server returned no media id: ${brief(body, 200)}`);
  return String(id);
}

/* ---------- request -> settings ---------- */

const slug = (t) => String(t || 'media').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'media';

/** Tool arguments -> a WanGP settings object. Layers: config defaults < `settings` passthrough < explicit arguments. */
function buildSettings(client, kind, a) {
  const w = client.w;
  const s = { ...(w.defaults && typeof w.defaults[kind] === 'object' ? w.defaults[kind] : {}) };
  if (a.settings && typeof a.settings === 'object' && !Array.isArray(a.settings)) Object.assign(s, a.settings);
  const prompt = String(a.prompt == null ? '' : a.prompt).trim();
  if (!prompt) throw new Error('prompt is required');
  s.prompt = prompt;
  if (a.model_type) s.model_type = String(a.model_type).trim();
  if (a.negative_prompt) s.negative_prompt = String(a.negative_prompt);
  if (a.resolution) {
    const r = String(a.resolution).trim().toLowerCase();
    if (!/^\d{2,5}x\d{2,5}$/.test(r)) throw new Error('resolution must look like 1280x720');
    s.resolution = r;
  }
  if (a.seed != null && a.seed !== '') {
    const n = Number(a.seed);
    if (!Number.isInteger(n)) throw new Error('seed must be an integer');
    s.seed = n;
  }
  if (a.steps != null && a.steps !== '') {
    const n = Number(a.steps);
    if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error('steps must be an integer between 1 and 500');
    s.num_inference_steps = n;
  }
  if (a.seconds != null && a.seconds !== '') {
    const n = Number(a.seconds);
    if (!(n > 0 && n <= 600)) throw new Error('seconds must be between 0 and 600');
    if (kind === 'video') s.video_length = `${n}s`; // WanGP converts a seconds string to a valid frame count
    if (kind === 'audio') s.duration_seconds = n;
  }
  if (kind === 'video' && a.fps != null && a.fps !== '') {
    const n = Number(a.fps);
    if (!(n >= 1 && n <= 120)) throw new Error('fps must be between 1 and 120');
    s.force_fps = n;
  }
  if (!s.model_type && !s.template) {
    if (client.hasTemplates && kind !== 'audio') s.template = kind === 'image' ? 'gen_image' : 'gen_video';
    else throw new Error(`no ${kind} model chosen: call wan2gp_models with kind="${kind}", then pass model_type — or set a default in Settings → Wan2GP`);
  }
  if (s.template && !client.hasTemplates) throw new Error('this Wan2GP server has no templates (API v2.1 needed): pass model_type instead of a template');
  if (kind === 'image' && s.image_mode == null && s.model_type && !s.template) s.image_mode = 1; // image output, not a 1-frame video
  return s;
}

// workspace file -> WanGP setting, all uploaded to the server's gallery first
const INPUTS = [
  ['start_image', 'image_start', true], ['end_image', 'image_end', true],
  ['reference_images', 'image_refs', true], ['audio', 'audio_guide', false],
];

async function attachInputs(client, kind, a, settings, signal) {
  for (const [arg, field, asList] of INPUTS) {
    const v = a[arg];
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    if (arg === 'start_image' || arg === 'end_image') { if (kind !== 'video') continue; }
    if (arg === 'audio' && kind === 'image') continue;
    const rels = (Array.isArray(v) ? v : [v]).map(String).slice(0, 8);
    const ids = [];
    for (const rel of rels) ids.push(await uploadInput(client, rel, signal));
    settings[field] = asList ? ids : ids[0];
  }
}

/**
 * Generate media on the Wan2GP server and save it in the workspace.
 * @returns {{ok:true, kind, files:string[], …}}  (the first file is also under the key `image` | `video` | `audio`)
 */
async function generate(cfg, kind, args, ctx) {
  if (!KINDS.includes(kind)) throw new Error(`unknown media kind "${kind}"`);
  const a = args || {};
  const client = await getClient(cfg);
  const signal = ctx && ctx.signal;
  const t0 = Date.now();
  const settings = buildSettings(client, kind, a);
  await attachInputs(client, kind, a, settings, signal);
  const { data, jobId } = await runJob(client, settings, { signal });
  const outputs = collectOutputs(data);
  if (!outputs.length) throw new Error(`Wan2GP finished but reported no output files: ${brief(data)}`);
  const base = a.out
    ? String(a.out).replace(/\.[a-z0-9]{2,5}$/i, '')
    : path.posix.join('generated', kind, `${slug(a.prompt)}-${Date.now().toString(36)}`);
  const files = [];
  for (let i = 0; i < outputs.length; i++) {
    const rel = outputs.length > 1 ? `${base}-${i + 1}` : base;
    const destBase = ws.safeResolve(rel);
    await fsp.mkdir(path.dirname(destBase), { recursive: true });
    const { abs } = await fetchOutput(client, outputs[i], destBase, { kind, signal });
    try { files.push(ws.rel(abs)); } catch { files.push(abs); }
  }
  return {
    ok: true, kind, [kind]: files[0], files,
    model: settings.model_type || settings.template, job_id: jobId,
    seconds: Math.round((Date.now() - t0) / 1000), server: client.w.local ? 'local' : 'remote',
  };
}

async function jobStatus(cfg, { job_id } = {}) {
  const id = String(job_id == null ? '' : job_id).trim();
  if (!id) throw new Error('job_id is required (it is printed in generation timeout errors)');
  const client = await getClient(cfg);
  const data = await getJobSnapshot(client, id, 0);
  const state = jobState(data);
  return {
    ok: true, job_id: id, apiVersion: client.apiVersion,
    status: state.status || (data && (data.status || data.state)) || '',
    done: state.done,
    ...(state.done ? { resultOk: state.ok, errors: state.errors } : {}),
    snapshot: brief(data, 4000),
  };
}

async function cancel(cfg, { job_id } = {}) {
  const id = String(job_id == null ? '' : job_id).trim();
  if (!id) throw new Error('job_id is required (it is printed in generation timeout errors)');
  const client = await getClient(cfg);
  if (!(await cancelJob(client, id))) throw new Error(`could not cancel job ${id}`);
  return { ok: true, job_id: id, apiVersion: client.apiVersion };
}

module.exports = {
  KINDS, DEFAULTS, NOT_ENABLED, resolveConfig, getClient, status, listModels, generate, jobStatus, cancel,
  // exported for tests
  parseResult, findDeep, jobState, collectOutputs, buildSettings, onServer, isLoopback,
  close() { if (current) { current.client.close(); current = null; } },
};
process.on('exit', () => { if (current) current.client.close(); });
