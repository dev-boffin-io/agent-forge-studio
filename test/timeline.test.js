'use strict';

// Timeline review — the shared edit session (lib/timeline.js), the agent tools on top of it, the
// render tool's progress / cuts / cancel plumbing, and the Auto-Forge review gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { setup } = require('./helpers');
const { dir } = setup();                      // sets the workspace before lib/* load

const timeline = require('../lib/timeline');
const tools = require('../lib/tools');
const { runAutoForge, UPLOAD_NO } = require('../lib/autoforge');

const PLAN = {
  cuts: [
    { id: 0, file: 'clips/a.mp4', start: 0, dur: 4, srcDuration: 30 },
    { id: 1, file: 'clips/b.mp4', start: 2, dur: 3, srcDuration: 10 },
    { id: 2, file: 'clips/c.mp4', start: 0, dur: 3, srcDuration: 8 },
  ],
  total: 10, fps: 30,
  music: { file: 'music/bed.mp3', volume: 0.12, duck: true, fadeSeconds: 2 },
  library: ['clips/a.mp4', 'clips/b.mp4', 'clips/c.mp4', 'clips/spare.mp4'],
};

function fresh() { return timeline.create(PLAN); }
const ids = (tl) => tl.cuts.map((c) => c.id);

test.afterEach(() => timeline.close());

// ---- pure operations --------------------------------------------------------------------------

test('timeline: create assigns stable ids and starts at revision 1', () => {
  const tl = fresh();
  assert.deepEqual(ids(tl), ['c1', 'c2', 'c3']);
  assert.equal(tl.revision, 1);
  assert.equal(timeline.snapshot(tl).duration, 10);
});

test('timeline: trim, move, split, insert and remove', () => {
  let tl = fresh();
  tl = timeline.applyOps(tl, [{ op: 'trim', id: 'c1', dur: 5 }, { op: 'trim', id: 'c2', start: 4 }]);
  assert.equal(tl.cuts[0].dur, 5);
  assert.equal(tl.cuts[1].start, 4);
  tl = timeline.applyOps(tl, [{ op: 'move', id: 'c3', to: 0 }]);
  assert.deepEqual(ids(tl), ['c3', 'c1', 'c2']);
  tl = timeline.applyOps(tl, [{ op: 'split', id: 'c1', at: 2 }]);
  assert.equal(tl.cuts.length, 4);
  assert.deepEqual([tl.cuts[1].dur, tl.cuts[2].start, tl.cuts[2].dur], [2, 2, 3]);
  tl = timeline.applyOps(tl, [{ op: 'insert', file: 'clips/spare.mp4', dur: 2, at: 1 }]);
  assert.equal(tl.cuts[1].file, 'clips/spare.mp4');
  tl = timeline.applyOps(tl, [{ op: 'remove', id: tl.cuts[1].id }]);
  assert.equal(tl.cuts.length, 4);
  assert.equal(tl.revision, 6);                            // one bump per applyOps call, not per op
});

test('timeline: replace swaps the clip and keeps the length', () => {
  const tl = timeline.applyOps(fresh(), [{ op: 'replace', id: 'c2', file: 'clips/spare.mp4' }]);
  assert.equal(tl.cuts[1].file, 'clips/spare.mp4');
  assert.equal(tl.cuts[1].dur, 3);
  assert.equal(tl.cuts[1].start, 0);
});

test('timeline: a bad operation changes nothing (all-or-nothing) and names the operation', () => {
  const tl = fresh();
  assert.throws(() => timeline.applyOps(tl, [{ op: 'trim', id: 'c1', dur: 9 }, { op: 'trim', id: 'nope', dur: 1 }]),
    /operation 2 \(trim\): no cut with id "nope"/);
  assert.equal(tl.cuts[0].dur, 4);                         // the first operation was not applied
  assert.throws(() => timeline.applyOps(tl, [{ op: 'trim', id: 'c1', dur: 0.01 }]), /dur must be between/);
  assert.throws(() => timeline.applyOps(tl, [{ op: 'split', id: 'c1', at: 3.9 }]), /split point/);
  assert.throws(() => timeline.applyOps(tl, [{ op: 'explode' }]), /unknown operation/);
  assert.throws(() => timeline.applyOps(tl, []), /non-empty/);
  assert.throws(() => timeline.applyOps(tl, [{ op: 'trim', id: 'c1', dur: 'abc' }]), /must be a number/);
});

