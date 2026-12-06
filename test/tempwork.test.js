'use strict';
const { work } = require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const tw = require('../lib/tempwork');

test('create → files → cleanup needs a real final video', () => {
  const t = tw.create({ id: 'job-a', kind: 'autoforge' });
  fs.writeFileSync(path.join(t.footageDir, 'a.mp4'), Buffer.alloc(4096));
  assert.ok(tw.sizeOf(t.dir).bytes >= 4096);
  const missing = tw.cleanup('job-a', { finalOutput: 'nope.mp4' });
  assert.equal(missing.removed, false);
  assert.ok(fs.existsSync(t.dir), 'folder kept when the final video is missing');
  fs.writeFileSync(path.join(work, 'final.mp4'), Buffer.alloc(4096));
  const ok = tw.cleanup('job-a', { finalOutput: 'final.mp4', reason: 'final video ready' });
  assert.equal(ok.removed, true);
  assert.ok(!fs.existsSync(t.dir));
  assert.equal(tw.tombstone('job-a').reason, 'final video ready');
});

test('a locked folder is never deleted', () => {
  const t = tw.create({ id: 'job-b' });
  const release = tw.lock('job-b');
  assert.equal(tw.cleanup('job-b').skipped, true);
  release(); release();                       // idempotent
  assert.equal(tw.cleanup('job-b').removed, true);
  assert.ok(!fs.existsSync(t.dir));
});

test('ids cannot escape the temp root', () => {
  assert.throws(() => tw.describe('../etc'));
  assert.equal(tw.cleanup('../..').ok, false);
});

test('sweepStale removes old plain jobs, keeps editor projects', () => {
  tw.create({ id: 'old-job' });
  tw.forProject('p1');
  const removed = tw.sweepStale({ maxAgeMs: 1000, now: Date.now() + 3600 * 1000 });
  assert.deepEqual(removed.map((r) => r.id), ['old-job']);
  assert.ok(tw.exists('proj-p1'));
  tw.cleanup('proj-p1');
});
