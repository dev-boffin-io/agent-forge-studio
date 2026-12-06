'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fm = require('../lib/footage-match');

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

test('vision pick chooses the frame window', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-'));
  const { execSync } = require('node:child_process');
  execSync(`ffmpeg -y -v error -f lavfi -i testsrc=s=320x180:d=8:r=30 -pix_fmt yuv420p ${dir}/c.mp4`);
  const vision = { provider: {}, model: 'x', sendChat: async () => ({ text: '{"best": 3, "score": 0.9, "why": "fits"}' }) };
  const r = await fm.matchFootage({ lines: ['Anything spoken here that is long enough to need a shot of its own.'], shots: [{ file: `${dir}/c.mp4`, duration: 8 }], total: 4, fps: 30, framesDir: dir + '/frames', vision });
  assert.equal(r.report.method, 'frames+vision');
  assert.ok(r.cuts[0].in > 3, 'in-point follows the chosen frame (4th of 4 samples ≈ 7s, clamped)');
});