test('timeline: the last cut cannot be removed', () => {
  const tl = timeline.create({ cuts: [{ file: 'a.mp4', start: 0, dur: 2 }] });
  assert.throws(() => timeline.applyOps(tl, [{ op: 'remove', id: 'c1' }]), /at least one cut/);
});

test('timeline: files are validated through the injected validator', () => {
  const validateFile = (f) => { if (f.startsWith('/etc')) throw new Error('outside the workspace'); };
  assert.throws(() => timeline.applyOps(fresh(), [{ op: 'insert', file: '/etc/passwd', dur: 2 }], { validateFile }), /outside the workspace/);
  assert.doesNotThrow(() => timeline.applyOps(fresh(), [{ op: 'insert', file: 'clips/x.mp4', dur: 2 }], { validateFile }));
});

test('timeline: music settings', () => {
  let tl = timeline.applyOps(fresh(), [{ op: 'settings', musicVolume: 0.3, duckMusic: false }]);
  assert.deepEqual([tl.music.volume, tl.music.duck], [0.3, false]);
  assert.throws(() => timeline.applyOps(tl, [{ op: 'settings', musicVolume: 3 }]), /between 0 and 1/);
  tl = timeline.applyOps(tl, [{ op: 'settings', music: null }]);
  assert.equal(tl.music, null);
  assert.throws(() => timeline.applyOps(tl, [{ op: 'settings' }]), /needs/);
  tl = timeline.applyOps(tl, [{ op: 'settings', music: 'music/other.mp3', musicVolume: 0.2 }]);
  assert.equal(tl.music.file, 'music/other.mp3');
});

test('timeline: snapshot reports positions, start offsets and how far the video is from the voiceover', () => {
  let tl = fresh();
  let snap = timeline.snapshot(tl);
  assert.deepEqual(snap.cuts.map((c) => [c.position, c.at]), [[1, 0], [2, 4], [3, 7]]);
  assert.equal(snap.delta, 0);
  tl = timeline.applyOps(tl, [{ op: 'trim', id: 'c3', dur: 1 }]);
  snap = timeline.snapshot(tl);
  assert.equal(snap.duration, 8);
  assert.equal(snap.delta, -2);                            // 2 s shorter than the 10 s voiceover
});

// ---- the open session -------------------------------------------------------------------------

test('session: apply bumps the revision and notifies listeners; a stale edit is rejected with the latest timeline', () => {
  const seen = [];
  const off = timeline.onChange((s) => seen.push(s.revision));
  timeline.open(PLAN);
  const r2 = timeline.apply({ baseRevision: 1, ops: [{ op: 'trim', id: 'c1', dur: 5 }] });
  assert.equal(r2.revision, 2);
  assert.throws(() => timeline.apply({ baseRevision: 1, ops: [{ op: 'trim', id: 'c1', dur: 6 }] }), (e) => {
    assert.equal(e.code, 'conflict');
    assert.equal(e.status, 409);
    assert.equal(e.timeline.revision, 2);
    assert.equal(e.timeline.cuts[0].dur, 5);               // nothing was overwritten
    return true;
  });
  timeline.apply({ baseRevision: 2, ops: [{ op: 'trim', id: 'c1', dur: 6 }] });
  off();
  assert.deepEqual(seen, [1, 2, 3]);
});

test('session: only one review at a time, and editing with nothing open is a clear 404', () => {
  assert.throws(() => timeline.apply({ ops: [{ op: 'remove', id: 'c1' }] }), (e) => e.status === 404);
  timeline.open(PLAN);
  assert.throws(() => timeline.apply({ ops: [{ op: 'trim', id: 'c1', dur: 6 }] }), (e) => e.status === 400 && e.code === 'revision_required');
  assert.throws(() => timeline.open(PLAN), (e) => e.code === 'busy');
  timeline.close();
  assert.equal(timeline.get(), null);
});

