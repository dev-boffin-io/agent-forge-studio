'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');
const { dir } = setup();

const { TOOLS, byName } = require('../lib/platform-tools.js');

function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, statusText: 'x', headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
}

async function withMockFetch(handler, fn) {
  const real = global.fetch;
  global.fetch = async (url, opts = {}) => handler(url, opts);
  try { await fn(); } finally { global.fetch = real; }
}

const SCENE = { duration: 2, background: { preset: 'attic' }, objects: [{ id: 'cat', x: 1000, y: 940, svg: "<ellipse cx='0' cy='-30' rx='40' ry='24'/>" }] };

test('scene_render is registered, accepts scene or sceneFile, and points text to layer_render', () => {
  const t = byName.get('scene_render');
  assert.ok(t, 'scene_render missing');
  assert.ok(TOOLS.includes(t));
  assert.equal(t.parameters.properties.scene.type, 'object');
  assert.equal(t.parameters.properties.sceneFile.type, 'string');
  assert.equal(t.parameters.required, undefined);
  assert.match(t.description, /layer_render/);
  assert.match(t.parameters.properties.sceneFile.description, /workspace-relative/i);
  assert.equal(t.category, 'bash');
});

test('scene_render rejects a missing scene before touching the worker', async () => {
  await assert.rejects(() => byName.get('scene_render').exec({}, { cfg: {} }), /scene or sceneFile is required/);
});

test('scene_render loads a large scene from a workspace JSON file', async () => {
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify(SCENE));
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      assert.equal(body.scene.objects[0].id, 'cat');
      assert.equal(body.scene.duration, 2);
      assert.equal(body.format, 'mp4');
      assert.ok(body.out.startsWith(path.join(dir, 'graphics', 'shot-')));
      return jsonResponse({ jobId: 'g-1', status: 'queued' });
    }
    return jsonResponse({ jobId: 'g-1', status: 'succeeded', result: { out: path.join(dir, 'graphics/shot.mp4'), format: 'mp4' } });
  }, async () => {
    const res = await byName.get('scene_render').exec({ sceneFile: 'scene.json', name: 'shot', format: 'mp4' }, { cfg: {} });
    assert.equal(res.out, path.join('graphics', 'shot.mp4'));
  });
});
