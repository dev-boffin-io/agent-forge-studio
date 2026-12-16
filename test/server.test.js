'use strict';
// End-to-end smoke test: actually boot server.js and talk to its HTTP API.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setup } = require('./helpers');

const ctx = setup();
const ROOT = path.join(__dirname, '..');

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port', '0', '--dir', ctx.dir], {
      env: { ...process.env, OLLAMA_STUDIO_HOME: ctx.home, OLLAMA_STUDIO_CONFIG: require('node:path').join(ctx.home, 'config.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('server did not start in time:\n' + out)); }, 20000);
    const onData = (d) => {
      out += d.toString();
      const m = out.match(/url: http:\/\/[^:]+:(\d+)/);
      if (m) { clearTimeout(timer); resolve({ child, port: Number(m[1]) }); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited early (${code}):\n${out}`)); });
  });
}

test('server boots, serves the UI and answers the HTTP API', async (t) => {
  const { child, port } = await startServer();
  t.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;

  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.workDir, fs.realpathSync(ctx.dir));
  assert.ok(Array.isArray(state.agents));
  assert.ok(state.agents.some((a) => a.name === 'build'));
  assert.ok(state.subagents.some((a) => a.name === 'general'));

  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const html = await page.text();
  assert.ok(html.includes('<html'));
  assert.match(html, /id="terminalTopBtn"/);
  assert.match(html, /id="sTerminal"/);
  assert.match(html, /id="sPexelsApiKey"/);
  assert.match(html, /id="sPixabayApiKey"/);

  const config = await (await fetch(base + '/api/config')).json();
  assert.ok(config.endpoint);

  const workersRes = await fetch(base + '/api/workers');
  assert.equal(workersRes.status, 200);
  const workers = await workersRes.json();
  assert.deepEqual(workers.workers.map((w) => w.name), ['tts', 'render', 'captions', 'graphics', 'blender', 'desktop']);
  assert.equal((await fetch(base + '/api/workers/nope/start', { method: 'POST' })).status, 404);

  const sessionsRes = await fetch(base + '/api/sessions');
  assert.equal(sessionsRes.status, 200);
  const list = await sessionsRes.json();
  assert.ok(Array.isArray(list.sessions));

  const missing = await fetch(base + '/api/nope');
  assert.ok([400, 404].includes(missing.status), `unexpected status ${missing.status}`);
});

test('GET session returns summarised-away messages as `history` so the chat can keep showing them', async (t) => {
  const sessions = require('../lib/sessions');
  const s = await sessions.create({ agent: 'build', model: 'x', title: 't' });
  await sessions.archiveAppend(s.id, [{ role: 'user', content: 'old question' }, { role: 'tool', tool_call_id: 'c', content: 'x'.repeat(30000) }], 0);
  s.archived = 2;
  s.messages = [{ role: 'user', summary: true, content: 'Summary of the earlier conversation:\nS' }, { role: 'assistant', summary: true, content: 'ok' }];
  await sessions.save(s);
  const { child, port } = await startServer();
  t.after(() => child.kill('SIGKILL'));
  const got = await (await fetch(`http://127.0.0.1:${port}/api/sessions/${s.id}`)).json();
  assert.equal(got.history.length, 2);
  assert.equal(got.history[0].content, 'old question');
  assert.ok(got.history[1].content.length < 21000);
  assert.equal(got.messages.length, 2);
});

test('server adds hardening headers to responses', async (t) => {
  const { child, port } = await startServer();
  t.after(() => child.kill('SIGKILL'));
  const res = await fetch(`http://127.0.0.1:${port}/api/state`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'");
});
