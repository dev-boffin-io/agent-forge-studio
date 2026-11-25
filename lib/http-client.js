'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { isPrivateIp } = require('./web');

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const KEEP_HEADERS = ['content-type', 'content-length', 'location', 'retry-after', 'www-authenticate', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'etag'];
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function hostMatches(host, list) {
  return (Array.isArray(list) ? list : []).some((p) => {
    const pat = String(p).toLowerCase();
    if (pat.startsWith('*.')) return host === pat.slice(2) || host.endsWith(pat.slice(1));
    return host === pat;
  });
}

function getPath(value, pathStr) {
  const parts = String(pathStr).replace(/\[(\d+|\*)\]/g, '.$1').split('.').filter(Boolean);
  let cur = [value];
  for (const part of parts) {
    const next = [];
    for (const c of cur) {
      if (part === '*') { if (Array.isArray(c)) next.push(...c); } else if (c != null && typeof c === 'object' && part in c) next.push(c[part]);
    }
    cur = next;
  }
  return parts.includes('*') ? cur : cur[0];
}

function injectEnv(value, allowEnv) {
  return String(value).replace(/\{\{env:([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_, name) => {
    if (!allowEnv.includes(name)) throw new Error(`environment variable ${name} is not listed in config.http.allowEnv`);
    const v = process.env[name];
    if (v == null) throw new Error(`environment variable ${name} is not set`);
    return v;
  });
}

function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers && typeof headers === 'object' ? headers : {})) out[k] = String(v).replace(/\{\{env:([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_, name) => `[redacted:${name}]`);
  return out;
}

function parseUrl(raw) {
  let url;
  try { url = new URL(String(raw || '')); } catch { throw new Error('url is not a valid absolute URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('only http and https URLs are supported');
  if (url.username || url.password) throw new Error('credentials inside the URL are not allowed; use headers with {{env:NAME}}');
  return url;
}

function numberIn(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function configOf(config) {
  const cfg = (config && config.http) || {};
  return {
    allowHosts: Array.isArray(cfg.allowHosts) ? cfg.allowHosts : [],
    allowPrivate: Array.isArray(cfg.allowPrivate) ? cfg.allowPrivate : [],
    allowEnv: Array.isArray(cfg.allowEnv) ? cfg.allowEnv : [],
    hardMax: numberIn(cfg.maxBytes, 2 * 1024 * 1024, 1, 50 * 1024 * 1024),
    defaultFollowRedirects: cfg.followRedirects === true,
    defaultMaxRedirects: numberIn(cfg.maxRedirects, 5, 0, 20),
  };
}

async function assertUrlAllowed(url, opts, ctx) {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const hostPort = url.port ? `${host}:${url.port}` : host;
  if (opts.allowHosts.length && !hostMatches(host, opts.allowHosts) && !hostMatches(hostPort, opts.allowPrivate)) throw new Error(`host ${host} is not in config.http.allowHosts`);
  let addrs;
  try { addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }); } catch (e) { throw new Error(`cannot resolve ${host}: ${e.code || e.message}`); }
  if (addrs.some((a) => isPrivateIp(a.address)) && !hostMatches(hostPort, opts.allowPrivate) && !hostMatches(host, opts.allowPrivate)) {
    if (typeof ctx.askPrivate === 'function') await ctx.askPrivate(url);
    else if (typeof ctx.askPermission === 'function') {
      const reply = await ctx.askPermission({ tool: 'http_request', category: 'webfetch_private', summary: `${url.protocol}//${hostPort} (a local / private network address)` });
      if (reply !== 'once' && reply !== 'always') throw new Error(`requests to private network addresses (${host}) need approval; add "${hostPort}" to config.http.allowPrivate to allow them`);
    } else throw new Error(`requests to private network addresses (${host}) need approval; add "${hostPort}" to config.http.allowPrivate to allow them`);
  }
}

async function resolveInside(base, relative) {
  const root = path.resolve(base);
  const rel = String(relative || '').replace(/\\/g, '/');
  if (!rel.trim()) throw new Error('save_to needs a non-empty path');
  if (path.isAbsolute(rel)) {
    const abs = path.resolve(rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`save_to absolute path is outside the working directory (${root})`);
  }
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('save_to path escapes the working directory');
  let probe = full;
  while (true) {
    try {
      const real = await fsp.realpath(probe);
      if (real !== root && !real.startsWith(root + path.sep)) throw new Error('save_to path is a symlink that points outside the working directory');
      return full;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const parent = path.dirname(probe);
      if (parent === probe) throw new Error('save_to path escapes the working directory');
      probe = parent;
    }
  }
}

function requestBody(args, method) {
  if (method === 'GET' || method === 'HEAD') return { body: undefined, shown: undefined };
  if (args.json !== undefined) {
    const body = JSON.stringify(args.json);
    return { body, shown: body, contentType: 'application/json' };
  }
  if (typeof args.body_base64 === 'string') return { body: Buffer.from(args.body_base64, 'base64'), shown: undefined, shownBase64: args.body_base64, contentType: 'application/octet-stream' };
  if (typeof args.body === 'string') return { body: args.body, shown: args.body };
  return { body: undefined, shown: undefined };
}

async function readCapped(res, hardMax) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > hardMax) {
      await reader.cancel();
      throw new Error(`response exceeds config.http.maxBytes (${hardMax})`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

async function request(args, ctx = {}) {
  const opts = configOf(ctx.config);
  const method = String(args.method || 'GET').toUpperCase();
  if (!METHODS.includes(method)) throw new Error(`method must be one of ${METHODS.join(', ')}`);
  const original = parseUrl(args.url);
  const followRedirects = args.follow_redirects === undefined ? opts.defaultFollowRedirects : args.follow_redirects === true;
  const maxRedirects = numberIn(args.max_redirects, opts.defaultMaxRedirects, 0, 20);
  const headers = {};
  for (const [k, v] of Object.entries(args.headers && typeof args.headers === 'object' ? args.headers : {})) headers[k] = injectEnv(v, opts.allowEnv);
  const shownHeaders = redactHeaders(args.headers);
  const req = requestBody(args, method);
  const body = req.body;
  if (req.contentType && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = req.contentType;
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) headers['User-Agent'] = 'agent-forge-studio/http-request';
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept')) headers.Accept = 'application/json, text/plain;q=0.9, */*;q=0.5';
  const secs = numberIn(args.timeout_seconds, 20, 1, 300);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), secs * 1000);
  const onAbort = () => ac.abort();
  if (ctx.signal) { if (ctx.signal.aborted) ac.abort(); else ctx.signal.addEventListener('abort', onAbort, { once: true }); }
  const t0 = Date.now();
  try {
    let current = original;
    let hopMethod = method;
    let hopBody = body;
    const redirects = [];
    let res;
    let buf;
    while (true) {
      await assertUrlAllowed(current, opts, ctx);
      res = await fetch(current, { method: hopMethod, headers, body: hopBody, redirect: 'manual', signal: ac.signal });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location && followRedirects && redirects.length < maxRedirects) {
        const target = new URL(location, current);
        if (target.origin !== current.origin) for (const k of Object.keys(headers)) if (SENSITIVE_HEADERS.has(k.toLowerCase())) delete headers[k];
        redirects.push({ status: res.status, from: current.toString(), to: target.toString() });
        if (res.body) await res.body.cancel();
        current = target;
        if ([301, 302, 303].includes(res.status) && hopMethod !== 'GET' && hopMethod !== 'HEAD') {
          hopMethod = 'GET';
          hopBody = undefined;
          for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k];
        }
        continue;
      }
      buf = await readCapped(res, opts.hardMax);
      break;
    }
    const out = { status: res.status, status_text: res.statusText, ms: Date.now() - t0, bytes: buf.length, headers: {} };
    if (args.include_headers === true) out.headers = Object.fromEntries(res.headers.entries());
    else for (const h of KEEP_HEADERS) { const v = res.headers.get(h); if (v) out.headers[h] = v; }
    if (args.include_request === true) {
      out.request = { method, url: original.toString(), headers: shownHeaders };
      if (req.shown !== undefined) out.request.body = req.shown;
      if (req.shownBase64 !== undefined) out.request.body_base64 = req.shownBase64;
    }
    if (redirects.length) out.redirects = redirects;
    if (res.status >= 300 && res.status < 400 && res.headers.get('location') && !redirects.length) out.note = 'Redirect not followed; call again with follow_redirects: true or use the Location URL.';
    if (followRedirects && redirects.length >= maxRedirects && res.status >= 300 && res.status < 400 && res.headers.get('location')) out.note = `Stopped after ${maxRedirects} redirects; increase max_redirects if needed.`;
    if (args.save_to !== undefined) {
      const file = await resolveInside(ctx.workDir, args.save_to);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, buf);
      out.saved = { path: args.save_to, bytes: buf.length };
    }
    const limit = args.full_body === true ? opts.hardMax : numberIn(args.max_bytes, 8000, 1, opts.hardMax);
    if (args.as_base64 === true) {
      out.body_base64 = buf.subarray(0, limit).toString('base64');
      out.encoding = 'base64';
      if (buf.length > limit) out.truncated = `${buf.length - limit} more bytes; use full_body: true or raise config.http.maxBytes`;
    } else {
      const text = buf.toString('utf8');
      const ctype = String(res.headers.get('content-type') || '');
      let parsed;
      if (/json/i.test(ctype) || /^\s*[[{]/.test(text.slice(0, 20))) { try { parsed = JSON.parse(text); } catch { parsed = undefined; } }
      if (parsed !== undefined && Array.isArray(args.pick) && args.pick.length) {
        const picked = {};
        for (const p of args.pick) picked[p] = getPath(parsed, p);
        out.json = picked;
      } else if (parsed !== undefined) {
        const pretty = JSON.stringify(parsed, null, 2);
        out.body = pretty.slice(0, limit);
        if (pretty.length > limit) out.truncated = `${pretty.length - limit} more characters; use "pick" or "full_body: true"`;
      } else {
        out.body = text.slice(0, limit);
        if (text.length > limit) out.truncated = `${text.length - limit} more characters; use "full_body: true"`;
      }
    }
    return out;
  } catch (e) {
    if (ac.signal.aborted) throw new Error(ctx.signal && ctx.signal.aborted ? 'aborted' : `request timed out after ${secs}s`);
    throw new Error(`request failed: ${e.cause && e.cause.code ? e.cause.code : e.message}`);
  } finally {
    clearTimeout(timer);
    if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { request, parseUrl, __test: { isPrivateIp, hostMatches, getPath, injectEnv, redactHeaders } };
