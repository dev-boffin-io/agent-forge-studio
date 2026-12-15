'use strict';

// Provider-native image + video + audio generation — the models of the providers you already configured, NO Wan2GP needed.
//
//   image_generate / video_generate / audio_generate  ->  mediagen.generate(cfg, kind, args, ctx)
//     backend "wan2gp"    the Wan2GP MCP server (lib/wan2gp.js, unchanged)
//     backend "provider"  a model of a configured provider (this file)
//     backend "auto"      Wan2GP when it is enabled (existing behaviour), otherwise the provider model of imageGen/videoGen/audioGen
//
// Config (config.imageGen / config.videoGen / config.audioGen):
//   { backend, model: "<providerId>/<model>", api: auto|openai|gemini|openrouter, size, seconds, timeoutMs, ... }
//
// Wire formats (chosen from the provider's endpoint, or forced with `api`):
//   openai      IMAGE  POST {endpoint}/images/generations (+ /images/edits for reference images): OpenAI, LiteLLM, your own gateway…
//               VIDEO  POST {endpoint}/videos -> poll GET /videos/{id} -> GET /videos/{id}/content. (OpenAI itself retired its
//                      Videos API on 2026-09-24; this is for OpenAI-compatible servers that still implement it.)
//               AUDIO  POST {endpoint}/audio/speech (binary) or /audio/generations (JSON/base64) for speech/music models
//   gemini      IMAGE  POST models/{model}:generateContent with responseModalities ["IMAGE"] (Gemini "Nano Banana" models)
//               VIDEO  POST interactions (Gemini Omni Flash, synchronous) -> base64 mp4 in steps[].content[]
//               AUDIO  POST models/{model}:generateContent with responseModalities ["AUDIO"] -> inline PCM/audio data
//   openrouter  IMAGE  POST chat/completions with modalities ["image","text"] (falls back to POST /images)
//               VIDEO  POST /videos -> poll polling_url -> download unsigned_urls[0] / urls[0]
//               AUDIO  POST chat/completions requesting audio output (provider/model dependent); /audio endpoints not standard
// Anthropic and native Ollama endpoints have no image/video/audio generation API here and say so.

const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const log = require('./log');
const ws = require('./workspace');
const llm = require('./llm');
const wan = require('./wan2gp');
const { fetchOk, HttpError, cleanBody, fromResponse, wrapNetwork } = require('./errors');
const { isPrivateIp } = require('./web');

const KINDS = ['image', 'video', 'audio'];
const BACKENDS = ['auto', 'wan2gp', 'provider'];
const APIS = ['auto', 'openai', 'gemini', 'openrouter'];
const DEFAULTS = {
  image: { timeoutMs: 300000, maxDownloadMB: 64, pollIntervalMs: 5000 },
  video: { timeoutMs: 1800000, maxDownloadMB: 1024, pollIntervalMs: 5000 },
  audio: { timeoutMs: 300000, maxDownloadMB: 128, pollIntervalMs: 5000 },
};

const MAX_REF_BYTES = 20 * 1024 * 1024;
const MAX_REFS = 8;

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) {
    if (signal.aborted) { clearTimeout(t); reject(new Error('cancelled')); return; }
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')); }, { once: true });
  }
});
const brief = (data, n = 300) => {
  let t;
  try { t = typeof data === 'string' ? data : JSON.stringify(data); } catch { t = String(data); }
  return t.length > n ? t.slice(0, n) + '…' : t;
};
const slug = (t) => String(t || 'media').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'media';
const anySignal = (signals) => {
  const list = signals.filter(Boolean);
  if (!list.length) return undefined;
  return list.length > 1 && typeof AbortSignal.any === 'function' ? AbortSignal.any(list) : list[0];
};

const noBackend = (kind) => `${wan.NOT_ENABLED} Or let a provider's own model do it, no Wan2GP needed: Settings → "Image / video generation (provider models)" → set the ${kind} model `
  + `(\`<providerId>/<model>\`, e.g. in config.json: "${kind}Gen": { "model": "gemini/…" }).`;

/* ---------- settings + routing ---------- */

/** config.imageGen / config.videoGen / config.audioGen -> validated settings. */
function settingsOf(cfg, kind) {
  const raw = (cfg && cfg[kind + 'Gen']) || {};
  const d = DEFAULTS[kind];
  return {
    backend: BACKENDS.includes(raw.backend) ? raw.backend : 'auto',
    api: APIS.includes(raw.api) ? raw.api : 'auto',
    model: String(raw.model || '').trim(),
    custom: raw.custom === true || raw.custom === 'true',
    endpoint: String(raw.endpoint || '').trim(),
    apiKey: String(raw.apiKey || '').trim(),
    size: String(raw.size || '').trim(),
    voice: String(raw.voice || '').trim(),
    format: String(raw.format || '').trim(),
    seconds: num(raw.seconds, 0),
    timeoutMs: num(raw.timeoutMs, d.timeoutMs),
    pollIntervalMs: Math.min(60000, Math.max(50, num(raw.pollIntervalMs, d.pollIntervalMs))),
    maxDownloadMB: num(raw.maxDownloadMB, d.maxDownloadMB),
  };
}

/**
 * Where a request's provider comes from. With "separate provider" ticked in Settings the kind has its OWN endpoint + API key
 * and the model is the plain model id; otherwise `<providerId>/<model>` is resolved against the Providers list.
 */
function resolveTarget(cfg, kind, s, ref) {
  if (s.custom) {
    if (!s.endpoint) throw new Error(`${kind}Gen: \"separate provider\" is on but no endpoint is set (Settings → ${kind} endpoint)`);
    const model = String(ref || '').trim();
    if (!model) throw new Error(`no ${kind} model chosen: set the ${kind} model id in Settings`);
    return { provider: { id: `${kind}-custom`, type: 'openai', endpoint: s.endpoint, apiKey: s.apiKey }, model };
  }
  if (!ref) throw new Error(`no ${kind} model chosen: set ${kind}Gen.model in Settings (\`<providerId>/<model>\`) or pass model_type`);
  const r = llm.resolve(cfg, ref);
  if (!r.model) throw new Error(`\"${ref}\" names no model (expected \`<providerId>/<model>\`)`);
  return r;
}

