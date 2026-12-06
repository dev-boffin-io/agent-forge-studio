'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const guard = require('../lib/proc-guard');

test('a hanging process is killed at the deadline', async () => {
  const t0 = Date.now();
  const r = await guard.run('sleep', ['30'], { timeoutMs: 1200, tag: 'sleep' });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(guard.liveCount(), 0);
});

test('abort signal kills the process; missing binary is reported, not thrown', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const r = await guard.run('sleep', ['30'], { signal: ac.signal });
  assert.equal(r.aborted, true);
  const m = await guard.run('definitely-not-a-binary', []);
  assert.equal(m.ok, false);
  assert.match(m.error, /not installed/);
});