test('session: rendering a revision the person has not seen is refused', async () => {
  timeline.open(PLAN);
  const waiting = timeline.waitForDecision();
  timeline.apply({ baseRevision: 1, ops: [{ op: 'trim', id: 'c1', dur: 5 }] });
  assert.throws(() => timeline.decide({ action: 'render', baseRevision: 1 }), (e) => e.code === 'conflict' && e.timeline.revision === 2);
  assert.throws(() => timeline.decide({ action: 'fly', baseRevision: 2 }), /render.*cancel/);
  timeline.decide({ action: 'render', baseRevision: 2 });
  const verdict = await waiting;
  assert.equal(verdict.action, 'render');
  assert.equal(verdict.timeline.cuts[0].dur, 5);
});

test('session: cancel resolves as cancel; an aborted run rejects the wait instead of hanging', async () => {
  timeline.open(PLAN);
  const w = timeline.waitForDecision();
  timeline.decide({ action: 'cancel' });
  assert.equal((await w).action, 'cancel');
  timeline.close();
  timeline.open(PLAN);
  const ac = new AbortController();
  const aborted = timeline.waitForDecision(ac.signal);
  ac.abort();
  await assert.rejects(aborted, /aborted/);
});

// ---- the agent tools --------------------------------------------------------------------------

test('tools: timeline_get / timeline_edit let the agent edit the open timeline, and conflicts come back as data', async () => {
  const none = JSON.parse((await tools.executeTool('timeline_get', '{}', { cfg: {} })).content);
  assert.equal(none.open, false);

  timeline.open(PLAN);
  const got = JSON.parse((await tools.executeTool('timeline_get', '{}', { cfg: {} })).content);
  assert.equal(got.cuts.length, 3);

  const ok = await tools.executeTool('timeline_edit', JSON.stringify({ baseRevision: 1, ops: [{ op: 'trim', id: 'c2', dur: 1.5 }] }), { cfg: {} });
  assert.equal(ok.error, false);
  assert.equal(JSON.parse(ok.content).timeline.cuts[1].dur, 1.5);

  const stale = JSON.parse((await tools.executeTool('timeline_edit', JSON.stringify({ baseRevision: 1, ops: [{ op: 'remove', id: 'c1' }] }), { cfg: {} })).content);
  assert.equal(stale.ok, false);
  assert.equal(stale.conflict, true);
  assert.equal(stale.timeline.revision, 2);

  const bad = await tools.executeTool('timeline_edit', JSON.stringify({ baseRevision: 2, ops: [{ op: 'trim', id: 'zzz', dur: 1 }] }), { cfg: {} });
  assert.equal(bad.error, true);
  assert.match(bad.content, /no cut with id/);
});

test('tools: timeline_edit has no way to start the render', () => {
  const text = tools.PLATFORM_TOOLS.timeline_edit.description;
  assert.match(text, /cannot start the render/);
  assert.equal(typeof timeline.decide, 'function');
  assert.ok(!/decide|render now/i.test(JSON.stringify(tools.PLATFORM_TOOLS.timeline_edit.parameters)));
});

// ---- render tool plumbing ---------------------------------------------------------------------

function withMockFetch(impl, fn) {
  const orig = global.fetch;
  global.fetch = impl;
  return Promise.resolve().then(fn).finally(() => { global.fetch = orig; });
}
function jsonResponse(obj, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}

test('tools: render_video forwards worker progress (stage/detail) to ctx.onProgress, once per change', async () => {
  let polls = 0;
  const events = [];
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') return jsonResponse({ jobId: 'r1', status: 'queued', pollAfterMs: 10 });
    polls += 1;
    if (polls === 1) return jsonResponse({ status: 'running', progress: 0.2, stage: 'encoding', detail: 'segment 1/4' });
    if (polls === 2) return jsonResponse({ status: 'running', progress: 0.2, stage: 'encoding', detail: 'segment 1/4' });   // unchanged
    if (polls === 3) return jsonResponse({ status: 'running', progress: 0.6, stage: 'encoding', detail: 'segment 3/4' });
    return jsonResponse({ status: 'succeeded', progress: 1, stage: 'done', result: { video: '/abs/o.mp4', stub: false } });
  }, async () => {
    const res = await tools.executeTool('render_video', JSON.stringify({ shots: [], audio: null, noMusic: true }), { cfg: {}, onProgress: (p) => events.push(p) });
    assert.equal(res.error, false);
  });
  assert.deepEqual(events.map((e) => [e.progress, e.detail]), [[0.2, 'segment 1/4'], [0.6, 'segment 3/4'], [1, null]]);
  assert.equal(events[0].stage, 'encoding');
});

