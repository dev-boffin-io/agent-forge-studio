'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOOLS, byName } = require('../lib/platform-tools.js');

test('scene_render is registered, requires a scene, and points text to layer_render', () => {
  const t = byName.get('scene_render');
  assert.ok(t, 'scene_render missing');
  assert.ok(TOOLS.includes(t));
  assert.deepEqual(t.parameters.required, ['scene']);
  assert.match(t.description, /layer_render/);
  assert.equal(t.category, 'bash');
});

test('scene_render rejects a missing scene before touching the worker', async () => {
  await assert.rejects(() => byName.get('scene_render').exec({}, { cfg: {} }), /scene is required/);
});
