'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fm = require('../lib/footage-match');

const { spawnSync } = require('node:child_process');
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('timeLines: frame-snapped, contiguous, covers the whole voiceover', () => {
  const t = fm.timeLines(['One short.', 'A much longer second sentence here.', 'Third.'], 10, { fps: 30 });
  assert.equal(t[0].startFrame, 0);
  assert.equal(t[t.length - 1].endFrame, 300);
  for (let i = 1; i < t.length; i++) assert.equal(t[i].startFrame, t[i - 1].endFrame);
  assert.ok(t.every((x) => x.frames >= 1));
});

test('timeLines uses real TTS segments when they match the sentence count', () => {
  const t = fm.timeLines(['a b', 'c d'], 4, { fps: 25, segments: [{ start: 0, end: 1 }, { start: 1, end: 4 }] });
  assert.equal(t[0].endFrame, 25);
});

test('scriptLines drops cues and headings markup', () => {
  const l = fm.scriptLines('# T\n[ON SCREEN: x]\nHOOK: Hello world. Second one!');
  assert.ok(l.includes('Second one!'));
  assert.ok(!l.some((x) => /ON SCREEN/.test(x)));
});

test('matchFootage: best clip by metadata, cuts add up to the voiceover, never exceed the clip', async () => {
  const shots = [
    { file: 'a/city.mp4', query: 'city night', tags: ['city'], duration: 2 },
    { file: 'a/sea.mp4', query: 'sea waves', tags: ['sea'], duration: 30 },
  ];
  const r = await fm.matchFootage({ lines: ['The city lights shine all night long without any rest at all.', 'The sea waves roll in slowly under the wide open sky today.'], shots, total: 12, fps: 30 });
  assert.equal(r.cuts[0].file, 'a/city.mp4');
  assert.equal(r.cuts[r.cuts.length - 1].endFrame, 360);
  for (let i = 1; i < r.cuts.length; i++) assert.equal(r.cuts[i].startFrame, r.cuts[i - 1].endFrame);
  for (const c of r.cuts) assert.ok(c.in + c.dur <= (c.file.endsWith('city.mp4') ? 2 : 30) + 1e-6, 'cut inside the clip');
  assert.ok(r.cuts.filter((c) => c.file.endsWith('city.mp4')).length >= 2, 'short clip is repeated as consecutive cuts');
  assert.equal(r.report.method, 'metadata');
});

test('vision pick chooses the frame window', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-'));
  const { execSync } = require('node:child_process');
  execSync(`ffmpeg -y -v error -f lavfi -i testsrc=s=320x180:d=8:r=30 -pix_fmt yuv420p ${dir}/c.mp4`);
  const vision = { provider: {}, model: 'x', sendChat: async () => ({ text: '{"best": 3, "score": 0.9, "why": "fits"}' }) };
  const r = await fm.matchFootage({ lines: ['Anything spoken here that is long enough to need a shot of its own.'], shots: [{ file: `${dir}/c.mp4`, duration: 8 }], total: 4, fps: 30, framesDir: dir + '/frames', vision });
  assert.equal(r.report.method, 'frames+vision');
  assert.ok(r.cuts[0].in > 3, 'in-point follows the chosen frame (4th of 4 samples ≈ 7s, clamped)');
});

/* ---- short shots, pause snapping, merged-line query alignment ---- */
const fmx = require('../lib/footage-match');

test('long sentences are cut into short shots from different clips', async () => {
  const shots = [1, 2, 3, 4].map((n) => ({ file: `c${n}.mp4`, duration: 12, query: `topic ${n}` }));
  const r = await fmx.matchFootage({ lines: ['A fairly long spoken sentence about the sea and the sky and more.'], shots, total: 12, fps: 30, queries: ['topic 1'] });
  assert.ok(r.cuts.length >= 4, `expected >=4 shots, got ${r.cuts.length}`);
  assert.ok(r.report.avgCutSeconds <= 3.2);
  assert.ok(r.report.usedClips >= 3);
  for (let i = 1; i < r.cuts.length; i++) assert.notEqual(r.cuts[i].file, r.cuts[i - 1].file);   // never the same clip twice in a row
  assert.equal(r.cuts[r.cuts.length - 1].endFrame, 360);                                         // still covers the whole voiceover
});

test('snapToPauses moves estimated sentence boundaries onto real pauses', () => {
  const edges = [0, 100, 200, 300];                    // 30 fps: 3.33 s / 6.67 s estimated
  const out = fmx.snapToPauses(edges, [{ start: 3.9, end: 4.3 }, { start: 7.7, end: 8.2 }], 30, 300);
  assert.ok(Math.abs(out[1] - 4.1 * 30) <= 1);
  assert.ok(Math.abs(out[2] - 7.95 * 30) <= 1);
  assert.deepEqual([out[0], out[3]], [0, 300]);
  assert.deepEqual(fmx.snapToPauses(edges, [], 30, 300), edges);                                  // no pauses → unchanged
});

test('queries stay aligned with their sentence after short lines were merged', async () => {
  // line 1 is too short and is folded into line 0; line 2 must still get ITS OWN query ("volcano")
  const lines = ['The sea is wide and deep and blue today.', 'Yes.', 'A volcano erupts with fire and smoke tonight.'];
  const shots = [{ file: 'sea.mp4', duration: 10, query: 'ocean waves' }, { file: 'volcano.mp4', duration: 10, query: 'volcano eruption' }];
  const r = await fmx.matchFootage({ lines, shots, total: 12, fps: 30, queries: ['ocean waves', 'yes', 'volcano eruption'] });
  const last = r.lines[r.lines.length - 1];
  assert.match(last.text, /volcano/);
  assert.equal(last.file, 'volcano.mp4');
  assert.equal(r.lines[0].file, 'sea.mp4');
});

test('matchFootage reports progress per sentence and gives up on a vision model that keeps failing', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { execSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-'));
  execSync(`ffmpeg -y -v error -f lavfi -i testsrc=s=320x180:d=8:r=30 -pix_fmt yuv420p ${dir}/c.mp4`);
  let calls = 0;
  const vision = { provider: {}, model: 'x', sendChat: async () => { calls++; throw new Error('timeout'); } };
  const seen = [];
  const lines = [1, 2, 3, 4, 5, 6].map((n) => `Spoken sentence number ${n} that is long enough to need its own shot.`);
  const r = await fm.matchFootage({ lines, shots: [{ file: `${dir}/c.mp4`, duration: 8 }], total: 24, fps: 30, framesDir: dir + '/frames', vision, onProgress: (p) => seen.push(p) });
  assert.ok(calls <= 3, `vision stopped after repeated failures (calls=${calls})`);
  assert.equal(r.report.method, 'metadata');
  assert.equal(r.report.visionStopped, true);
  assert.ok(seen.some((p) => p.phase === 'match' && p.total === 6), 'a progress event per sentence');
  assert.equal(seen[seen.length - 1].done, 6);
});
