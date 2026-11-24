'use strict';

// Security regression tests for the three hardening fixes:
//   1. publishing to YouTube defaults to "ask" (never implicitly allowed)
//   2. the OAuth flow carries a signed, verifiable `state` (CSRF protection)
//   3. /api/* and /auth/* reject cross-origin / non-loopback requests (DNS rebinding + CSRF)

const test = require('node:test');
const assert = require('node:assert/strict');

const { setup } = require('./helpers');
setup();

const config = require('../lib/config');
const permission = require('../lib/permission');
const oauth = require('../lib/youtube/oauth');
const server = require('../server');
const { createGuard, isLoopbackBind } = require('../lib/guard');
const { childEnv } = require('../lib/env');

// ---- 1. publish permission ------------------------------------------------------------------

test('security: the default publish permission is "ask", never "allow"', () => {
  assert.equal(config.DEFAULT_CONFIG.permission.publish, 'ask');
  // and it survives a config load with no local override
  assert.equal(config.loadConfig().permission.publish, 'ask');
});

test('security: publish resolves to ask when unset, and cannot be implicitly allowed', () => {
  assert.equal(permission.decide({}, 'publish', 'yt_upload').decision, 'ask');
  assert.equal(permission.decide({ publish: 'allow' }, 'publish', 'yt_upload').decision, 'ask');
  assert.equal(permission.decide({ publish: { '*': 'allow' } }, 'publish', 'yt_set_visibility').decision, 'ask');
  // legacy aliases for the same capability are equally protected
  assert.equal(permission.decide({ yt_upload: 'allow' }, 'yt_upload', '').decision, 'ask');
});

test('security: publish can be made stricter (deny) but other categories are unaffected', () => {
  assert.equal(permission.decide({ publish: 'deny' }, 'publish', '').decision, 'deny');
  assert.equal(permission.decide({ edit: 'allow' }, 'edit', '').decision, 'allow');
  assert.equal(permission.decide({}, 'edit', '').decision, 'ask');
});

test('security: the publish gate still asks the human through makeGate', async () => {
  let asked = null;
  const gate = permission.makeGate({ publish: 'ask' }, async (info) => { asked = info; return false; });
  const res = await gate('publish', 'yt_upload', 'yt_upload');
  assert.equal(res.ok, false);
  assert.equal(asked.category, 'publish');
  // an implicit "allow" is downgraded, so the handler is still consulted
  let askedAgain = false;
  const gate2 = permission.makeGate({ publish: 'allow' }, async () => { askedAgain = true; return true; });
  const res2 = await gate2('publish', 'yt_upload', 'yt_upload');
  assert.equal(askedAgain, true, 'the human is asked even if a config tries to allow publish');
  assert.equal(res2.ok, true);
});

// ---- 2. OAuth CSRF state --------------------------------------------------------------------

test('security: createState/verifyState round-trips and rejects tampering', () => {
  const s = oauth.createState();
  assert.match(s, /^\d+\.[\w-]+\.[\w-]+$/);
  assert.equal(oauth.verifyState(s), true);
  assert.equal(oauth.verifyState(`${s}x`), false, 'appended bytes are rejected');
  assert.equal(oauth.verifyState(s.slice(0, -2) + 'zz'), false, 'a flipped signature is rejected');
  assert.equal(oauth.verifyState(''), false);
  assert.equal(oauth.verifyState(undefined), false);
  assert.equal(oauth.verifyState('not.a.state'), false);
});

test('security: a state expires after its TTL', () => {
  const s = oauth.createState();
  assert.equal(oauth.verifyState(s, Date.now() + 11 * 60 * 1000), false);
});

test('security: two states differ (random nonce) but both verify', () => {
  const a = oauth.createState();
  const b = oauth.createState();
  assert.notEqual(a, b);
  assert.equal(oauth.verifyState(a), true);
  assert.equal(oauth.verifyState(b), true);
});

test('security: buildAuthUrl always includes a verifiable state', () => {
  const url = new URL(oauth.buildAuthUrl({ clientId: 'cid.apps.googleusercontent.com', redirectUri: 'http://localhost:4312/auth/youtube/callback' }));
  const state = url.searchParams.get('state');
  assert.ok(state, 'a state is present');
  assert.equal(oauth.verifyState(state), true);
  // an explicit state is honoured (so the server can bind it to a cookie)
  const fixed = oauth.createState();
  const url2 = new URL(oauth.buildAuthUrl({ clientId: 'cid.apps.googleusercontent.com', state: fixed }));
  assert.equal(url2.searchParams.get('state'), fixed);
});

// ---- 3. Host / Origin validation ------------------------------------------------------------

test('security: requestAllowed accepts loopback hosts (with or without port, IPv4/IPv6/name)', () => {
  for (const host of ['127.0.0.1:4312', 'localhost:4312', 'localhost', '[::1]:4312', '127.0.0.1']) {
    assert.equal(server.requestAllowed({ host }), true, host);
  }
});

test('security: requestAllowed rejects non-loopback or missing Host (DNS rebinding)', () => {
  for (const host of ['evil.com:4312', 'example.org', '10.0.0.5:4312', '', undefined]) {
    assert.equal(server.requestAllowed({ host }), false, String(host));
  }
  assert.equal(server.requestAllowed({}), false, 'no headers at all is rejected');
});

