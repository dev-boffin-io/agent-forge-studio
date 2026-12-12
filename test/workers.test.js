'use strict';
// The Workers tab manager: a fake afs-workers launcher proves start/stop/status/logs/always-on without touching real workers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { setup } = require('./helpers');

const ctx = setup();
const workers = require('../lib/workers');

const FAKE = `#!/usr/bin/env node
const http = require('node:http');
const args = process.argv.slice(2);
const i = args.indexOf('--port');
const port = Number(i >= 0 ? args[i + 1] : 0);
const host = args[args.indexOf('--host') + 1] || '127.0.0.1';
console.log('fake worker ready ' + host + ':' + port);
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true })); return; }
  res.statusCode = 404; res.end();
});
server.listen(port, host);
const bye = () => server.close(() => process.exit(0));
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

async function until(fn, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('worker manager starts, logs, stops and persists always-on', { skip: process.platform === 'win32', timeout: 20000 }, async (t) => {
  const port = await freePort();
  const bin = path.join(ctx.home, 'fake-afs-workers');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  fs.writeFileSync(ctx.cfg.CONFIG_PATH, JSON.stringify({ workers: { tts: `http://127.0.0.1:${port}` } }));
  process.env.AFS_WORKERS_BIN = bin;
  t.after(() => workers.killAllSync());

  const before = await workers.status('tts');
  assert.equal(before.state, 'stopped');
  assert.equal(before.running, false);
  assert.equal(before.managed, false);
  assert.equal(before.alwaysOn, false);
  assert.match((await workers.list()).launcher, /fake-afs-workers/);

  await workers.start('tts');
  const running = await until(async () => { const s = await workers.status('tts'); return s.running ? s : null; });
  assert.equal(running.state, 'running');
  assert.equal(running.managed, true);
  assert.ok(running.pid > 0);
  await until(() => workers.logs('tts').some((line) => line.includes('fake worker ready')));

  workers.setAlwaysOn('tts', true);
  assert.equal((await workers.status('tts')).alwaysOn, true);
  const flags = JSON.parse(fs.readFileSync(path.join(ctx.cfg.studioRoot(), 'workers.json'), 'utf8'));
  assert.equal(flags.alwaysOn.tts, true);

  await workers.stop('tts');
  const stopped = await until(async () => { const s = await workers.status('tts'); return s.state === 'stopped' ? s : null; });
  assert.equal(stopped.running, false);
  assert.equal(stopped.managed, false);

  workers.setAlwaysOn('tts', false);
  assert.equal((await workers.status('tts')).alwaysOn, false);
  assert.throws(() => workers.setAlwaysOn('nope', true), /unknown worker/);
});
