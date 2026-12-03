'use strict';

// Project store — the persistent multi-layer edit document behind the Editor tab.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { setup } = require('./helpers');
const { dir } = setup();

const project = require('../lib/project');

function asset(name) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, name);
  return name.replace(/\\/g, '/');
}

function make(name = 'Demo') {
  fs.rmSync(path.join(dir, 'projects', 'demo'), { recursive: true, force: true });
  return project.create({ id: 'demo', name });
}

function addClip(overrides = {}) {
  return { op: 'add_clip', trackId: 'video', file: 'clips/a.mp4', start: 0, in: 0, out: 4, ...overrides };
}

test.before(() => {
  asset('clips/a.mp4');
  asset('clips/b.mp4');
  asset('music/bed.mp3');
});

test('project: create makes six typed tracks, persists, and lists/open it', () => {
  const p = make();
  assert.equal(p.revision, 1);
  assert.deepEqual(p.tracks.map((t) => t.type), project.TRACK_TYPES);
  assert.equal(p.settings.mode, 'direct');
  assert.deepEqual(project.listProjects().map((x) => x.id), ['demo']);
  const reopened = project.openProject('demo');
  assert.equal(reopened.name, 'Demo');
  assert.deepEqual(reopened.tracks, p.tracks);
  assert.throws(() => project.create({ id: 'demo', name: 'Again' }), (e) => e.code === 'exists' && e.status === 409);
});

test('project: add, move, trim, split, replace and remove clips with one revision per batch', () => {
  make();
  let p = project.apply('demo', {
    baseRevision: 1,
    ops: [addClip(), { op: 'add_clip', trackId: 'video', file: 'clips/b.mp4', start: 6, in: 1, out: 5 }],
  });
  assert.equal(p.revision, 2);
  assert.equal(p.clips.length, 2);
  assert.equal(p.clips[0].id, 'c1');
  assert.equal(p.clips[1].id, 'c2');

  p = project.apply('demo', {
    baseRevision: 2,
    ops: [
      { op: 'move_clip', id: 'c1', start: 2, trackId: 'overlay' },
      { op: 'trim_clip', id: 'c1', in: 1, out: 4 },
      { op: 'split_clip', id: 'c1', at: 1 },
      { op: 'replace_clip', id: 'c2', file: 'clips/a.mp4' },
    ],
  });
  assert.equal(p.revision, 3);
  const moved = p.clips.find((c) => c.id === 'c1');
  assert.deepEqual([moved.trackId, moved.start, moved.in, moved.out], ['overlay', 2, 1, 2]);
  const split = p.clips.find((c) => c.id === 'c3');
  assert.equal(split.start, 3);
  assert.equal(split.in, 2);
  assert.equal(p.clips.find((c) => c.id === 'c2').file, 'clips/a.mp4');

  p = project.apply('demo', { baseRevision: 3, ops: [{ op: 'remove_clip', id: 'c3' }, { op: 'set_clip', id: 'c2', patch: { volume: 0.5, effects: { fade: true } } }] });
  assert.equal(p.clips.length, 2);
  assert.equal(p.clips.find((c) => c.id === 'c2').volume, 0.5);
  assert.deepEqual(p.clips.find((c) => c.id === 'c2').effects, { fade: true });
  assert.ok(project.history('demo').every((r) => r.op.op !== 'set_clip' || r.author === 'user'));
});

test('project: move between incompatible track types is rejected', () => {
  make();
  project.apply('demo', { baseRevision: 1, ops: [addClip()] });
  assert.throws(() => project.apply('demo', { baseRevision: 2, ops: [{ op: 'move_clip', id: 'c1', trackId: 'music' }] }), /cannot move a video clip/);
  assert.equal(project.get('demo').revision, 2);
});