/** 'wan2gp' | 'provider' | 'none' — where one image/video/audio request goes. */
function chooseBackend(cfg, kind, args) {
  const s = settingsOf(cfg, kind);
  const asked = args && BACKENDS.includes(args.backend) ? args.backend : s.backend;
  if (asked === 'wan2gp' || asked === 'provider') return asked;
  if (wan.resolveConfig(cfg).enabled) return 'wan2gp';
  const ref = String((args && args.model_type) || s.model || '').trim();
  return ref ? 'provider' : 'none';
}

const hostOf = (endpoint) => { try { return new URL(String(endpoint)).hostname.toLowerCase(); } catch { return ''; } };

/** Which wire format a provider speaks. */
function apiFor(provider, override, kind) {
  if (override && override !== 'auto') return override;
  if (provider.type === 'anthropic') throw new Error(`provider "${provider.id}" is an Anthropic provider: Anthropic has no ${kind} generation API — choose a model of another provider`);
  const h = hostOf(provider.endpoint);
  if (/(^|\.)generativelanguage\.googleapis\.com$/.test(h)) return 'gemini';
  if (/(^|\.)openrouter\.ai$/.test(h)) return 'openrouter';
  if (provider.type === 'ollama') {
    const hint = kind === 'image' ? '/v1/images/generations' : kind === 'video' ? '/v1/videos' : '/v1/audio/speech';
    throw new Error(`provider "${provider.id}" is a native Ollama endpoint, which has no ${kind} generation API. Use a model of an OpenAI-compatible provider, or set ${kind}Gen.api to "openai" if your server exposes ${hint}`);
  }
  return 'openai';
}

function baseUrl(provider, api) {
  const e = String(provider.endpoint || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(e)) throw new Error(`provider "${provider.id}" has no http(s) endpoint`);
  if (api === 'gemini') {
    const b = e.replace(/\/openai$/i, '');   // the OpenAI-compatibility endpoint lives under the native one
    return /\/v\d+[a-z0-9]*$/i.test(b) ? b : b + '/v1beta';
  }
  if (provider.type === 'ollama' && !/\/v1$/.test(e)) return e + '/v1';
  return e;
}

function authHeaders(provider, api) {
  const h = { ...(provider.headers && typeof provider.headers === 'object' ? provider.headers : {}) };
  if (provider.apiKey) {
    if (api === 'gemini') h['x-goog-api-key'] = provider.apiKey;
    else h.Authorization = `Bearer ${provider.apiKey}`;
  }
  return h;
}

/* ---------- sizes ---------- */

function parseSize(s) {
  const m = /^(\d{2,5})x(\d{2,5})$/i.exec(String(s || '').trim());
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

const IMAGE_ASPECTS = [['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4], ['3:2', 3 / 2], ['2:3', 2 / 3], ['21:9', 21 / 9]];

/** WIDTHxHEIGHT -> the closest common aspect ratio ("16:9"); '' when there is no size. */
function aspectOf(size) {
  const p = parseSize(size);
  if (!p) return '';
  const r = p.w / p.h;
  let best = IMAGE_ASPECTS[0];
  for (const a of IMAGE_ASPECTS) if (Math.abs(Math.log(a[1] / r)) < Math.abs(Math.log(best[1] / r))) best = a;
  return best[0];
}

const videoAspect = (size, fallback) => {
  const p = parseSize(size);
  if (p) return p.h > p.w ? '9:16' : '16:9';
  return fallback === '9:16' ? '9:16' : fallback === '16:9' ? '16:9' : '';
};

/** Image models only accept fixed sizes; snap the request to the nearest allowed one. Unknown models get the size untouched. */
function snapImageSize(model, size) {
  const p = parseSize(size);
  if (!p) return '';
  const m = String(model || '').toLowerCase();
  const wide = p.w > p.h * 1.15;
  const tall = p.h > p.w * 1.15;
  if (/gpt-image/.test(m)) return wide ? '1536x1024' : tall ? '1024x1536' : '1024x1024';
  if (/dall-e-3/.test(m)) return wide ? '1792x1024' : tall ? '1024x1792' : '1024x1024';
  if (/dall-e-2/.test(m)) { const side = [256, 512, 1024].reduce((a, b) => (Math.abs(b - Math.max(p.w, p.h)) < Math.abs(a - Math.max(p.w, p.h)) ? b : a)); return `${side}x${side}`; }
  return `${p.w}x${p.h}`;
}

function snapVideoSize(model, size, aspect) {
  const p = parseSize(size);
  if (/sora/i.test(String(model || ''))) {
    const tall = p ? p.h > p.w : aspect === '9:16';
    return tall ? '720x1280' : '1280x720';
  }
  return p ? `${p.w}x${p.h}` : '';
}

const nearest = (n, list) => list.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));

/* ---------- workspace inputs ---------- */

const IMG_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const AUDIO_MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.aac': 'audio/aac', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.webm': 'audio/webm' };

async function readImages(list) {
  const rels = (Array.isArray(list) ? list : [list]).filter((x) => x != null && x !== '').map(String).slice(0, MAX_REFS);
  const out = [];
  for (const rel of rels) {
    const abs = ws.safeResolve(rel);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new Error(`input image not found in the workspace: ${rel}`);
    if (st.size > MAX_REF_BYTES) throw new Error(`input image ${rel} is ${Math.round(st.size / 1048576)} MB (limit ${MAX_REF_BYTES / 1048576} MB)`);
    const mime = IMG_MIME[path.extname(abs).toLowerCase()];
    if (!mime) throw new Error(`unsupported input image type: ${rel} (png, jpg, webp or gif)`);
    out.push({ buf: await fsp.readFile(abs), mime, name: path.basename(abs) });
  }
  return out;
}

