'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { setup } = require('./helpers');
const { dir } = setup(); // sets the workspace before lib/* load

const tools = require('../lib/tools');
const { buildBlenderPayload } = require('../lib/platform-tools.js');

function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, statusText: 'x', headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
}
async function withMockFetch(handler, fn) {
  const real = global.fetch;
  global.fetch = async (url, opts = {}) => handler(url, opts);
  try { await fn(); } finally { global.fetch = real; }
}
const SCENE = { objects: [{ type: 'sphere', color: '#f00' }], camera: { location: [5, -5, 3], lookAt: [0, 0, 1] } };

test('blender tools are registered with the right categories', () => {
  for (const [name, cat] of [['blender_render', 'bash'], ['blender_start', 'bash'], ['blender_status', 'read'], ['blender_info', 'read']]) {
    const t = tools.byName.get(name);
    assert.ok(t, name + ' missing');
    assert.equal(t.category, cat, name);
  }
  assert.match(tools.byName.get('blender_render').description, /layer_render/);
  assert.match(tools.byName.get('blender_render').description, /GPU/);
});

test('blender worker URL and timeout settings', () => {
  assert.equal(tools.workerUrl({}, 'blender'), 'http://127.0.0.1:8105');
  assert.equal(tools.workerUrl({ workers: { blender: 'http://gpu-box:8105/' } }, 'blender'), 'http://gpu-box:8105');
  assert.equal(tools.workerUrl({ blenderWorkerUrl: 'http://x:1' }, 'blender'), 'http://x:1');
  assert.equal(tools.workerTimeoutMs({}, 'blender'), 4 * 3600 * 1000);
  assert.equal(tools.workerTimeoutMs({ blenderTimeoutMs: 90000 }, 'blender'), 90000);
  assert.equal(tools.workerUrl({}, 'graphics'), 'http://127.0.0.1:8104');   // others unchanged
});

test('buildBlenderPayload validates the source and format', () => {
  for (const args of [{}, { scene: SCENE, script: 'x=1' }, { script: 'a', scriptFile: 'b.py' }, { scene: SCENE, format: 'avi' }]) {
    assert.throws(() => buildBlenderPayload(args), /scene|script|format|give one/i, JSON.stringify(args));
  }
});

test('blender_render resolves workspace paths, defaults into blender/, and returns relative results', async () => {
  fs.writeFileSync(path.join(dir, 'tree.glb'), 'x');
  fs.writeFileSync(path.join(dir, 'vo.mp3'), 'x');
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') {
      assert.ok(u.startsWith('http://127.0.0.1:8105/'), u);
      const body = JSON.parse(opts.body);
      assert.equal(body.scene.objects[1].file, path.join(dir, 'tree.glb'));
      assert.equal(body.audio, path.join(dir, 'vo.mp3'));
      assert.equal(body.out.startsWith(path.join(dir, 'blender', 'forest-')), true, body.out);
      assert.equal(path.extname(body.out), '.mp4');
      assert.equal(body.format, 'mp4');
      assert.equal(body.duration, 4);
      assert.equal(body.budgetMinutes, 10);
      assert.equal(body.mode, undefined);
      return jsonResponse({ jobId: 'b-1', status: 'queued' });
    }
    assert.ok(u.endsWith('/jobs/b-1'), u);
    return jsonResponse({ jobId: 'b-1', status: 'succeeded', result: { out: path.join(dir, 'blender/forest.mp4'), blend: path.join(dir, 'blender/forest.blend'), device: 'CPU', samples: 12, frames: 96 } });
  }, async () => {
    const scene = { ...SCENE, objects: [...SCENE.objects, { type: 'import', file: 'tree.glb' }] };
    const res = await tools.executeTool('blender_render', JSON.stringify({ scene, name: 'forest', duration: 4, budgetMinutes: 10, audio: 'vo.mp3' }), { cfg: {} });
    assert.equal(res.error, false, res.content);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.out, path.join('blender', 'forest.mp4'));
    assert.equal(parsed.blend, path.join('blender', 'forest.blend'));
    assert.equal(parsed.device, 'CPU');
  });
});

test('still formats set mode=still and png-seq gets a folder', () => {
  const still = buildBlenderPayload({ scene: SCENE, out: 'a/b.png' });
  assert.equal(still.mode, 'still');
  assert.equal(still.format, 'png');
  const seq = buildBlenderPayload({ scene: SCENE, format: 'png-seq', name: 'x' });
  assert.equal(path.extname(seq.out), '');
});

test('blender_start / blender_status (incl. cancel) / blender_info talk to the worker', async () => {
  const seen = [];
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    seen.push((opts.method || 'GET') + ' ' + u.replace('http://127.0.0.1:8105', ''));
    if (u.endsWith('/jobs')) return jsonResponse({ jobId: 'b-2', status: 'queued' });
    if (u.endsWith('/cancel')) return jsonResponse({ jobId: 'b-2', status: 'running', detail: 'cancelling…' });
    if (u.includes('/health')) return jsonResponse({ ok: true, version: '4.2.0', devices: { gpu: false, backends: {} } });
    return jsonResponse({ jobId: 'b-2', status: 'running', progress: 0.4, stage: 'rendering', detail: 'frame 3/10' });
  }, async () => {
    const started = JSON.parse((await tools.executeTool('blender_start', JSON.stringify({ scene: SCENE }), { cfg: {} })).content);
    assert.equal(started.jobId, 'b-2');
    const polled = JSON.parse((await tools.executeTool('blender_status', JSON.stringify({ jobId: 'b-2' }), { cfg: {} })).content);
    assert.equal(polled.detail, 'frame 3/10');
    await tools.executeTool('blender_status', JSON.stringify({ jobId: 'b-2', cancel: true }), { cfg: {} });
    const info = JSON.parse((await tools.executeTool('blender_info', '{}', { cfg: {} })).content);
    assert.equal(info.devices.gpu, false);
  });
  assert.deepEqual(seen, ['POST /jobs', 'GET /jobs/b-2', 'POST /jobs/b-2/cancel', 'GET /health?probe=1']);
});

test('a missing worker surfaces as a readable tool error', async () => {
  await withMockFetch(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8105'); }, async () => {
    const res = await tools.executeTool('blender_render', JSON.stringify({ scene: SCENE }), { cfg: {} });
    assert.equal(res.error, true);
    assert.match(res.content, /8105|blender/i);
  });
});
