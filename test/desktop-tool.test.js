'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { setup } = require('./helpers');
const { dir } = setup(); // sets the workspace before lib/* load

const tools = require('../lib/tools');
const platform = require('../lib/platform-tools.js');
const P = require('../lib/permission');
const agents = require('../lib/agents');
const { DEFAULT_CONFIG } = require('../lib/config');

function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, statusText: 'x', headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
}
async function withMockFetch(handler, fn) {
  const real = global.fetch;
  global.fetch = async (url, opts = {}) => handler(url, opts);
  try { await fn(); } finally { global.fetch = real; }
}
const tool = (name) => tools.byName.get(name);
// 1x1 transparent PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

test('desktop tools are registered with the right categories', () => {
  for (const [name, cat] of [['desktop_info', 'read'], ['desktop_stop', 'read'], ['desktop_screenshot', 'desktop_read'], ['desktop_look', 'desktop_read'], ['desktop_act', 'desktop_write']]) {
    assert.ok(tool(name), name + ' missing');
    assert.equal(tool(name).category, cat, name);
  }
  assert.match(tool('desktop_act').description, /never type passwords/i);
});

test('worker url, timeout and registry entries for desktop', () => {
  assert.equal(platform.workerUrl({}, 'desktop'), 'http://127.0.0.1:8106');
  assert.equal(platform.workerUrl({ workers: { desktop: 'http://192.168.1.20:8106/' } }, 'desktop'), 'http://192.168.1.20:8106');
  assert.ok(platform.workerTimeoutMs({}, 'desktop') > 120000);       // longer than the person's confirmation window
  const workers = require('../lib/workers');
  assert.ok(workers.NAMES.includes('desktop'));
});

test('desktop_act posts the action and sends the LAN token only when configured', async () => {
  const seen = [];
  await withMockFetch(async (url, opts) => { seen.push({ url, headers: opts.headers, body: JSON.parse(opts.body) }); return jsonResponse({ ok: true, did: 'click at (1, 2)' }); }, async () => {
    const r = await tool('desktop_act').exec({ action: 'click', x: 1, y: 2 }, { cfg: {} });
    assert.equal(r.ok, true);
    await tool('desktop_act').exec({ action: 'hotkey', keys: 'ctrl+s' }, { cfg: { desktopToken: 'abc' } });
  });
  assert.equal(seen[0].url, 'http://127.0.0.1:8106/action');
  assert.deepEqual(seen[0].body, { action: 'click', x: 1, y: 2 });
  assert.equal(seen[0].headers['x-afs-token'], undefined);
  assert.equal(seen[1].headers['x-afs-token'], 'abc');
  assert.equal(seen[1].body.keys, 'ctrl+s');
});

test('desktop_screenshot saves the inline image into the workspace and never returns base64', async () => {
  await withMockFetch(async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:8106/screenshot');
    assert.equal(JSON.parse(opts.body).inline, true);
    return jsonResponse({ ok: true, format: 'png', width: 1, height: 1, screenWidth: 1920, screenHeight: 1080, scale: 1920, image: PNG, activeWindow: 'Notepad' });
  }, async () => {
    const r = await tool('desktop_screenshot').exec({}, { cfg: {} });
    assert.match(r.path, /^desktop\/shot-\d+\.png$/);
    assert.equal(r.image, undefined);
    assert.equal(r.screenWidth, 1920);
    assert.ok(fs.statSync(path.join(dir, r.path)).size > 10);
  });
});

test('desktop_screenshot keeps only the newest shots', async () => {
  const folder = path.join(dir, 'desktop');
  fs.mkdirSync(folder, { recursive: true });
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(folder, `shot-${1000 + i}.png`), 'x');
  await withMockFetch(async () => jsonResponse({ ok: true, format: 'png', width: 1, height: 1, screenWidth: 1, screenHeight: 1, scale: 1, image: PNG }), async () => {
    await tool('desktop_screenshot').exec({}, { cfg: {} });
  });
  const left = fs.readdirSync(folder).filter((f) => /^shot-\d+\.png$/.test(f));
  assert.ok(left.length <= 20, String(left.length));
  assert.ok(!left.includes('shot-1000.png'));
});