async function readAudioInput(file) {
  if (file == null || file === '') return null;
  const rel = String(file);
  const abs = ws.safeResolve(rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new Error(`input audio not found in the workspace: ${rel}`);
  if (st.size > MAX_REF_BYTES) throw new Error(`input audio ${rel} is ${Math.round(st.size / 1048576)} MB (limit ${MAX_REF_BYTES / 1048576} MB)`);
  const mime = AUDIO_MIME[path.extname(abs).toLowerCase()] || 'audio/mpeg';
  return { buf: await fsp.readFile(abs), mime, name: path.basename(abs) };
}

const dataUrl = (r) => `data:${r.mime};base64,${r.buf.toString('base64')}`;

/* ---------- HTTP ---------- */

const netError = (e, signal, where) => (signal && signal.aborted ? new Error('cancelled') : wrapNetwork(e, where));

async function requestJson(provider, api, url, { method = 'POST', json, form, signal, timeoutMs = 60000, source } = {}) {
  const headers = authHeaders(provider, api);
  let body;
  if (form) body = form;     // fetch writes the multipart boundary itself
  else if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  let res;
  try {
    res = await fetchOk(url, { method, headers, body, redirect: 'manual', signal: anySignal([signal, AbortSignal.timeout(timeoutMs)]) },
      { source: source || `${provider.id} ${method}`, where: new URL(url).origin });
  } catch (e) {
    if (signal && signal.aborted) throw new Error('cancelled');
    throw e;
  }
  const text = await res.text();
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw new Error(`${source || provider.id}: expected JSON but the server answered: ${cleanBody(text, 160)}`); }
}

