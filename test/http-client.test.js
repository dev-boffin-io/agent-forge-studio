'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');

const context = setup();
const tools = require('../lib/tools');
const httpClient = require('../lib/http-client');

const BINARY = Buffer.from([0, 1, 2, 253, 254, 255]);

test('http_request', async (t) => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/redirect') { res.writeHead(302, { Location: '/json' }); return res.end(); }
      if (req.url === '/text') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('x'.repeat(5000)); }
      if (req.url === '/binary') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(BINARY); }
      if (req.url === '/slow') return setTimeout(() => res.end('late'), 3000);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization || null, ctype: req.headers['content-type'] || null, got: raw ? JSON.parse(raw) : null, data: { items: [{ id: 1, n: 'a' }, { id: 2, n: 'b' }], total: 2 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = context.cfg.loadConfig();
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });

  const mkCtx = (opts = {}) => ({
    agent: { name: 'build' },
    config: {
      ...base,
      http: { ...(base.http || {}), allowPrivate: [`127.0.0.1:${port}`], ...(opts.http || {}) },
      permission: { ...(base.permission || {}), ...(opts.permission || {}) },
    },
    session: { id: 'http-' + Math.random(), messages: [], journal: [], turn: 0 },
    root: { journal: [], turn: 0 },
    inherited: [],
    emit: () => {},
    askPermission: opts.askPermission || (async () => 'once'),
    askUser: async () => '',
    signal: opts.signal,
  });
  const call = (args, opts) => tools.executeTool('http_request', args, mkCtx(opts));
  const url = (p = '/json') => `http://127.0.0.1:${port}${p}`;

  await t.test('GET returns compact JSON, pick filters it, headers are reduced', async () => {
    const r = await call({ url: url() });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/json');
    assert.equal(JSON.parse(r.body).data.total, 2);
    const p = await call({ url: url(), pick: ['data.items[*].id', 'data.total', 'nothing.here'] });
    assert.deepEqual(p.json['data.items[*].id'], [1, 2]);
    assert.equal(p.json['data.total'], 2);
    assert.equal(p.json['nothing.here'], undefined);
  });

  await t.test('POST json sets the content type; redirects are not followed; big bodies are truncated', async () => {
    const r = await call({ method: 'POST', url: url('/x'), json: { a: 1 } });
    const body = JSON.parse(r.body);
    assert.equal(body.method, 'POST');
    assert.match(body.ctype, /application\/json/);
    assert.deepEqual(body.got, { a: 1 });
    const raw = await call({ method: 'POST', url: url('/x'), body: '{"raw":true}' });
    assert.match(JSON.parse(raw.body).ctype, /text\/plain/);
    assert.deepEqual(JSON.parse(raw.body).got, { raw: true });
    const red = await call({ url: url('/redirect') });
    assert.equal(red.status, 302);
    assert.equal(red.headers.location, '/json');
    assert.match(red.note, /not followed/);
    const big = await call({ url: url('/text'), max_bytes: 1000 });
    assert.equal(big.body.length, 1000);
    assert.match(big.truncated, /4000 more/);
  });

  await t.test('request details are viewable and env-backed header values stay redacted', async () => {
    process.env.STUDIO_TEST_VIEW_TOKEN = 'hidden-token';
    try {
      const r = await call({
        method: 'POST',
        url: url('/x'),
        headers: { 'X-Secret': 'Bearer {{env:STUDIO_TEST_VIEW_TOKEN}}' },
        json: { a: 1 },
        include_request: true,
      }, { http: { allowEnv: ['STUDIO_TEST_VIEW_TOKEN'] } });
      assert.equal(r.request.method, 'POST');
      assert.equal(r.request.url, url('/x'));
      assert.equal(r.request.body, '{"a":1}');
      assert.match(r.request.headers['X-Secret'], /redacted:STUDIO_TEST_VIEW_TOKEN/);
      assert.ok(!JSON.stringify(r).includes('{{env'));
    } finally {
      delete process.env.STUDIO_TEST_VIEW_TOKEN;
    }
  });

  await t.test('full_body returns the complete response and include_headers exposes all headers', async () => {
    const r = await call({ url: url('/text'), max_bytes: 1000, full_body: true, include_headers: true }, { http: { maxBytes: 10000 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 5000);
    assert.equal(r.truncated, undefined);
    assert.ok(r.headers['content-type']);
  });

  await t.test('supports OPTIONS and opt-in redirects with the same safety checks', async () => {
    const opt = await call({ method: 'OPTIONS', url: url('/x') });
    assert.equal(JSON.parse(opt.body).method, 'OPTIONS');
    const red = await call({ url: url('/redirect'), follow_redirects: true });
    assert.equal(red.status, 200);
    assert.equal(red.redirects[0].status, 302);
    assert.match(red.redirects[0].to, /\/json$/);
    assert.equal(JSON.parse(red.body).method, 'GET');
  });

  await t.test('binary responses can be returned as base64 or saved inside the workspace', async () => {
    const b = await call({ url: url('/binary'), as_base64: true });
    assert.equal(b.body_base64, BINARY.toString('base64'));
    const dest = 'downloads/bytes.bin';
    const s = await call({ url: url('/binary'), save_to: dest });
    assert.deepEqual(fs.readFileSync(path.join(context.dir, dest)), BINARY);
    assert.equal(s.saved.bytes, BINARY.length);
    await assert.rejects(() => call({ url: url('/binary'), save_to: '../escape.bin' }), /escapes the working directory/);
  });

  await t.test('secrets come from allowEnv only and never from the model', async () => {
    process.env.STUDIO_TEST_TOKEN = 's3cret';
    try {
      const opts = { http: { allowEnv: ['STUDIO_TEST_TOKEN'] } };
      const ok = await call({ url: url(), headers: { Authorization: 'Bearer {{env:STUDIO_TEST_TOKEN}}' } }, opts);
      assert.equal(JSON.parse(ok.body).auth, 'Bearer s3cret');
      assert.ok(!JSON.stringify(ok).includes('{{env'));
      await assert.rejects(() => call({ url: url(), headers: { X: '{{env:STUDIO_TEST_OTHER}}' } }, opts), /not listed in config\.http\.allowEnv/);
    } finally {
      delete process.env.STUDIO_TEST_TOKEN;
    }
    await assert.rejects(() => call({ url: `http://u:p@127.0.0.1:${port}/json` }), /credentials inside the URL/);
  });

  await t.test('private addresses need approval unless allowlisted; allowHosts restricts public hosts; bad input is refused', async () => {
    const privateOpts = { http: { allowPrivate: [] }, permission: { http_request: 'allow' }, askPermission: async () => 'reject' };
    await assert.rejects(() => call({ url: url() }, privateOpts), /need approval/);
    const asked = [];
    const r = await call({ url: url() }, {
      http: { allowPrivate: [] },
      permission: { http_request: 'allow' },
      askPermission: async (q) => { asked.push(q); return 'once'; },
    });
    assert.equal(r.status, 200);
    assert.ok(asked.some((q) => q.category === 'webfetch_private'));
    await assert.rejects(() => call({ url: 'http://169.254.169.254/latest/meta-data' }, privateOpts), /need approval/);
    await assert.rejects(() => call({ url: 'https://evil.example.org/x' }, { http: { allowHosts: ['api.example.com', '*.github.com'], allowPrivate: [] }, permission: { http_request: 'allow' } }), /not in config\.http\.allowHosts/);
    await assert.rejects(() => call({ url: 'file:///etc/passwd' }), /only http and https/);
    await assert.rejects(() => call({ url: 'not a url' }), /not a valid absolute URL/);
    await assert.rejects(() => call({ url: url('/x'), method: 'TRACE' }), /method must be/);
  });

  await t.test('timeout is reported clearly', async () => {
    await assert.rejects(() => call({ url: url('/slow'), timeout_seconds: 1 }), /timed out after 1s/);
  });

  await t.test('helper functions (private IP detection, host patterns, JSON paths)', () => {
    const { isPrivateIp, hostMatches, getPath } = httpClient.__test;
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.equal(isPrivateIp(ip), true, ip);
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateIp(ip), false, ip);
    assert.equal(hostMatches('api.github.com', ['*.github.com']), true);
    assert.equal(hostMatches('github.com', ['*.github.com']), true);
    assert.equal(hostMatches('evilgithub.com', ['*.github.com']), false);
    assert.deepEqual(getPath({ a: [{ b: 1 }, { b: 2 }] }, 'a[*].b'), [1, 2]);
    assert.equal(getPath({ a: [{ b: 1 }, { b: 2 }] }, 'a[1].b'), 2);
  });
});
