'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const http = require('node:http');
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

test('project API: ghost suggestions and project-scoped sessions', async (t) => {
  const { child, port } = await startServer();
  t.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;

  const created = await json(base + '/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'suggest-demo', name: 'Suggest demo' }),
  });
  assert.equal(created.status, 201);

  const suggested = await json(base + '/api/projects/suggest-demo/suggest', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'video', file: 'clips/a.mp4', in: 0, out: 2 }] }),
  });
  assert.equal(suggested.status, 201);
  assert.equal(suggested.body.project.clips.length, 0);
  assert.equal(suggested.body.project.suggestions.length, 1);
  const sid = suggested.body.project.suggestions[0].id;
  assert.equal(suggested.body.project.suggestions[0].preview.clips.length, 1);

  const stale = await json(base + '/api/projects/suggest-demo/suggest', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'video', file: 'clips/a.mp4', in: 0, out: 2 }] }),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.project.revision, 2);

  const accepted = await json(base + '/api/projects/suggest-demo/suggestions/' + sid + '/accept', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.project.revision, 3);
  assert.equal(accepted.body.project.clips.length, 1);
  assert.equal(accepted.body.project.suggestions.length, 0);

  const missing = await json(base + '/api/projects/suggest-demo/suggestions/missing/reject', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(missing.status, 404);

  const session = await json(base + '/api/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'suggest-demo', agent: 'build', model: 'fake' }),
  });
  assert.equal(session.status, 201);
  assert.equal(session.body.projectId, 'suggest-demo');
  const listed = await json(base + '/api/sessions?projectId=suggest-demo');
  assert.deepEqual(listed.body.sessions.map((s) => s.id), [session.body.id]);
  const other = await json(base + '/api/sessions?projectId=no-such-project');
  assert.deepEqual(other.body.sessions, []);
  const badSession = await json(base + '/api/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'no-such-project' }),
  });
  assert.equal(badSession.status, 404);
  const badChat = await json(base + '/api/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello', projectId: 'no-such-project' }),
  });
  assert.equal(badChat.status, 404);
});


test('project API: render jobs start, report progress and list exports', async (t) => {
  fs.mkdirSync(path.join(ctx.dir, 'clips'), { recursive: true });
  fs.writeFileSync(path.join(ctx.dir, 'clips', 'render.mp4'), 'video');
  let seen = null;
  const fake = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && req.url === '/project/jobs') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seen = JSON.parse(raw);
        fs.writeFileSync(seen.out, 'fake mp4');
        send(202, { jobId: 'job1', status: 'queued', progress: 0 });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/jobs/job1') {
      return send(200, { jobId: 'job1', status: 'succeeded', progress: 1, stage: 'done', detail: 'ok', result: { video: seen.out, duration: 2 } });
    }
    if (req.method === 'POST' && req.url === '/jobs/job1/cancel') {
      return send(200, { jobId: 'job1', status: 'failed', error: 'cancelled' });
    }
    return send(404, { detail: 'not found' });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => fake.close());
  const workerUrl = `http://127.0.0.1:${fake.address().port}`;
  fs.writeFileSync(path.join(ctx.home, 'config.json'), JSON.stringify({ workers: { render: workerUrl } }));

  const { child, port } = await startServer();
  t.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;

  const created = await json(base + '/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'render-demo', name: 'Render demo' }),
  });
  assert.equal(created.status, 201);

  const empty = await json(base + '/api/projects/render-demo/render', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resolution: 360 }),
  });
  assert.equal(empty.status, 400);

  const edited = await json(base + '/api/projects/render-demo/ops', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'video', file: 'clips/render.mp4', start: 0, in: 0, out: 2 }] }),
  });
  assert.equal(edited.status, 200);

  const started = await json(base + '/api/projects/render-demo/render', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resolution: 360 }),
  });
  assert.equal(started.status, 202);
  assert.equal(started.body.jobId, 'job1');
  assert.equal(started.body.resolution, 360);
  assert.match(started.body.file, /^projects\/render-demo\/renders\/export-r2-/);
  assert.ok(seen.project.clips[0].file.startsWith(ctx.dir));
  assert.equal(seen.project.clips[0].file, path.join(ctx.dir, 'clips', 'render.mp4'));

  const status = await json(base + '/api/projects/render-demo/render/job1');
  assert.equal(status.status, 200);
  assert.equal(status.body.status, 'succeeded');
  assert.equal(status.body.file, started.body.file);
  assert.equal(status.body.name, started.body.name);

  const list = await json(base + '/api/projects/render-demo/renders');
  assert.equal(list.body.renders.length, 1);
  assert.equal(list.body.renders[0].name, started.body.name);
  const missingList = await json(base + '/api/projects/no-such-project/renders');
  assert.equal(missingList.status, 404);
  const missingFile = await json(base + '/api/projects/no-such-project/renders/missing.mp4');
  assert.equal(missingFile.status, 404);
  const served = await fetch(base + '/api/projects/render-demo/renders/' + encodeURIComponent(started.body.name));
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'video/mp4');
  assert.equal(await served.text(), 'fake mp4');
  const badName = await json(base + '/api/projects/render-demo/renders/..%2Fescape.mp4');
  assert.ok([400, 404].includes(badName.status));
  const cancelled = await json(base + '/api/projects/render-demo/render/job1/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'failed');
});