async function requestBytes(provider, api, url, { method = 'POST', json, signal, timeoutMs = 120000, source, maxBytes = 64 * 1024 * 1024 } = {}) {
  const headers = authHeaders(provider, api);
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  let res;
  try {
    res = await fetchOk(url, { method, headers, body, redirect: 'manual', signal: anySignal([signal, AbortSignal.timeout(timeoutMs)]) },
      { source: source || `${provider.id} ${method}`, where: new URL(url).origin });
  } catch (e) {
    if (signal && signal.aborted) throw new Error('cancelled');
    throw e;
  }
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const len = Number(res.headers.get('content-length'));
  if (len > maxBytes) throw new Error(`audio response is ${Math.round(len / 1048576)} MB, above the limit (${Math.round(maxBytes / 1048576)} MB)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`audio response is ${Math.round(buf.length / 1048576)} MB, above the limit (${Math.round(maxBytes / 1048576)} MB)`);
  if (!buf.length) throw new Error(`${source || provider.id}: empty audio response`);
  if (/^application\/json|^text\//.test(type)) {
    try {
      const j = JSON.parse(buf.toString('utf8'));
      const msg = (j && j.error && (j.error.message || j.error)) || cleanBody(buf.toString('utf8'), 200);
      throw new Error(`${source || provider.id}: ${msg}`);
    } catch (e) {
      if (e && /^.*:/.test(e.message) && !/JSON/.test(e.message)) throw e;
      throw new Error(`${source || provider.id}: expected audio bytes but got ${type || 'text'}: ${cleanBody(buf.toString('utf8'), 160)}`);
    }
  }
  return { buf, mime: type || 'audio/mpeg' };
}

/**
 * A URL the provider returned -> a URL this client may fetch, and whether the API key may travel with it.
 * Relative paths and the provider's own origin keep the key; anything else must be public HTTPS and never gets the key.
 */
function vetUrl(provider, raw) {
  const origin = new URL(provider.endpoint).origin;
  const u = new URL(String(raw), origin + '/');
  if (u.origin === origin) return { url: u, auth: true };
  if (u.protocol !== 'https:') throw new Error(`refused a non-HTTPS download URL from the provider (${u.origin})`);
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || isPrivateIp(h)) {
    throw new Error(`refused a download URL that points at a private address (${h})`);
  }
  return { url: u, auth: false };
}

const MIME_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv',
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/aac': '.aac', 'audio/flac': '.flac', 'audio/mp4': '.m4a', 'audio/webm': '.webm',
};
const DEFAULT_EXT = { image: '.png', video: '.mp4', audio: '.mp3' };
const cleanExt = (e) => (/^\.[a-z0-9]{2,5}$/i.test(e || '') ? e.toLowerCase() : '');

function sniffExt(buf) {
  if (buf.length > 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
    if (buf.toString('latin1', 0, 3) === 'GIF') return '.gif';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return '.wav';
    if (buf.toString('latin1', 0, 4) === 'OggS') return '.ogg';
    if (buf.toString('latin1', 0, 4) === 'fLaC') return '.flac';
    if (buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return '.mp3';
    if (buf.toString('latin1', 4, 8) === 'ftyp') return '.mp4';
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return '.webm';
  }
  return '';
}

async function download(provider, api, raw, destBase, { kind, signal, timeoutMs, maxMB }) {
  const max = maxMB * 1024 * 1024;
  let { url, auth } = vetUrl(provider, raw);
  let res;
  for (let hop = 0; ; hop++) {
    try {
      res = await fetch(url, { headers: auth ? authHeaders(provider, api) : {}, redirect: 'manual', signal: anySignal([signal, AbortSignal.timeout(timeoutMs)]) });
    } catch (e) { throw netError(e, signal, url.origin); }
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : '';
    if (!loc) break;
    if (hop >= 4) throw new Error('too many redirects while downloading the result');
    try { await res.body.cancel(); } catch (e) { log.debug('mediagen', 'redirect body cancel failed', e); }
    ({ url, auth } = vetUrl(provider, new URL(loc, url).href));   // every hop is vetted again; the key never leaves the provider's origin
  }
  if (!res.ok) throw fromResponse(res.status, await res.text().catch(() => ''), `${provider.id} download`);
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (/^(text\/|application\/json)/.test(type)) throw new Error(`the download answered ${type}, not media: ${cleanBody(await res.text().catch(() => ''), 160)}`);
  const len = Number(res.headers.get('content-length'));
  if (len > max) throw new Error(`result is ${Math.round(len / 1048576)} MB, above the ${kind}Gen.maxDownloadMB limit (${maxMB})`);
  const final = destBase + (cleanExt(MIME_EXT[type]) || cleanExt(path.extname(url.pathname)) || DEFAULT_EXT[kind]);
  const tmp = final + '.part';
  let bytes = 0;
  const limiter = new Transform({ transform(chunk, _e, cb) { bytes += chunk.length; cb(bytes > max ? new Error(`download exceeds ${kind}Gen.maxDownloadMB (${maxMB})`) : null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(res.body), limiter, fs.createWriteStream(tmp));
    await fsp.rename(tmp, final);
  } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
  return final;
}

async function saveBuffer(buf, mime, destBase, kind) {
  if (!buf.length) throw new Error('the provider returned an empty file');
  const final = destBase + (cleanExt(MIME_EXT[String(mime || '').toLowerCase()]) || sniffExt(buf) || DEFAULT_EXT[kind]);
  await fsp.writeFile(final, buf);
  return final;
}

function parseDataUrl(u) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(u));
  if (!m) throw new Error('unreadable data: URL in the provider answer');
  return { mime: m[1] || '', buf: m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3])) };
}

/** Tolerant reader of the image shapes seen across OpenAI-style APIs: data[], images[], choices[0].message.images[]. */
function collectImages(json) {
  const out = [];
  const push = (x) => {
    if (!x) return;
    if (typeof x === 'string') {
      if (/^data:/i.test(x)) out.push({ dataUrl: x });
      else if (/^https?:\/\//i.test(x) || x.startsWith('/')) out.push({ url: x });
      return;
    }
    if (x.b64_json) out.push({ b64: x.b64_json, mime: x.mime_type || x.mimeType || '' });
    else if (x.url) out.push({ url: x.url });
    else if (x.image_url) push(x.image_url.url || x.image_url);
  };
  if (json && Array.isArray(json.data)) json.data.forEach(push);
  if (json && Array.isArray(json.images)) json.images.forEach(push);
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  if (msg && Array.isArray(msg.images)) msg.images.forEach(push);
  return out;
}

/* ---------- image adapters: each returns { items: [{ b64 | dataUrl | url | buf }] } ---------- */

async function imageOpenAI(c) {
  const base = baseUrl(c.provider, 'openai');
  const size = snapImageSize(c.model, c.size);
  let json;
  if (c.refs.length) {
    const form = new FormData();
    form.append('model', c.model);
    form.append('prompt', c.prompt);
    if (size) form.append('size', size);
    for (const [k, v] of Object.entries(c.extra)) if (['string', 'number', 'boolean'].includes(typeof v)) form.append(k, String(v));
    const field = c.refs.length > 1 || /gpt-image/i.test(c.model) ? 'image[]' : 'image';
    for (const r of c.refs) form.append(field, new Blob([r.buf], { type: r.mime }), r.name);
    json = await requestJson(c.provider, 'openai', `${base}/images/edits`, { form, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} image edit` });
  } else {
    const body = { model: c.model, prompt: c.prompt, n: 1 };
    if (size) body.size = size;
    if (/^dall-e/i.test(c.model)) body.response_format = 'b64_json';   // gpt-image-* always answers base64 and rejects the field
    Object.assign(body, c.extra);
    json = await requestJson(c.provider, 'openai', `${base}/images/generations`, { json: body, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} image` });
  }
  const items = collectImages(json);
  if (!items.length) throw new Error(`${c.provider.id} returned no image: ${brief(json)}`);
  return { items };
}

async function imageGemini(c) {
  const nb = baseUrl(c.provider, 'gemini');
  const model = c.model.replace(/^models\//, '');
  const parts = [{ text: c.prompt }, ...c.refs.map((r) => ({ inlineData: { mimeType: r.mime, data: r.buf.toString('base64') } }))];
  const generationConfig = { responseModalities: ['IMAGE'] };
  if (c.aspect) generationConfig.imageConfig = { aspectRatio: c.aspect };
  Object.assign(generationConfig, c.extra);
  const json = await requestJson(c.provider, 'gemini', `${nb}/models/${encodeURIComponent(model)}:generateContent`, {
    json: { contents: [{ role: 'user', parts }], generationConfig }, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} image`,
  });
  const items = [];
  let text = '';
  for (const cand of json.candidates || []) {
    for (const p of (cand.content && cand.content.parts) || []) {
      const d = p.inlineData || p.inline_data;
      if (d && d.data) items.push({ b64: d.data, mime: d.mimeType || d.mime_type || '' });
      else if (p.text) text += p.text;
    }
  }
  if (!items.length) {
    const why = (json.promptFeedback && json.promptFeedback.blockReason) || (json.candidates && json.candidates[0] && json.candidates[0].finishReason) || '';
    throw new Error(`${c.provider.id} returned no image${why ? ` (${why})` : ''}${text ? `: ${text.slice(0, 300)}` : ''}`);
  }
  return { items };
}

