'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');

const { dir } = setup();
const project = require('../lib/project');
const assets = require('../lib/project-assets');

function file(name, body = name) {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  return name;
}

test.before(() => {
  fs.rmSync(path.join(dir, 'projects'), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'assets'), { recursive: true, force: true });
  project.create({ id: 'demo', name: 'Demo' });
});

test('assets: import into a project copies and reports workspace paths', () => {
  file('footage/a.mp4', 'video');
  const got = assets.importAsset({ projectId: 'demo', source: 'footage/a.mp4' });
  assert.equal(got.file, 'projects/demo/assets/a.mp4');
  assert.equal(got.kind, 'video');
  assert.equal(got.library, false);
  assert.equal(fs.readFileSync(path.join(dir, got.file), 'utf8'), 'video');
  assert.deepEqual(assets.listAssets({ projectId: 'demo' }).map((a) => [a.name, a.kind]), [['a.mp4', 'video']]);
});

test('assets: a name collision gets a suffix, overwrite replaces, `as` cannot escape', () => {
  file('footage/a.mp4', 'second');
  const dup = assets.importAsset({ projectId: 'demo', source: 'footage/a.mp4' });
  assert.equal(dup.file, 'projects/demo/assets/a-2.mp4');
  const replaced = assets.importAsset({ projectId: 'demo', source: 'footage/a.mp4', as: 'a.mp4', overwrite: true });
  assert.equal(replaced.file, 'projects/demo/assets/a.mp4');
  assert.equal(fs.readFileSync(path.join(dir, replaced.file), 'utf8'), 'second');
  const escaped = assets.importAsset({ projectId: 'demo', source: 'footage/a.mp4', as: '../../outside.mp4' });
  assert.equal(escaped.file, 'projects/demo/assets/outside.mp4');
});

test('assets: shared library imports are separate from projects', () => {
  file('music/bed.mp3', 'audio');
  const got = assets.importAsset({ source: 'music/bed.mp3' });
  assert.equal(got.file, 'assets/library/bed.mp3');
  assert.equal(got.library, true);
  assert.equal(got.kind, 'audio');
  assert.deepEqual(assets.listAssets().map((a) => a.file), ['assets/library/bed.mp3']);
});

test('assets: a missing project or escaped source is rejected', () => {
  assert.throws(() => assets.importAsset({ projectId: 'missing', source: 'footage/a.mp4' }), (e) => e.status === 404);
  assert.throws(() => assets.importAsset({ projectId: 'demo', source: '/etc/passwd' }), /outside the working directory/);
  assert.throws(() => assets.importAsset({ projectId: 'demo', source: 'nope.mp4' }), (e) => e.code === 'not_found');
  assert.equal(assets.safeName('../../x.mp4'), 'x.mp4');
});
