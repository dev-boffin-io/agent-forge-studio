'use strict';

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
      env: { ...process.env, OLLAMA_STUDIO_HOME: ctx.home },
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

const json = (url, options) => fetch(url, options).then(async (r) => ({ status: r.status, body: await r.json() }));

test('project API: create, edit, conflict, history, undo and SSE', async (t) => {
  fs.mkdirSync(path.join(ctx.dir, 'clips'), { recursive: true });
  fs.writeFileSync(path.join(ctx.dir, 'clips', 'a.mp4'), 'video');
  const { child, port } = await startServer();
  t.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;

  const empty = await json(base + '/api/projects');
  assert.deepEqual(empty.body.projects, []);

  const created = await json(base + '/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'demo', name: 'Demo' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.project.revision, 1);
  assert.equal(created.body.project.tracks.length, 6);

  const badMedia = await json(base + '/api/projects/demo/proxy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file: 'clips/nope.mp4' }),
  });
  assert.equal(badMedia.status, 404);
  const escapedMedia = await json(base + '/api/projects/demo/thumbs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file: '../outside.mp4' }),
  });
  assert.equal(escapedMedia.status, 400);

  const imported = await json(base + '/api/projects/demo/assets/import', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'clips/a.mp4', as: 'intro.mp4' }),
  });
  assert.equal(imported.status, 201);
  assert.equal(imported.body.asset.file, 'projects/demo/assets/intro.mp4');
  const projectAssets = await json(base + '/api/projects/demo/assets');
  assert.deepEqual(projectAssets.body.assets.map((a) => a.name), ['intro.mp4']);
  const shared = await json(base + '/api/assets/import', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'clips/a.mp4' }),
  });
  assert.equal(shared.body.asset.file, 'assets/library/a.mp4');
  const library = await json(base + '/api/assets');
  assert.deepEqual(library.body.assets.map((a) => a.file), ['assets/library/a.mp4']);

  const events = await fetch(base + '/api/projects/demo/events');
  assert.equal(events.status, 200);
  assert.equal(events.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = events.body.getReader();
  const decoder = new TextDecoder();
  let streamed = '';
  const readUntil = async (needle) => {
    while (!streamed.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      streamed += decoder.decode(value, { stream: true });
    }
  };
  await readUntil('"type":"ready"');

  const edited = await json(base + '/api/projects/demo/ops', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, author: 'agent', ops: [{ op: 'add_clip', trackId: 'video', file: 'clips/a.mp4', start: 0, in: 0, out: 4 }] }),
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.project.revision, 2);
  assert.equal(edited.body.project.clips[0].id, 'c1');
  await readUntil('"action":"ops"');
  assert.match(streamed, /"author":"agent"/);

  const conflict = await json(base + '/api/projects/demo/ops', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'conflict');
  assert.equal(conflict.body.project.revision, 2);

  const missingBase = await json(base + '/api/projects/demo/ops', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] }),
  });
  assert.equal(missingBase.status, 400);

  const got = await json(base + '/api/projects/demo');
  assert.equal(got.body.project.clips.length, 1);
  const hist = await json(base + '/api/projects/demo/history');
  assert.equal(hist.body.history.length, 1);
  assert.equal(hist.body.history[0].author, 'agent');

  const undone = await json(base + '/api/projects/demo/undo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(undone.body.project.revision, 3);
  assert.equal(undone.body.project.clips.length, 0);
  const redone = await json(base + '/api/projects/demo/redo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(redone.body.project.clips.length, 1);
  const reverted = await json(base + '/api/projects/demo/revert', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1 }) });
  assert.equal(reverted.body.project.clips.length, 0);

  const bad = await json(base + '/api/projects/missing');
  assert.equal(bad.status, 404);

  await reader.cancel();
});
