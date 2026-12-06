'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { createToolWatchdog, toolTimeoutMs } = require('../lib/agent');

test('a tool that never returns is stopped and its signal fires', async () => {
  const wd = createToolWatchdog({ name: 'x', timeoutMs: 1000, emit: () => {} });
  let aborted = false;
  wd.signal.addEventListener('abort', () => { aborted = true; });
  await assert.rejects(wd.run(() => new Promise(() => {})), /timed out/);
  assert.equal(aborted, true);
});

test('the clock is paused while waiting for the person', async () => {
  const wd = createToolWatchdog({ name: 'x', timeoutMs: 1000, emit: () => {} });
  const result = await wd.run(async () => {
    wd.pause();
    await new Promise((r) => setTimeout(r, 1300));   // longer than the budget, but paused
    wd.resume();
    return 'done';
  });
  assert.equal(result, 'done');
});

test('long tools get a longer default budget', () => {
  assert.ok(toolTimeoutMs('render_video', {}) > toolTimeoutMs('read_file', {}));
  assert.equal(toolTimeoutMs('read_file', { toolTimeouts: { read_file: 5000 } }), 5000);
});