test('project: a bad batch is all-or-nothing and stale revisions return the current project', () => {
  make();
  project.apply('demo', { baseRevision: 1, ops: [addClip()] });
  assert.throws(() => project.apply('demo', {
    baseRevision: 2,
    ops: [addClip({ start: 5 }), { op: 'trim_clip', id: 'missing', out: 3 }],
  }), /operation 2 \(trim_clip\)/);
  assert.equal(project.get('demo').clips.length, 1);
  assert.equal(project.get('demo').revision, 2);

  assert.throws(() => project.apply('demo', { baseRevision: 1, ops: [addClip({ start: 10 })] }), (e) => {
    assert.equal(e.status, 409);
    assert.equal(e.code, 'conflict');
    assert.equal(e.project.revision, 2);
    assert.equal(e.project.clips.length, 1);
    return true;
  });
});

test('project: undo, redo and revert-to-revision work and survive reload', () => {
  make();
  project.apply('demo', { baseRevision: 1, ops: [addClip()] });
  project.apply('demo', { baseRevision: 2, ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] });

  let p = project.undo('demo');
  assert.equal(p.revision, 4);
  assert.equal(p.clips[0].out, 4);
  p = project.undo('demo');
  assert.equal(p.revision, 5);
  assert.equal(p.clips.length, 0);
  assert.throws(() => project.undo('demo'), /nothing to undo/);

  p = project.redo('demo');
  assert.equal(p.revision, 6);
  assert.equal(p.clips.length, 1);
  assert.equal(p.clips[0].out, 4);
  p = project.redo('demo');
  assert.equal(p.clips[0].out, 2);
  assert.throws(() => project.redo('demo'), /nothing to redo/);

  p = project.revert('demo', { revision: 1 });
  assert.equal(p.revision, 8);
  assert.equal(p.clips.length, 0);
  assert.equal(project.openProject('demo').clips.length, 0);

  p = project.undo('demo');
  assert.equal(p.clips.length, 1);
  assert.equal(p.clips[0].out, 2);
});

test('project: tracks validate content, and removal can cascade', () => {
  make();
  project.apply('demo', { baseRevision: 1, ops: [addClip()] });
  assert.throws(() => project.apply('demo', { baseRevision: 2, ops: [{ op: 'remove_track', id: 'video' }] }), (e) => e.code === 'track_not_empty');
  let p = project.apply('demo', { baseRevision: 2, ops: [{ op: 'remove_track', id: 'video', cascade: true }] });
  assert.equal(p.tracks.length, 5);
  assert.equal(p.clips.length, 0);
  p = project.apply('demo', { baseRevision: 3, ops: [{ op: 'add_track', type: 'video', name: 'Main' }] });
  assert.equal(p.tracks.at(-1).name, 'Main');
});

test('project: asset paths stay inside the workspace and must exist', () => {
  make();
  assert.throws(() => project.apply('demo', { baseRevision: 1, ops: [addClip({ file: '/etc/passwd' })] }), /rejected/);
  assert.throws(() => project.apply('demo', { baseRevision: 1, ops: [addClip({ file: 'clips/missing.mp4' })] }), /not found/);
  assert.throws(() => project.apply('demo', { baseRevision: 1, ops: [addClip({ file: '../outside.mp4' })] }), /rejected/);
  assert.equal(project.get('demo').revision, 1);
});

test('project: text clips need text and audio clips need files', () => {
  make();
  assert.throws(() => project.apply('demo', { baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'text', start: 0, out: 2 }] }), /needs text/);
  assert.throws(() => project.apply('demo', { baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'music', start: 0, out: 2 }] }), /needs a file/);
  const p = project.apply('demo', { baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'text', start: 0, out: 2, text: 'Hello' }] });
  assert.equal(p.clips[0].text, 'Hello');
});