test('tools: render_video sends edited cuts (workspace paths resolved) and honours noMusic', async () => {
  fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
  let body = null;
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') { body = JSON.parse(opts.body); return jsonResponse({ jobId: 'r2', status: 'queued', pollAfterMs: 10 }); }
    return jsonResponse({ status: 'succeeded', result: { video: '/abs/o.mp4', stub: false } });
  }, async () => {
    await tools.executeTool('render_video', JSON.stringify({ cuts: [{ file: 'clips/a.mp4', start: 1, dur: 3 }], shots: [], audio: null, noMusic: true }), { cfg: { music: { enabled: true } } });
  });
  assert.deepEqual(body.cuts, [{ file: path.join(dir, 'clips/a.mp4'), start: 1, dur: 3 }]);
  assert.equal(body.music, undefined);                       // no automatic music pick when the person removed it
});

test('tools: aborting a run cancels the render job on the worker', async () => {
  const ac = new AbortController();
  const calls = [];
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    calls.push(`${opts.method || 'GET'} ${u.replace(/^.*:8102/, '')}`);
    if (u.endsWith('/jobs') && opts.method === 'POST') return jsonResponse({ jobId: 'r3', status: 'queued', pollAfterMs: 10 });
    if (u.endsWith('/cancel')) return jsonResponse({ status: 'running' });
    ac.abort();                                              // the browser went away while the encode was running
    return jsonResponse({ status: 'running', progress: 0.3 });
  }, async () => {
    const res = await tools.executeTool('render_video', JSON.stringify({ shots: [], audio: null, noMusic: true }), { cfg: { signal: ac.signal } });
    assert.equal(res.error, true);
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.ok(calls.includes('POST /jobs/r3/cancel'), calls.join(' | '));
});

test('tools: render_plan returns workspace-relative cuts from the worker', async () => {
  let sent = null;
  await withMockFetch(async (url, opts) => {
    assert.ok(String(url).endsWith('/plan'));
    sent = JSON.parse(opts.body);
    return jsonResponse({ cuts: [{ id: 0, file: path.join(dir, 'clips/a.mp4'), start: 0, dur: 4 }], total: 4, fps: 30, warnings: [] });
  }, async () => {
    const res = await tools.executeTool('render_plan', JSON.stringify({ shots: [{ file: 'clips/a.mp4' }], audio: null }), { cfg: {} });
    assert.equal(JSON.parse(res.content).cuts[0].file, 'clips/a.mp4');
  });
  assert.equal(sent.shots[0].file, path.join(dir, 'clips/a.mp4'));
});

// ---- Auto-Forge review gate -------------------------------------------------------------------

function afDeps(overrides = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      workDir: dir,
      resolveProvider: () => ({ id: 'default', type: 'ollama', endpoint: 'http://localhost:11434' }),
      sendChat: async () => ({ text: '# Hook\n\nBody of the script.\n' }),
      loadSkill: () => ({ id: 'yt-script', body: 'skill' }),
      executeTool: async (name, args, ctx) => {
        calls.push({ name, args: JSON.parse(args), ctx });
        if (name === 'tts_synth') return { content: JSON.stringify({ audio: 'voice.mp3', duration: 10 }) };
        if (name === 'render_plan') return { content: JSON.stringify({ cuts: PLAN.cuts, total: 10, fps: 30, warnings: [] }) };
        if (name === 'render_video') {
          if (ctx && ctx.onProgress) { ctx.onProgress({ progress: 0.5, stage: 'encoding', detail: 'segment 2/3' }); }
          return { content: JSON.stringify({ video: 'autoforge/x/video.mp4', stub: false }) };
        }
        return { content: '{}' };
      },
      findStockFootage: async () => ({ shots: PLAN.cuts.map((c) => ({ file: c.file, start: 0, end: 4 })), stub: false }),
      prepareFootage: ({ shots }) => ({ shots, count: shots.length }),
      resolveMusic: () => ({ file: 'music/bed.mp3', absolute: path.join(dir, 'music/bed.mp3'), volume: 0.12, duck: true, fadeSeconds: 2 }),
      generateThumbnail: async ({ outPath }) => ({ thumbnail: outPath, stub: true }),
      writeFile: () => {},
      ...overrides,
    },
  };
}
function collect() { const events = []; return { events, emit: (event, data) => events.push({ event, data }) }; }
const until = async (fn, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

test('autoforge: without review the render starts straight away and progress is streamed', async () => {
  const { deps, calls } = afDeps();
  const { events, emit } = collect();
  await runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, onQuestion: async () => UPLOAD_NO, deps });
  assert.ok(!calls.some((c) => c.name === 'render_plan'));
  assert.ok(!events.some((e) => e.event === 'timeline'));
  const prog = events.filter((e) => e.event === 'autoforge' && e.data.status === 'progress');
  assert.equal(prog.length, 1);
  assert.deepEqual([prog[0].data.id, prog[0].data.progress, prog[0].data.stage, prog[0].data.detail], ['render', 0.5, 'encoding', 'segment 2/3']);
});

