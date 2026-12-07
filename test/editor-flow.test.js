'use strict';
const { work } = require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execSync, spawnSync } = require('node:child_process');
const tw = require('../lib/tempwork');
const project = require('../lib/project');
const renderWatch = require('../lib/render-watch');
const platform = require('../lib/platform-tools');

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

function mkClip(dir, name, color) {
  execSync(`ffmpeg -y -v error -f lavfi -i color=c=${color}:s=320x180:d=5:r=30 -pix_fmt yuv420p ${path.join(dir, name)}`);
}

test('footage_match(apply) places frame-snapped clips directly in the editor project', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const p = project.create({ name: 'flow', settings: { mode: 'direct' } });
  const t = tw.forProject(p.id);
  mkClip(t.footageDir, 'city.mp4', 'red');
  mkClip(t.footageDir, 'sea.mp4', 'blue');
  fs.writeFileSync(path.join(t.workDir, 'shots.json'), JSON.stringify([
    { file: `${t.footageRel}/city.mp4`, query: 'city night', line: 0, duration: 5 },
    { file: `${t.footageRel}/sea.mp4`, query: 'sea waves', line: 1, duration: 5 },
  ]));
  const ctx = { cfg: {}, config: {}, session: { id: 's1', projectId: p.id } };
  const res = await platform.byName.get('footage_match').exec({
    script: 'The city lights shine all night long without any rest. The sea waves roll in slowly under the open sky.', total: 10, apply: true,
  }, ctx);
  assert.equal(res.applied, true);
  const view = project.get(p.id);
  const vids = view.clips.filter((c) => c.trackId === 'video').sort((a, b) => a.start - b.start);
  assert.ok(vids.length >= 2);
  assert.equal(vids[0].start, 0);
  const end = vids[vids.length - 1];
  assert.ok(Math.abs(end.start + (end.out - end.in) - 10) < 0.05, 'timeline covers the voiceover');
  // re-running replaces the earlier auto-placed clips instead of stacking them
  await platform.byName.get('footage_match').exec({ script: 'The city lights shine all night long without any rest. The sea waves roll in slowly under the open sky.', total: 10, apply: true }, ctx);
  assert.equal(project.get(p.id).clips.filter((c) => c.trackId === 'video').length, vids.length);
});

test('render watcher deletes the temp folder only after the final video exists', async () => {
  const t = tw.create({ id: 'rw-1' });
  fs.writeFileSync(path.join(t.footageDir, 'x.mp4'), Buffer.alloc(2048));
  const out = path.join(work, 'rw-final.mp4');
  let polls = 0;
  const fake = {
    workerJobStatus: async () => { polls++; if (polls === 1) return { status: 'running' }; fs.writeFileSync(out, Buffer.alloc(4096)); return { status: 'succeeded', result: { video: out } }; },
    workerJobCancel: async () => ({}),
  };
  const events = [];
  const r = await renderWatch.watch({ platform: fake, cfg: {}, jobId: 'j1', out, tempId: 'rw-1', intervalMs: 20, onEvent: (e) => events.push(e) });
  assert.equal(r.state, 'succeeded');
  assert.equal(tw.exists('rw-1'), false);
});

test('failed or timed-out render keeps the footage and cancels the job', async () => {
  const t = tw.create({ id: 'rw-2' });
  let cancelled = false;
  const fake = { workerJobStatus: async () => ({ status: 'running' }), workerJobCancel: async () => { cancelled = true; return {}; } };
  const r = await renderWatch.watch({ platform: fake, cfg: {}, jobId: 'j2', out: path.join(work, 'none.mp4'), tempId: 'rw-2', intervalMs: 20, deadlineMs: 150 });
  assert.equal(r.state, 'timeout');
  assert.equal(cancelled, true);
  assert.equal(tw.exists('rw-2'), true);
  assert.equal(tw.isLocked('rw-2'), false, 'lock released');
  tw.cleanup('rw-2');
  const failing = { workerJobStatus: async () => ({ status: 'failed', error: 'boom' }), workerJobCancel: async () => ({}) };
  tw.create({ id: 'rw-3' });
  const f = await renderWatch.watch({ platform: failing, cfg: {}, jobId: 'j3', out: path.join(work, 'none.mp4'), tempId: 'rw-3', intervalMs: 20 });
  assert.equal(f.state, 'failed');
  assert.equal(tw.exists('rw-3'), true);
});
