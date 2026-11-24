'use strict';

const crypto = require('node:crypto');

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const COOKIE = 'studio_token';

function isLoopbackBind(host) {
  const h = String(host || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function hostOnly(hostHeader) {
  const h = String(hostHeader || '').toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(0, end + 1) : h;
  }
  if ((h.match(/:/g) || []).length > 1) return h;
  return h.replace(/:\d+$/, '');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const raw = part.slice(i + 1).trim();
    try { out[key] = decodeURIComponent(raw); }
    catch { out[key] = raw; }
  }
  return out;
}

function createGuard({ bindHost, token, extraHosts = [] } = {}) {
  const loopback = isLoopbackBind(bindHost);
  const secret = token || (loopback ? '' : crypto.randomBytes(24).toString('base64url'));
  const allowedHosts = new Set([...LOOPBACK_NAMES, ...extraHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)]);
  const deny = (status, error) => ({ ok: false, status, error });

  function sameOrigin(origin, host) {
    if (!origin) return true;
    let u;
    try { u = new URL(origin); } catch { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const requestHost = String(host || '').toLowerCase();
    if (u.host.toLowerCase() === requestHost) return true;
    const originHost = hostOnly(u.host);
    const bareRequestHost = hostOnly(requestHost);
    return loopback && LOOPBACK_NAMES.has(originHost) && LOOPBACK_NAMES.has(bareRequestHost);
  }

  function check(req, url) {
    const method = String(req.method || 'GET').toUpperCase();
    const headers = req.headers || {};

    if (!secret && !allowedHosts.has(hostOnly(headers.host))) return deny(403, 'forbidden: unexpected Host header (set AGENT_STUDIO_ALLOWED_HOSTS to allow it)');

    let setCookie = null;
    if (secret) {
      const bearer = /^Bearer\s+(.+)$/i.exec(String(headers.authorization || ''));
      const query = url && url.searchParams ? url.searchParams.get('token') : '';
      const cookies = parseCookies(headers.cookie);
      const cookie = cookies[COOKIE];
      const fromCookie = Boolean(cookie) && safeEqual(cookie, secret);
      const fromQuery = Boolean(query);
      const supplied = bearer ? bearer[1] : (cookie || query);
      if (!supplied || !safeEqual(supplied, secret)) return deny(401, 'unauthorized: this server needs its access token');
      if (!fromCookie && fromQuery) setCookie = `${COOKIE}=${encodeURIComponent(secret)}; Path=/; HttpOnly; SameSite=Strict`;
    }

    if (!sameOrigin(headers.origin, headers.host)) return deny(403, 'forbidden: cross-origin request');

    const isApi = Boolean(url && url.pathname.startsWith('/api/'));
    const isRead = method === 'GET' || method === 'HEAD';
    const fetchSite = headers['sec-fetch-site'];
    if (fetchSite && (isApi || !isRead) && fetchSite !== 'same-origin' && fetchSite !== 'none') return deny(403, 'forbidden: cross-site request');

    if (!isRead && method !== 'OPTIONS' && isApi) {
      const type = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const hasBody = headers['content-length'] !== '0' && (headers['content-length'] !== undefined || headers['transfer-encoding'] !== undefined);
      const isUpload = url.pathname === '/api/upload';
      if (hasBody && type !== 'application/json' && !(isUpload && type === 'application/octet-stream')) return deny(415, 'unsupported media type: use application/json');
    }

    return { ok: true, setCookie };
  }

  return { check, loopback, token: secret, tokenRequired: Boolean(secret), allowedHosts };
}

module.exports = { createGuard, isLoopbackBind, hostOnly, parseCookies };