test('autoforge: review pauses before the render, applies the edits, then renders exactly the edited cuts', async () => {
  const { deps, calls } = afDeps();
  const { events, emit } = collect();
  const run = runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, review: true, onQuestion: async () => UPLOAD_NO, deps });
  await until(() => timeline.get());                          // the gate is open
  assert.ok(!calls.some((c) => c.name === 'render_video'), 'must not render before the person decides');
  const opened = events.find((e) => e.event === 'timeline');
  assert.equal(opened.data.state, 'open');
  assert.equal(opened.data.timeline.cuts.length, 3);

  timeline.apply({ baseRevision: 1, ops: [{ op: 'remove', id: 'c2' }, { op: 'trim', id: 'c1', dur: 6 }, { op: 'settings', musicVolume: 0.3 }] });
  timeline.decide({ action: 'render', baseRevision: 2 });
  const res = await run;
  assert.equal(res.ok, true);

  const render = calls.find((c) => c.name === 'render_video').args;
  assert.deepEqual(render.cuts.map((c) => [c.file, c.dur]), [['clips/a.mp4', 6], ['clips/c.mp4', 3]]);
  assert.deepEqual(render.shots, []);
  assert.equal(render.musicVolume, 0.3);
  assert.equal(timeline.get(), null, 'the session is closed afterwards');
  assert.ok(events.some((e) => e.event === 'timeline' && e.data.state === 'closed'));
  assert.ok(events.filter((e) => e.event === 'timeline' && e.data.state === 'open').length >= 2, 'edits stream to the UI');
});

test('autoforge: removing the music in the review renders without any (and does not auto-pick one)', async () => {
  const { deps, calls } = afDeps();
  const { emit } = collect();
  const run = runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, review: true, onQuestion: async () => UPLOAD_NO, deps });
  await until(() => timeline.get());
  timeline.apply({ baseRevision: 1, ops: [{ op: 'settings', music: null }] });
  timeline.decide({ action: 'render', baseRevision: 2 });
  await run;
  const render = calls.find((c) => c.name === 'render_video').args;
  assert.equal(render.noMusic, true);
  assert.equal(render.music, undefined);
});

test('autoforge: cancelling the review stops before the render and closes the session', async () => {
  const { deps, calls } = afDeps();
  const { events, emit } = collect();
  const run = runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, review: true, onQuestion: async () => UPLOAD_NO, deps });
  await until(() => timeline.get());
  timeline.decide({ action: 'cancel' });
  const res = await run;
  assert.equal(res.ok, false);
  assert.equal(res.failedStep, 'render');
  assert.ok(!calls.some((c) => c.name === 'render_video'));
  assert.equal(timeline.get(), null);
  assert.ok(events.some((e) => e.event === 'autoforge' && e.data.status === 'error' && /cancelled/.test(e.data.error)));
});

test('autoforge: closing the browser while the timeline is open aborts the run and frees the session', async () => {
  const { deps } = afDeps();
  const { emit } = collect();
  const ac = new AbortController();
  const run = runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, review: true, signal: ac.signal, onQuestion: async () => UPLOAD_NO, deps });
  await until(() => timeline.get());
  ac.abort();
  const res = await run;
  assert.equal(res.ok, false);
  assert.equal(timeline.get(), null);
  assert.doesNotThrow(() => timeline.open(PLAN));            // the next run can open a review
});