test('security: requestAllowed blocks cross-origin requests but allows same-origin', () => {
  assert.equal(server.requestAllowed({ host: '127.0.0.1:4312', origin: 'http://127.0.0.1:4312' }), true);
  assert.equal(server.requestAllowed({ host: '127.0.0.1:4312', origin: 'http://localhost:4312' }), true);
  assert.equal(server.requestAllowed({ host: '127.0.0.1:4312' }), true, 'a missing Origin is a same-origin/non-CORS request');
  assert.equal(server.requestAllowed({ host: '127.0.0.1:4312', origin: 'http://evil.com' }), false);
  assert.equal(server.requestAllowed({ host: '127.0.0.1:4312', origin: 'null' }), false);
  assert.equal(server.requestAllowed({ host: '127.0.0.1:4312', origin: 'file:///etc/passwd' }), false);
});

test('security: parseCookies reads the state cookie', () => {
  const cookies = server.parseCookies({ headers: { cookie: 'a=1; yt_oauth_state=abc.def.ghi; b=2' } });
  assert.equal(cookies.a, '1');
  assert.equal(cookies.b, '2');
  assert.equal(cookies.yt_oauth_state, 'abc.def.ghi');
  assert.deepEqual(server.parseCookies({ headers: {} }), {});
});

test('security: guard checks loopback binds, rebinding, cross-origin and unsafe writes', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.0.5']) assert.equal(isLoopbackBind(h), true, h);
  for (const h of ['0.0.0.0', '192.168.1.5', '::', 'example.com']) assert.equal(isLoopbackBind(h), false, h);

  const g = createGuard({ bindHost: '127.0.0.1' });
  const run = (method, pathname, headers) => g.check({ method, headers }, new URL(`http://localhost${pathname}`));
  assert.equal(run('GET', '/api/state', { host: '127.0.0.1:4312' }).ok, true);
  assert.equal(run('GET', '/api/state', { host: 'localhost:4312', origin: 'http://localhost:4312' }).ok, true);
  assert.equal(run('GET', '/api/state', { host: 'evil.example:4312' }).status, 403);
  assert.equal(run('POST', '/api/config', { host: '127.0.0.1:4312', origin: 'http://evil.example', 'content-type': 'application/json', 'content-length': '2' }).status, 403);
  assert.equal(run('POST', '/api/config', { host: '127.0.0.1:4312', 'content-type': 'text/plain', 'content-length': '2' }).status, 415);
  assert.equal(run('POST', '/api/config', { host: '127.0.0.1:4312', 'content-type': 'application/json', 'content-length': '2' }).ok, true);
  assert.equal(run('POST', '/api/upload', { host: '127.0.0.1:4312', 'content-type': 'image/png', 'content-length': '2' }).status, 415);
  assert.equal(run('POST', '/api/upload', { host: '127.0.0.1:4312', 'content-type': 'application/octet-stream', 'content-length': '2' }).ok, true);
});

test('security: guard requires a token for non-loopback binds', () => {
  const g = createGuard({ bindHost: '0.0.0.0' });
  const run = (pathname, headers = {}) => g.check({ method: 'GET', headers }, new URL(`http://localhost${pathname}`));
  assert.equal(g.tokenRequired, true);
  assert.equal(run('/', { host: '192.168.1.20:4312' }).status, 401);
  assert.equal(run('/api/state', { host: '192.168.1.20:4312', authorization: `Bearer ${g.token}` }).ok, true);
  assert.equal(run('/api/state', { host: '192.168.1.20:4312', cookie: `studio_token=${encodeURIComponent(g.token)}` }).ok, true);
  const first = run(`/?token=${g.token}`, { host: '192.168.1.20:4312' });
  assert.equal(first.ok, true);
  assert.match(first.setCookie, /studio_token=.*HttpOnly.*SameSite=Strict/);
});

test('security: child commands do not inherit secrets unless explicitly allowed', () => {
  const base = {
    PATH: '/bin', HOME: '/home/test', CUSTOM_VAR: 'ok',
    OPENAI_API_KEY: 'sk-test', DB_PASSWORD: 'pw', AWS_ACCESS_KEY_ID: 'id', AGENT_STUDIO_TOKEN: 'studio', CUSTOM_SECRET_NAME: 's',
  };
  const filtered = childEnv({}, base);
  assert.equal(filtered.PATH, '/bin');
  assert.equal(filtered.HOME, '/home/test');
  assert.equal(filtered.CUSTOM_VAR, 'ok');
  for (const key of ['OPENAI_API_KEY', 'DB_PASSWORD', 'AWS_ACCESS_KEY_ID', 'AGENT_STUDIO_TOKEN', 'CUSTOM_SECRET_NAME']) assert.ok(!(key in filtered), key);

  const allowed = childEnv({ bashEnv: { allow: ['OPENAI_API_KEY'] } }, base);
  assert.equal(allowed.OPENAI_API_KEY, 'sk-test');
  assert.ok(!('DB_PASSWORD' in allowed));
  assert.deepEqual(childEnv({ bashEnv: { inherit: true } }, base), base);
});