test('desktop_look needs a vision model, and parses + bounds-checks the points', async () => {
  const llm = require('../lib/llm');
  const keep = { resolve: llm.resolve, supportsVision: llm.supportsVision, sendChat: llm.sendChat };
  const shot = () => jsonResponse({ ok: true, format: 'png', width: 100, height: 50, screenWidth: 200, screenHeight: 100, scale: 2, image: PNG });
  try {
    llm.resolve = () => ({ provider: { type: 'openai' }, model: 'gpt-4o' });
    llm.supportsVision = async () => false;
    await withMockFetch(async () => shot(), async () => {
      await assert.rejects(tool('desktop_look').exec({ question: 'where is OK?' }, { cfg: { model: 'x' } }), /no vision model/);
    });
    llm.supportsVision = async () => true;
    let prompt = '';
    llm.sendChat = async (provider, o) => {
      prompt = o.messages[0].content;
      assert.equal(o.messages[0].images.length, 1);
      return { text: '<think>hm</think>{"answer":"OK is bottom right","points":[{"label":"OK","x":90,"y":40},{"label":"far away","x":900,"y":40},{"label":"bad","x":"a","y":1}]}' };
    };
    await withMockFetch(async () => shot(), async () => {
      const r = await tool('desktop_look').exec({ question: 'where is OK?' }, { cfg: { model: 'x' } });
      assert.equal(r.answer, 'OK is bottom right');
      assert.deepEqual(r.points, [{ label: 'OK', x: 90, y: 40 }]);   // out-of-image and non-numeric points are dropped
      assert.match(prompt, /100x50 pixels/);
      llm.sendChat = async () => ({ text: 'I think it is on the right' });
      const r2 = await tool('desktop_look').exec({ question: 'x' }, { cfg: { model: 'x' } });
      assert.deepEqual(r2.points, []);
      assert.match(r2.warning, /no coordinates/);
    });
  } finally { Object.assign(llm, keep); }
});

test('an offline desktop worker is reported, never auto-started by the agent', async () => {
  const workers = require('../lib/workers');
  const realStart = workers.start;
  let started = 0;
  workers.start = async () => { started++; };
  try {
    await withMockFetch(async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }, async () => {
      await assert.rejects(tool('desktop_act').exec({ action: 'wait', seconds: 1 }, { cfg: {} }));
    });
  } finally { workers.start = realStart; }
  assert.equal(started, 0);
});

test('desktop permissions: ask by default, one alias switch, read-only agents cannot use them', () => {
  assert.equal(P.decide('desktop_write', 'desktop_act', {}), 'ask');
  assert.equal(P.decide('desktop_read', 'desktop_screenshot', {}), 'ask');
  assert.equal(P.decide({}, 'desktop_write').decision, 'ask');
  assert.equal(P.decide({}, 'desktop_read').decision, 'ask');                 // unlike browser_read, never allowed by default
  assert.equal(P.decide({ desktop: 'deny' }, 'desktop_write').decision, 'deny');
  assert.equal(P.decide({ desktop: 'deny' }, 'desktop_read').decision, 'deny');
  assert.equal(P.decide(DEFAULT_CONFIG.permission, 'desktop_write').decision, 'ask');
  assert.equal(P.decide(DEFAULT_CONFIG.permission, 'desktop_read').decision, 'ask');
  assert.equal(P.decide({ browser: 'allow' }, 'desktop_write').decision, 'ask');   // the browser switch does not open the desktop
  for (const name of ['plan', 'explore', 'reviewer']) {
    const agent = agents.getAgent(name);
    assert.equal(P.decide('desktop_write', 'desktop_act', { agent }), 'deny', name);
    assert.equal(P.decide('desktop_read', 'desktop_screenshot', { agent }), 'deny', name);
    assert.equal(P.disabled('desktop_write', agent, {}), true, name);          // the tool is hidden from the model
  }
});

test('a session grant for desktop_write is remembered per session (the desktop shell still confirms each action)', () => {
  const session = {};
  assert.equal(P.decide('desktop_write', 'desktop_act', { session }), 'ask');
  P.grant(session, 'desktop_write', 'desktop_act');
  assert.equal(P.decide('desktop_write', 'desktop_act', { session }), 'allow');
  assert.equal(P.decide('desktop_read', 'desktop_screenshot', { session }), 'ask');
});