async function imageOpenRouter(c) {
  const base = baseUrl(c.provider, 'openrouter');
  const content = c.refs.length ? [{ type: 'text', text: c.prompt }, ...c.refs.map((r) => ({ type: 'image_url', image_url: { url: dataUrl(r) } }))] : c.prompt;
  const body = { model: c.model, messages: [{ role: 'user', content }], modalities: ['image', 'text'], ...c.extra };
  if (c.aspect) body.image_config = { aspect_ratio: c.aspect };
  let json;
  try {
    json = await requestJson(c.provider, 'openrouter', `${base}/chat/completions`, { json: body, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} image` });
  } catch (first) {
    if (!(first instanceof HttpError) || ![400, 404, 405, 422].includes(first.status)) throw first;
    // image-only models are not served by chat completions: the dedicated image endpoint takes over
    const alt = { model: c.model, prompt: c.prompt, ...c.extra };
    if (c.aspect) alt.aspect_ratio = c.aspect;
    if (c.refs.length) alt.input_references = c.refs.map((r) => ({ type: 'image_url', image_url: { url: dataUrl(r) } }));
    try {
      json = await requestJson(c.provider, 'openrouter', `${base}/images`, { json: alt, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} image` });
    } catch (second) { throw new Error(`${second.message} (the chat endpoint had said: ${first.message})`); }
  }
  const items = collectImages(json);
  if (!items.length) throw new Error(`${c.provider.id} returned no image: ${brief(json)}`);
  return { items };
}

/* ---------- video adapters: each returns { items: [{ url, auth } | { b64 }], jobId } ---------- */

const jobError = (job) => String((job && job.error && (job.error.message || job.error)) || (job && (job.status_detail || job.message)) || (job && job.status) || 'unknown error').slice(0, 400);

/** Poll `step()` (-> { done, ... }) until done; throws {timedOut} at the deadline and 'cancelled' on abort. */
async function pollUntil(step, { intervalMs, timeoutMs, signal }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal && signal.aborted) throw new Error('cancelled');
    const st = await step();
    if (st.done) return st;
    if (Date.now() + intervalMs > deadline) { const e = new Error(`timed out after ${Math.round(timeoutMs / 60000)} min`); e.timedOut = true; throw e; }
    await sleep(intervalMs, signal);
  }
}

