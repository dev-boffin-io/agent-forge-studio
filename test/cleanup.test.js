'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cleanup = require('../lib/cleanup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-test-'));
const put = (dir, name, bytes = 4000) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1)); return path.join(dir, name); };

test('classifyFile: deliverables are kept, intermediates go', () => {
  for (const n of ['final.mp4', 'thumbnail.png', 'script.md', 'scene_plan.json', 'check.json', 'captions.srt', 'cleanup.json']) assert.equal(cleanup.classifyFile(n), 'keep', n);
  for (const n of ['voice.mp3', 's1.mp3', 's1.mp4', 's2-picture.png', 'final.captions.ass', 'final.partial.mp4', 'x.blend', 'x.blend1', 'list.mp3.txt', 'a.scr']) assert.equal(cleanup.classifyFile(n), 'delete', n);
  assert.equal(cleanup.classifyFile('voice.mp3', { keepVoice: true }), 'keep');
});

test('tidyProject removes leftovers, keeps the deliverables and writes cleanup.json', () => {
  const dir = tmp();
  const fin = put(dir, 'final.mp4', 50000);
  put(dir, 'thumbnail.png'); put(dir, 'script.md'); put(dir, 'assets.json');
  put(dir, 'voice.mp3'); put(dir, 's1.mp3'); put(dir, 's1.mp4'); put(dir, 's1-picture.png'); put(dir, 'final.captions.ass'); put(dir, 'footage/a.mp4');
  const r = cleanup.tidyProject(dir, { mode: 'auto', finalAbs: fin });
  assert.ok(r.removed.includes('voice.mp3') && r.removed.includes('footage'));
  const left = fs.readdirSync(dir).sort();
  assert.deepEqual(left, ['assets.json', 'cleanup.json', 'final.mp4', 'script.md', 'thumbnail.png']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'cleanup.json'), 'utf8')).mode, 'delete');
});

test('tidyProject does nothing when the final video is missing or empty', () => {
  const dir = tmp();
  put(dir, 's1.mp3'); put(dir, 'final.mp4', 10);
  assert.match(cleanup.tidyProject(dir, { finalAbs: path.join(dir, 'final.mp4') }).skipped, /empty/);
  assert.match(cleanup.tidyProject(dir, { finalAbs: path.join(dir, 'nope.mp4') }).skipped, /missing/);
  assert.ok(fs.existsSync(path.join(dir, 's1.mp3')));
});

test('tidyProject: keep mode and archive mode', () => {
  const dir = tmp(); const fin = put(dir, 'final.mp4', 50000); put(dir, 's1.mp3');
  assert.ok(cleanup.tidyProject(dir, { mode: 'keep', finalAbs: fin }).skipped);
  assert.ok(fs.existsSync(path.join(dir, 's1.mp3')));
  cleanup.tidyProject(dir, { mode: 'archive', finalAbs: fin });
  assert.ok(!fs.existsSync(path.join(dir, 's1.mp3')));
  assert.ok(fs.existsSync(path.join(dir, '_intermediates', 's1.mp3')));
});

test('tidyProject dry run lists without deleting', () => {
  const dir = tmp(); const fin = put(dir, 'final.mp4', 50000); put(dir, 'voice.mp3');
  const r = cleanup.tidyProject(dir, { finalAbs: fin, dryRun: true });
  assert.deepEqual(r.planned.map((p) => p.name), ['voice.mp3']);
  assert.ok(fs.existsSync(path.join(dir, 'voice.mp3')));
});

test('sweepTmp removes only our own old temp items', () => {
  const t = tmp(); const old = Date.now() - 5 * 3600000;
  const mk = (name, dir) => { const p = path.join(t, name); if (dir) { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'x'), 'x'); } else fs.writeFileSync(p, 'x'); fs.utimesSync(p, old / 1000, old / 1000); if (dir) fs.utimesSync(path.join(p, 'x'), old / 1000, old / 1000); return p; };
  const a = mk('layer-AbC123', true); const b = mk('story-xYz789', true); const c = mk('autosave_1.blend', false); const keepMe = mk('somebody-elses-dir', true); const tile = mk('afs-story-tile-x-1280x720.png', false);
  fs.mkdirSync(path.join(t, 'layer-New123')); // fresh: must stay
  fs.mkdirSync(path.join(t, 'ytforge-graphics')); const g = path.join(t, 'ytforge-graphics', 'graphic-1.mp4'); fs.writeFileSync(g, 'x'); fs.utimesSync(g, old / 1000, old / 1000);
  const r = cleanup.sweepTmp({ tmpDir: t, olderThanMinutes: 120 });
  assert.ok(!fs.existsSync(a) && !fs.existsSync(b) && !fs.existsSync(c) && !fs.existsSync(g));
  assert.ok(fs.existsSync(keepMe) && fs.existsSync(tile) && fs.existsSync(path.join(t, 'layer-New123')));
  assert.equal(r.removed.length, 4);
});

test('sweepWorkspace: dry run reports, apply deletes old graphics / blender / loose audio and tidies finished projects', () => {
  const w = tmp(); const old = Date.now() - 100 * 3600000;
  const age = (p) => fs.utimesSync(p, old / 1000, old / 1000);
  const fin = put(path.join(w, 'autoforge', 'demo'), 'final.mp4', 50000); put(path.join(w, 'autoforge', 'demo'), 's1.mp3');
  const loose = put(path.join(w, 'autoforge'), 'voice.mp3'); const g = put(path.join(w, 'graphics'), 'a.mp4'); const b = put(path.join(w, 'blender'), 'shot.blend');
  for (const p of [fin, path.join(w, 'autoforge', 'demo', 's1.mp3'), loose, g, b, path.join(w, 'autoforge', 'demo')]) age(p);
  const dry = cleanup.sweepWorkspace(w, { apply: false });
  assert.equal(dry.files.length, 3); assert.equal(dry.projects.length, 1);
  assert.ok(fs.existsSync(loose));
  cleanup.sweepWorkspace(w, { apply: true });
  assert.ok(!fs.existsSync(loose) && !fs.existsSync(g) && !fs.existsSync(b) && !fs.existsSync(path.join(w, 'autoforge', 'demo', 's1.mp3')));
  assert.ok(fs.existsSync(fin));
});