test('autoforge: a review blocked by an open session leaves that session intact', async () => {
  const { deps } = afDeps();
  const { emit } = collect();
  timeline.open(PLAN);
  const waiting = timeline.waitForDecision();
  const res = await runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, review: true, onQuestion: async () => UPLOAD_NO, deps });
  assert.equal(res.ok, false);
  assert.equal(res.failedStep, 'render');
  assert.ok(timeline.get());
  assert.equal(timeline.get().revision, 1);
  timeline.decide({ action: 'cancel' });
  assert.equal((await waiting).action, 'cancel');
});

test('autoforge: review with placeholder footage (no files) skips the editor instead of hanging', async () => {
  const { deps, calls } = afDeps({ findStockFootage: async () => ({ shots: [{ start: 0, end: 5, query: 'x' }], stub: true }) });
  const { events, emit } = collect();
  const res = await runAutoForge({ idea: 'sunrise', cfg: { model: 'm' }, emit, review: true, onQuestion: async () => UPLOAD_NO, deps });
  assert.equal(res.ok, true);
  assert.ok(!calls.some((c) => c.name === 'render_plan'));
  assert.ok(events.some((e) => e.event === 'warning' && /timeline editor/.test(e.data.message)));
});

// ---- HTTP routes (the UI's side) -------------------------------------------------------------

test('http: the frame route proxies a JPEG thumbnail from the render worker', async () => {
  const { server } = require('../server');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const workerCalls = [];
  global.fetch = async (url, opts) => {
    if (new URL(String(url)).pathname === '/frame') {
      workerCalls.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'image/jpeg' : null },
        arrayBuffer: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]).buffer,
      };
    }
    return realFetch(url, opts);
  };
  try {
    const res = await realFetch(`${base}/api/autoforge/frame?file=clips/a.mp4&at=1&w=160`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0xff, 0xd8, 0xff, 0xd9]);
    assert.equal(new URL(workerCalls[0]).searchParams.get('w'), '160');
    assert.equal((await realFetch(`${base}/api/autoforge/frame`)).status, 400);
  } finally {
    global.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('http: the UI routes edit the same timeline, report conflicts as 409 with the latest, and gate the render on the seen revision', async () => {
  const { server } = require('../server');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    assert.deepEqual((await call('GET', '/api/autoforge/timeline')).body, { timeline: null });
    assert.equal((await call('POST', '/api/autoforge/timeline', { baseRevision: 1, ops: [{ op: 'remove', id: 'c1' }] })).status, 404);

    timeline.open(PLAN, { validateFile: (f) => { if (f.includes('..')) throw new Error('outside the workspace'); } });
    const waiting = timeline.waitForDecision();

    const noRevision = await call('POST', '/api/autoforge/timeline', { ops: [{ op: 'trim', id: 'c1', dur: 5 }] });
    assert.equal(noRevision.status, 400);
    assert.match(noRevision.body.error, /baseRevision/);

    const edited = await call('POST', '/api/autoforge/timeline', { baseRevision: 1, ops: [{ op: 'trim', id: 'c1', dur: 5 }] });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.timeline.revision, 2);

    const stale = await call('POST', '/api/autoforge/timeline', { baseRevision: 1, ops: [{ op: 'trim', id: 'c1', dur: 6 }] });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'conflict');
    assert.equal(stale.body.timeline.cuts[0].dur, 5);

    const bad = await call('POST', '/api/autoforge/timeline', { baseRevision: 2, ops: [{ op: 'insert', file: '../secret.mp4', dur: 2 }] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /outside the workspace/);
    assert.equal(bad.body.timeline.revision, 2);               // a rejected edit changes nothing

    const early = await call('POST', '/api/autoforge/timeline/decide', { action: 'render', baseRevision: 1 });
    assert.equal(early.status, 409);
    const verdict = await call('POST', '/api/autoforge/timeline/decide', { action: 'render', baseRevision: 2 });
    assert.equal(verdict.status, 200);
    assert.equal((await waiting).action, 'render');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