async function videoOpenAI(c) {
  const base = baseUrl(c.provider, 'openai');
  const size = snapVideoSize(c.model, c.size, c.aspect);
  const secs = c.seconds ? String(nearest(c.seconds, [4, 8, 12])) : '';
  const start = c.start && c.start[0];
  let job;
  if (start) {
    const form = new FormData();
    form.append('model', c.model);
    form.append('prompt', c.prompt);
    if (size) form.append('size', size);
    if (secs) form.append('seconds', secs);
    for (const [k, v] of Object.entries(c.extra)) if (['string', 'number', 'boolean'].includes(typeof v)) form.append(k, String(v));
    form.append('input_reference', new Blob([start.buf], { type: start.mime }), start.name);
    job = await requestJson(c.provider, 'openai', `${base}/videos`, { form, signal: c.signal, timeoutMs: 120000, source: `${c.provider.id} video` });
  } else {
    const body = { model: c.model, prompt: c.prompt, ...c.extra };
    if (size) body.size = size;
    if (secs) body.seconds = secs;
    job = await requestJson(c.provider, 'openai', `${base}/videos`, { json: body, signal: c.signal, timeoutMs: 120000, source: `${c.provider.id} video` });
  }
  const id = job && job.id;
  if (!id) throw new Error(`${c.provider.id} accepted the video request but returned no job id: ${brief(job)}`);
  const cancel = async () => { try { await requestJson(c.provider, 'openai', `${base}/videos/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 20000 }); return true; } catch (e) { log.debug('mediagen', 'video cancel failed', e); return false; } };
  await c.track(id, cancel);
  await pollUntil(async () => {
    const j = await requestJson(c.provider, 'openai', `${base}/videos/${encodeURIComponent(id)}`, { method: 'GET', signal: c.signal, timeoutMs: 60000, source: `${c.provider.id} video status` });
    const st = String(j.status || '').toLowerCase();
    if (st === 'completed') return { done: true };
    if (st === 'failed' || st === 'cancelled' || st === 'canceled' || st === 'expired') throw new Error(`video job ${id} ${st}: ${jobError(j)}`);
    return { done: false };
  }, { intervalMs: c.pollIntervalMs, timeoutMs: c.timeoutMs, signal: c.signal });
  return { items: [{ url: `${base}/videos/${encodeURIComponent(id)}/content`, auth: true }], jobId: id };
}

async function videoOpenRouter(c) {
  const base = baseUrl(c.provider, 'openrouter');
  const body = { model: c.model, prompt: c.prompt, ...c.extra };
  if (c.aspect && body.aspect_ratio == null) body.aspect_ratio = c.aspect;
  if (c.seconds && body.duration == null) body.duration = c.seconds;
  const frames = [];
  if (c.start && c.start[0]) frames.push({ type: 'image_url', image_url: { url: dataUrl(c.start[0]) }, frame_type: 'first_frame' });
  if (c.end && c.end[0]) frames.push({ type: 'image_url', image_url: { url: dataUrl(c.end[0]) }, frame_type: 'last_frame' });
  if (frames.length && body.frame_images == null) body.frame_images = frames;
  if (c.refs.length && body.input_references == null) body.input_references = c.refs.map((r) => ({ type: 'image_url', image_url: { url: dataUrl(r) } }));
  const job = await requestJson(c.provider, 'openrouter', `${base}/videos`, { json: body, signal: c.signal, timeoutMs: 120000, source: `${c.provider.id} video` });
  const id = job && job.id;
  if (!id) throw new Error(`${c.provider.id} accepted the video request but returned no job id: ${brief(job)}`);
  await c.track(id, null);   // OpenRouter has no cancel call for a running job: the id is reported so the person can check it
  const pollUrl = job.polling_url ? vetUrl(c.provider, job.polling_url) : null;
  let final = job;
  await pollUntil(async () => {
    const url = pollUrl && pollUrl.auth ? pollUrl.url.href : `${base}/videos/${encodeURIComponent(id)}`;
    const j = await requestJson(c.provider, 'openrouter', url, { method: 'GET', signal: c.signal, timeoutMs: 60000, source: `${c.provider.id} video status` });
    const st = String(j.status || '').toLowerCase();
    if (st === 'completed') { final = j; return { done: true }; }
    if (st === 'failed' || st === 'cancelled' || st === 'canceled' || st === 'expired') throw new Error(`video job ${id} ${st}: ${jobError(j)}`);
    return { done: false };
  }, { intervalMs: c.pollIntervalMs, timeoutMs: c.timeoutMs, signal: c.signal });
  const first = (list) => (Array.isArray(list) && list[0]) || '';
  let target = '';
  const unsigned = first(final.unsigned_urls);
  if (unsigned) {
    // the authenticated content URL is only usable when it lives on the provider's own origin (the key never leaves it)
    try { if (vetUrl(c.provider, unsigned).auth) target = unsigned; } catch (e) { log.debug('mediagen', 'unsigned url not usable', e); }
  }
  if (!target) target = first(final.urls);    // signed storage link: works without the key
  if (!target) target = `${base}/videos/${encodeURIComponent(id)}/content`;
  return { items: [{ url: target }], jobId: id };
}

async function videoGemini(c) {
  const nb = baseUrl(c.provider, 'gemini');
  const rf = { type: 'video' };
  if (c.aspect) rf.aspect_ratio = c.aspect;
  Object.assign(rf, c.extra);
  const imgs = [...(c.start || []), ...(c.refs || [])].slice(0, 4);
  const input = imgs.length
    ? [{ type: 'text', text: c.prompt }, ...imgs.map((r) => ({ type: 'image', mime_type: r.mime, data: r.buf.toString('base64') }))]
    : c.prompt;
  let json = await requestJson(c.provider, 'gemini', `${nb}/interactions`, { json: { model: c.model, input, response_format: rf }, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} video` });
  const findVideo = (j) => {
    for (const step of (j && j.steps) || []) {
      for (const part of (step && step.content) || []) if (part && part.type === 'video' && (part.data || part.uri)) return part;
    }
    return null;
  };
  let video = findVideo(json);
  const id = json && json.id;
  if (!video && id && /^(in_progress|queued|running|pending)$/i.test(String(json.status || ''))) {
    // a long job answered before the video was ready: follow the interaction until it finishes
    await c.track(id, null);
    await pollUntil(async () => {
      json = await requestJson(c.provider, 'gemini', `${nb}/interactions/${encodeURIComponent(id)}`, { method: 'GET', signal: c.signal, timeoutMs: 60000, source: `${c.provider.id} video status` });
      const st = String(json.status || '').toLowerCase();
      if (st === 'failed' || st === 'cancelled' || st === 'canceled') throw new Error(`video interaction ${id} ${st}: ${jobError(json)}`);
      video = findVideo(json);
      return { done: !!video || st === 'completed' };
    }, { intervalMs: c.pollIntervalMs, timeoutMs: c.timeoutMs, signal: c.signal });
  }
  if (!video) throw new Error(`${c.provider.id} returned no video${json && json.status ? ` (status ${json.status})` : ''}: ${brief(json)}`);
  return { items: [video.data ? { b64: video.data, mime: video.mime_type || 'video/mp4' } : { url: video.uri, auth: true }], jobId: id || null };
}

async function audioOpenAI(c) {
  const base = baseUrl(c.provider, 'openai');
  const body = { model: c.model, input: c.prompt, ...c.extra };
  if (c.voice) body.voice = c.voice;
  else if (!body.voice) body.voice = 'alloy';
  if (c.format) body.response_format = c.format;
  else if (!body.response_format) body.response_format = 'mp3';
  if (c.seconds && body.duration == null) body.duration = c.seconds;
  // Some OpenAI-compatible gateways return JSON with url/b64; /audio/speech returns binary audio.
  const headers = authHeaders(c.provider, 'openai');
  headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetchOk(`${base}/audio/speech`, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual',
      signal: anySignal([c.signal, AbortSignal.timeout(c.timeoutMs)]),
    }, { source: `${c.provider.id} audio`, where: new URL(`${base}/audio/speech`).origin });
  } catch (e) {
    if (c.signal && c.signal.aborted) throw new Error('cancelled');
    throw e;
  }
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (/json|text\//.test(type)) {
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`${c.provider.id}: expected audio but got ${type}: ${cleanBody(text, 160)}`); }
    const items = collectImages(json); // reuses url/b64/dataUrl shapes
    const audioUrl = json.url || json.audio_url || (json.data && (json.data.url || json.data.audio_url));
    const b64 = json.b64_json || json.audio || json.data?.b64_json || json.data?.audio;
    if (b64) return { items: [{ b64, mime: json.mime_type || json.mimeType || type || 'audio/mpeg' }], jobId: json.id || null };
    if (audioUrl) return { items: [{ url: audioUrl }], jobId: json.id || null };
    if (items.length) return { items, jobId: json.id || null };
    throw new Error(`${c.provider.id} returned no audio: ${brief(json)}`);
  }
  const len = Number(res.headers.get('content-length'));
  const max = (c.maxDownloadMB || 128) * 1024 * 1024;
  if (len > max) throw new Error(`audio response is ${Math.round(len / 1048576)} MB, above the ${c.kind || 'audio'}Gen.maxDownloadMB limit (${c.maxDownloadMB || 128})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new Error(`audio response is ${Math.round(buf.length / 1048576)} MB, above the ${c.kind || 'audio'}Gen.maxDownloadMB limit (${c.maxDownloadMB || 128})`);
  if (!buf.length) throw new Error(`${c.provider.id}: empty audio response`);
  return { items: [{ buf, mime: type || 'audio/mpeg' }], jobId: null };
}

async function audioGemini(c) {
  const nb = baseUrl(c.provider, 'gemini');
  const model = c.model.replace(/^models\//, '');
  const parts = [{ text: c.prompt }];
  if (c.audio) parts.push({ inlineData: { mimeType: c.audio.mime, data: c.audio.buf.toString('base64') } });
  const generationConfig = { responseModalities: ['AUDIO'] };
  // speechConfig is optional but useful for TTS models; pass through extra.voiceConfig/speechConfig via settings.
  if (c.voice && !c.extra.speechConfig) {
    generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: c.voice } } };
  }
  Object.assign(generationConfig, c.extra);
  const json = await requestJson(c.provider, 'gemini', `${nb}/models/${encodeURIComponent(model)}:generateContent`, {
    json: { contents: [{ role: 'user', parts }], generationConfig }, signal: c.signal, timeoutMs: c.timeoutMs, source: `${c.provider.id} audio`,
  });
  const items = [];
  let text = '';
  for (const cand of json.candidates || []) {
    for (const p of (cand.content && cand.content.parts) || []) {
      const d = p.inlineData || p.inline_data;
      if (d && d.data) items.push({ b64: d.data, mime: d.mimeType || d.mime_type || 'audio/wav' });
      else if (p.text) text += p.text;
    }
  }
  if (!items.length) {
    const why = (json.promptFeedback && json.promptFeedback.blockReason) || (json.candidates && json.candidates[0] && json.candidates[0].finishReason) || '';
    throw new Error(`${c.provider.id} returned no audio${why ? ` (${why})` : ''}${text ? `: ${text.slice(0, 300)}` : ''}`);
  }
  return { items };
}

async function audioOpenRouter(c) {
  // OpenRouter has no standard audio generation endpoint; try OpenAI-compatible /audio/speech shape first.
  // If the provider rejects it, surface a clear error (no silent fallback).
  try {
    return await audioOpenAI(c);
  } catch (e) {
    throw new Error(`${e.message} (OpenRouter audio generation is model/provider dependent; set audioGen.api to "openai" only for OpenAI-compatible speech endpoints, or use a Gemini/Wan2GP audio backend)`);
  }
}

const ADAPTERS = {
  image: { openai: imageOpenAI, gemini: imageGemini, openrouter: imageOpenRouter },
  video: { openai: videoOpenAI, gemini: videoGemini, openrouter: videoOpenRouter },
  audio: { openai: audioOpenAI, gemini: audioGemini, openrouter: audioOpenRouter },
};

/* ---------- entry point ---------- */

async function providerGenerate(cfg, kind, a, ctx) {
  const signal = ctx && ctx.signal;
  const s = settingsOf(cfg, kind);
  let prompt = String(a.prompt == null ? '' : a.prompt).trim();
  if (!prompt) throw new Error('prompt is required');
  const ref = String(a.model_type || s.model || '').trim();
  const { provider, model } = resolveTarget(cfg, kind, s, ref);
  const api = apiFor(provider, s.api, kind);
  if (!ADAPTERS[kind][api]) throw new Error(`unsupported ${kind}Gen.api "${api}"`);

  let size = s.size;
  if (a.resolution != null && a.resolution !== '') {
    const r = String(a.resolution).trim().toLowerCase();
    if (!parseSize(r)) throw new Error('resolution must look like 1280x720');
    size = r;
  }
  let seconds = s.seconds;
  if (a.seconds != null && a.seconds !== '') {
    const n = Number(a.seconds);
    if (!(n > 0 && n <= 600)) throw new Error('seconds must be between 0 and 600');
    seconds = n;
  }
  if (a.negative_prompt) prompt += `\n\nAvoid: ${String(a.negative_prompt).trim()}`;
  const extra = a.settings && typeof a.settings === 'object' && !Array.isArray(a.settings) ? { ...a.settings } : {};
  const voice = String(a.voice || s.voice || '').trim();
  const format = String(a.format || s.format || '').trim().toLowerCase();

  const c = {
    provider, model, prompt, size, seconds, voice, format, extra, signal,
    timeoutMs: s.timeoutMs, pollIntervalMs: s.pollIntervalMs, maxDownloadMB: s.maxDownloadMB, kind,
    aspect: kind === 'image' ? aspectOf(size) : kind === 'video' ? videoAspect(size, cfg && cfg.videoAspect) : '',
    refs: kind === 'audio' ? [] : await readImages(a.reference_images),
    start: kind === 'video' ? await readImages(a.start_image) : [],
    end: kind === 'video' ? await readImages(a.end_image) : [],
    audio: kind === 'audio' ? await readAudioInput(a.audio) : null,
    track: async (id, cancel) => { c.jobId = id; c.cancel = cancel; },
  };

  const t0 = Date.now();
  let out;
  try {
    out = await ADAPTERS[kind][api](c);
  } catch (e) {
    const aborted = e && e.message === 'cancelled';
    if (c.jobId && (aborted || e.timedOut)) {
      const stopped = c.cancel ? await c.cancel() : false;
      const note = stopped ? 'cancelled it at the provider' : 'the provider may still finish (and bill) it';
      throw new Error(aborted ? `cancelled (job ${c.jobId}: ${note})` : `${e.message} waiting for job ${c.jobId} at ${provider.id}; ${note}`);
    }
    throw e;
  }

  const base = a.out
    ? String(a.out).replace(/\.[a-z0-9]{2,5}$/i, '')
    : path.posix.join('generated', kind, `${slug(a.prompt)}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
  const files = [];
  const items = out.items.slice(0, 4);
  for (let i = 0; i < items.length; i++) {
    const rel = items.length > 1 ? `${base}-${i + 1}` : base;
    const destBase = ws.safeResolve(rel);
    await fsp.mkdir(path.dirname(destBase), { recursive: true });
    const it = items[i];
    let abs;
    if (it.dataUrl) { const d = parseDataUrl(it.dataUrl); abs = await saveBuffer(d.buf, d.mime, destBase, kind); }
    else if (it.b64) abs = await saveBuffer(Buffer.from(String(it.b64), 'base64'), it.mime, destBase, kind);
    else if (it.buf) abs = await saveBuffer(Buffer.from(it.buf), it.mime, destBase, kind);
    else abs = await download(provider, api, it.url, destBase, { kind, signal, timeoutMs: Math.min(s.timeoutMs, 600000), maxMB: s.maxDownloadMB });
    try { files.push(ws.rel(abs)); } catch { files.push(abs); }
  }
  return {
    ok: true, kind, [kind]: files[0], files,
    model: `${provider.id}/${model}`, provider: provider.id, api, job_id: out.jobId || null,
    seconds: Math.round((Date.now() - t0) / 1000), server: 'provider',
  };
}