test('project: settings are validated and listeners receive live changes', () => {
  make();
  const seen = [];
  const off = project.onChange('demo', (event) => seen.push([event.action, event.revision]));
  let p = project.apply('demo', { baseRevision: 1, ops: [{ op: 'settings', settings: { fps: 24, mode: 'suggest', musicFile: 'music/bed.mp3' } }] });
  assert.equal(p.settings.fps, 24);
  assert.equal(p.settings.mode, 'suggest');
  assert.equal(p.settings.musicFile, 'music/bed.mp3');
  assert.throws(() => project.apply('demo', { baseRevision: 2, ops: [{ op: 'settings', settings: { mode: 'nope' } }] }), /direct.*suggest/);
  off();
  project.apply('demo', { baseRevision: 2, ops: [{ op: 'settings', settings: { fps: 30 } }] });
  assert.deepEqual(seen, [['ops', 2]]);
});

test('project: history records author and revision, and rejects unknown authors', () => {
  make();
  project.apply('demo', { baseRevision: 1, author: 'agent', ops: [addClip()] });
  project.apply('demo', { baseRevision: 2, author: 'user', ops: [{ op: 'trim_clip', id: 'c1', out: 3 }] });
  const h = project.history('demo');
  assert.equal(h.length, 2);
  assert.deepEqual(h.map((x) => [x.author, x.revision, x.op.op]), [['agent', 2, 'add_clip'], ['user', 3, 'trim_clip']]);
  assert.throws(() => project.apply('demo', { baseRevision: 3, author: 'root', ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] }), /author/);
});

test('project: corrupt and missing projects are clear errors', () => {
  assert.throws(() => project.get('missing'), (e) => e.status === 404);
  assert.throws(() => project.get('../escape'), /must match/);
  fs.mkdirSync(path.join(dir, 'projects', 'broken'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'broken', 'project.json'), '{nope');
  assert.throws(() => project.get('broken'), (e) => e.code === 'corrupt');
});

test('project: suggestions preview changes, and accept/reject are revisioned', () => {
  make();
  const suggestion = project.suggest('demo', {
    baseRevision: 1,
    ops: [addClip(), { op: 'add_clip', trackId: 'video', file: 'clips/b.mp4', start: 6, in: 1, out: 5 }],
  });
  assert.equal(suggestion.revision, 2);
  assert.equal(suggestion.clips.length, 0);
  assert.equal(suggestion.suggestions.length, 1);
  assert.equal(suggestion.suggestions[0].id, 's1');
  assert.equal(suggestion.suggestions[0].author, 'agent');
  assert.equal(suggestion.suggestions[0].preview.clips.length, 2);
  assert.equal(suggestion.suggestions[0].preview.clips[0].duration, 4);
  assert.deepEqual(suggestion.suggestions[0].preview.removed, []);

  assert.throws(() => project.suggest('demo', { baseRevision: 1, ops: [addClip()] }), (e) => e.status === 409 && e.project.revision === 2);

  const accepted = project.acceptSuggestion('demo', 's1');
  assert.equal(accepted.revision, 3);
  assert.equal(accepted.clips.length, 2);
  assert.equal(accepted.suggestions.length, 0);
  const hist = project.history('demo');
  assert.equal(hist.at(-1).op.op, 'accept_suggestion');
  assert.equal(hist.at(-1).author, 'user');

  const next = project.suggest('demo', { baseRevision: 3, ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] });
  assert.equal(next.suggestions[0].id, 's2');
  assert.equal(next.suggestions[0].preview.clips.length, 1);
  const rejected = project.rejectSuggestion('demo', 's2');
  assert.equal(rejected.revision, 5);
  assert.equal(rejected.suggestions.length, 0);
  assert.equal(rejected.clips.find((c) => c.id === 'c1').out, 4);

  const undone = project.undo('demo');
  assert.equal(undone.revision, 6);
  assert.equal(undone.suggestions.length, 1);
  assert.equal(undone.suggestions[0].id, 's2');
});

test('project: an invalid suggestion leaves the project untouched', () => {
  make();
  assert.throws(() => project.suggest('demo', { baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'video', file: 'clips/missing.mp4', in: 0, out: 2 }] }), (e) => e.code === 'asset_missing');
  const p = project.openProject('demo');
  assert.equal(p.revision, 1);
  assert.equal(p.suggestions.length, 0);
});