/**
 * image_generate / video_generate / audio_generate. All three go to Wan2GP or to a provider
 * model by the same rules: explicit backend wins, auto uses Wan2GP when enabled, else provider model.
 * No silent fallback from Wan2GP to a paid provider.
 */
async function generate(cfg, kind, args, ctx) {
  const a = args || {};
  if (!KINDS.includes(kind)) throw new Error(`unknown media kind "${kind}"`);
  const where = chooseBackend(cfg, kind, a);
  if (where === 'wan2gp') return wan.generate(cfg, kind, a, ctx);
  if (where === 'none') throw new Error(noBackend(kind));
  return providerGenerate(cfg, kind, a, ctx);
}

/* ---------- model discovery (Settings "Fetch models" for a separate provider) ---------- */

// The model lists of these APIs do not (all) say what a model generates, so a name hint narrows them down.
const KIND_HINT = {
  image: /image|imagen|dall-?e|flux|stable|sdxl|sd3|diffusion|recraft|ideogram|seedream|midjourney|nano-?banana/i,
  video: /video|veo|sora|omni|kling|runway|\bwan|luma|hailuo|seedance|pika|ray-/i,
  audio: /tts|audio|speech|voice|eleven|lyria|music|suno|sound/i,
};

/**
 * Model ids offered by a provider endpoint, for the model field's suggestions. Only a hint: OpenAI-compatible
 * lists carry no model type, so the list is filtered by name (and falls back to ALL models when nothing matches);
 * OpenRouter filters by the model's declared output modality when it says so. A model not in the list can still be typed.
 */
async function listModels(kind, { endpoint, apiKey, api: apiOverride } = {}, ctx = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown media kind "${kind}"`);
  const provider = { id: `${kind}-custom`, type: 'openai', endpoint: String(endpoint || '').trim(), apiKey: String(apiKey || '').trim() };
  if (!provider.endpoint) throw new Error('set the endpoint first');
  const api = apiFor(provider, APIS.includes(apiOverride) ? apiOverride : 'auto', kind);
  const base = baseUrl(provider, api);
  const signal = ctx.signal;
  let ids = [];
  let declared = false;   // true when the provider itself said what each model outputs
  if (api === 'gemini') {
    const j = await requestJson(provider, api, `${base}/models?pageSize=1000`, { method: 'GET', signal, timeoutMs: 30000, source: `${provider.id} models` });
    ids = (j.models || []).map((m) => String(m.name || '').replace(/^models\//, '')).filter(Boolean);
  } else if (api === 'openrouter') {
    const j = await requestJson(provider, api, `${base}/models?output_modalities=all`, { method: 'GET', signal, timeoutMs: 30000, source: `${provider.id} models` });
    const rows = Array.isArray(j.data) ? j.data : [];
    const withMods = rows.filter((m) => m && m.architecture && Array.isArray(m.architecture.output_modalities));
    const byMod = withMods.filter((m) => m.architecture.output_modalities.includes(kind)).map((m) => m.id);
    if (byMod.length) { ids = byMod; declared = true; }
    else ids = rows.map((m) => m && m.id).filter(Boolean);
  } else {
    const j = await requestJson(provider, api, `${base}/models`, { method: 'GET', signal, timeoutMs: 30000, source: `${provider.id} models` });
    const rows = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    ids = rows.map((m) => (typeof m === 'string' ? m : m && (m.id || m.name))).filter(Boolean).map(String);
  }
  ids = [...new Set(ids)];
  let filtered = declared;
  if (!declared) {
    const hit = ids.filter((id) => KIND_HINT[kind].test(id));
    if (hit.length) { ids = hit; filtered = true; }
  }
  ids.sort((a, b) => a.localeCompare(b));
  return { ok: true, kind, api, total: ids.length, filtered, declared, models: ids.slice(0, 500) };
}

/** Settings "Check" button: what would a request go to — no network call, no cost. */
function describe(cfg) {
  const out = { ok: true, wan2gpEnabled: wan.resolveConfig(cfg).enabled };
  for (const kind of KINDS) {
    const s = settingsOf(cfg, kind);
    const backend = chooseBackend(cfg, kind, {});
    const row = { backend, model: s.model, separateProvider: !!s.custom };
    if (backend === 'none') row.note = noBackend(kind);
    if (backend === 'provider') {
      try {
        if (!s.model) throw new Error(`set ${kind}Gen.model (${s.custom ? 'the plain model id' : '`<providerId>/<model>`'})`);
        const { provider, model } = resolveTarget(cfg, kind, s, s.model);
        const api = apiFor(provider, s.api, kind);
        Object.assign(row, { provider: provider.id, api, model, endpoint: baseUrl(provider, api), hasApiKey: !!provider.apiKey });
        if (!provider.apiKey && provider.type !== 'ollama') row.warning = `provider "${provider.id}" has no API key`;
      } catch (e) { row.error = e.message; }
    }
    out[kind] = row;
  }
  return out;
}

module.exports = {
  KINDS, BACKENDS, APIS, settingsOf, resolveTarget, chooseBackend, generate, describe, listModels,
  // exported for tests
  apiFor, baseUrl, aspectOf, snapImageSize, snapVideoSize, vetUrl, collectImages, parseSize,
};
