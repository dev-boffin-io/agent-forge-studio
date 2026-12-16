'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { setup } = require('./helpers');
const { dir } = setup(); // sets the workspace before lib/* load

const tools = require('../lib/tools');
const platform = require('../lib/platform-tools.js');
const presets = require('../lib/blender-presets.js');
const pipeline = require('../lib/video-pipeline.js');

const ROOT = path.resolve(__dirname, '..');
const hasBin = (bin, args = ['-version']) => { try { return spawnSync(bin, args, { stdio: 'ignore' }).status === 0; } catch { return false; } };

function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, statusText: 'x', headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
}
async function withMockFetch(handler, fn) {
  const real = global.fetch;
  global.fetch = async (url, opts = {}) => handler(url, opts);
  try { await fn(); } finally { global.fetch = real; }
}

/* ---------------------------------------------------------------- presets */

test('the new tools are registered', () => {
  for (const name of ['blender_shot', 'video_pipeline']) {
    const t = tools.byName.get(name);
    assert.ok(t, name + ' missing');
    assert.equal(t.category, 'bash');
  }
  assert.deepEqual(tools.byName.get('blender_shot').parameters.required, ['preset']);
  assert.match(tools.byName.get('blender_info').description, /recommended/);
});

test('every preset is a valid scene for the Blender worker (checked by its own Python validator)', { skip: !hasBin('python3', ['--version']) }, () => {
  for (const { name } of presets.listPresets()) {
    const built = presets.buildPreset(name, { duration: 3, fps: 24, text: 'Hello' });
    const py = spawnSync('python3', ['-c', 'import sys,json;sys.path.insert(0,"workers/blender");import core;print(json.dumps(core.validate_scene(json.load(sys.stdin))))'],
      { cwd: ROOT, input: JSON.stringify(built.scene), encoding: 'utf8' });
    assert.equal(py.status, 0, `${name}: ${py.stderr}`);
    const warnings = JSON.parse(py.stdout);
    assert.deepEqual(warnings.filter((w) => /ignored|no camera|no objects/.test(w)), [], `${name}: ${warnings}`);
    assert.ok(built.scene.camera && built.scene.objects.length, name);
  }
});

test('preset frames follow duration and fps', () => {
  const b = presets.buildPreset('orb-reveal', { duration: 2, fps: 12 });
  const keys = b.scene.camera.animate;
  assert.deepEqual(keys.map((k) => k.frame), [1, 24]);
  assert.equal(b.duration, 2);
  assert.equal(presets.buildPreset('turntable', {}).duration, 4);
  assert.equal(presets.buildPreset('turntable', { shape: 'torus' }).scene.objects[0].type, 'torus');
  const t = presets.buildPreset('turntable', { file: '/w/car.glb' });
  assert.deepEqual([t.scene.objects[0].type, t.scene.objects[0].file], ['import', '/w/car.glb']);
});

test('preset mistakes say how to fix them', () => {
  assert.throws(() => presets.buildPreset('nope'), /Fix: use one of/);
  assert.throws(() => presets.buildPreset('orb-reveal', { color: 'orange' }), /Fix: use a hex string/);
  assert.throws(() => presets.buildPreset('turntable', { shape: 'dragon' }), /Fix: pick one of/);
  assert.throws(() => presets.buildPreset('title-3d', {}), /needs `text`/);
  assert.throws(() => presets.buildPreset('title-3d', { text: 'বাংলা' }), /non-Latin.*font/s);
  assert.doesNotThrow(() => presets.buildPreset('title-3d', { text: 'বাংলা', font: '/w/f.ttf' }));
});

/* ---------------------------------------------------------------- payload */

test('a scene sent as a JSON string is accepted, a broken one is explained', () => {
  const scene = { objects: [{ type: 'sphere', color: '#f00' }], camera: { location: [5, -5, 3], lookAt: [0, 0, 1] } };
  const p = platform.buildBlenderPayload({ scene: JSON.stringify(scene), preview: false, autoLimit: true });
  assert.deepEqual(p.scene, scene);
  assert.equal(p.preview, false);
  assert.equal(p.autoLimit, true);
  assert.throws(() => platform.buildBlenderPayload({ scene: '{"objects": [' }), /not valid JSON.*blender_shot/s);
  assert.throws(() => platform.buildBlenderPayload({ scene: '[1,2]' }), /must be a JSON object/);
  assert.throws(() => platform.buildBlenderPayload({ scene: 5 }), /must be a JSON object/);
  assert.equal(platform.buildBlenderPayload({ script: 'x=1' }).preview, undefined);
});

/* ---------------------------------------------------------------- blender_shot */

test('blender_shot builds the scene, resolves paths and returns the clip', async () => {
  let body;
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') { body = JSON.parse(opts.body); return jsonResponse({ jobId: 'j1', status: 'queued' }, 202); }
    if (u.endsWith('/jobs/j1')) return jsonResponse({ status: 'succeeded', progress: 1, result: { out: body.out, duration: 3, warnings: [] } });
    throw new Error('unexpected ' + u);
  }, async () => {
    const res = await platform.blenderShotExec({ preset: 'orb-reveal', color: '#ff0000', duration: 3, name: 'Intro Orb' }, { cfg: {} });
    assert.equal(body.scene.objects[0].color, '#ff0000');
    assert.equal(body.duration, 3);
    assert.equal(body.format, 'mp4');
    assert.equal(body.out.startsWith(path.join(dir, 'blender', 'intro-orb-')), true, body.out);
    assert.equal(body.preset, undefined);
    assert.equal(res.preset, 'orb-reveal');
    assert.equal(res.out.startsWith('blender/') || res.out.startsWith('blender' + path.sep), true);
  });
  const list = await tools.byName.get('blender_shot').exec({ preset: 'list' }, { cfg: {} });
  assert.equal(list.presets.length, 6);
});

test('blender_shot wait:false starts a job and returns its id', async () => {
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') return jsonResponse({ jobId: 'j9', status: 'queued' }, 202);
    throw new Error('should not poll');
  }, async () => {
    const res = await platform.blenderShotExec({ preset: 'floating-shapes', wait: false }, { cfg: {} });
    assert.equal(res.jobId, 'j9');
    assert.equal(res.preset, 'floating-shapes');
  });
});

test('the shot takes its length from the voiceover', { skip: !hasBin('ffprobe') }, async () => {
  // 2.5 s of 8 kHz mono 8-bit silence
  const n = 20000;
  const wav = Buffer.alloc(44 + n, 128);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + n, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
  wav.write('data', 36); wav.writeUInt32LE(n, 40);
  fs.writeFileSync(path.join(dir, 'vo-len.wav'), wav);
  const bodies = [];
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') { bodies.push(JSON.parse(opts.body)); return jsonResponse({ jobId: 'j2' }, 202); }
    return jsonResponse({ status: 'succeeded', result: { out: bodies[0].out } });
  }, async () => {
    const started = await tools.byName.get('blender_start').exec({ audio: 'vo-len.wav', scene: { objects: [{ type: 'cube' }], camera: { location: [5, -5, 3], lookAt: [0, 0, 0] } } }, { cfg: {} });
    assert.equal(bodies[0].duration, 2.5);
    assert.match(started.notes[0], /length of the audio \(2.5 s\)/);
    const shot = await platform.blenderShotExec({ preset: 'turntable', audio: 'vo-len.wav' }, { cfg: {} });
    assert.equal(bodies[1].duration, 2.5);
    assert.ok(shot.notes.length);
    await platform.blenderShotExec({ preset: 'turntable', audio: 'vo-len.wav', duration: 6 }, { cfg: {} });
    assert.equal(bodies[2].duration, 6);                         // an explicit duration wins
  });
});

/* ---------------------------------------------------------------- retry cap */

test('a tool family that fails three times in a row is stopped, then allowed again', async () => {
  let calls = 0;
  const ctx = { cfg: { toolRetryCooldownMs: 80, autoStartWorkers: false }, session: {} };
  const scene = { objects: [{ type: 'sphere' }], camera: { location: [5, -5, 3], lookAt: [0, 0, 1] } };
  await withMockFetch(async (url, opts) => {
    calls += 1;
    if (calls <= 4) return jsonResponse({ detail: 'scene rejected' }, 422);
    if (String(url).endsWith('/jobs') && opts.method === 'POST') return jsonResponse({ jobId: 'ok1' }, 202);
    return jsonResponse({ status: 'succeeded', result: { out: path.join(dir, 'blender', 'x.mp4') } });
  }, async () => {
    for (let i = 0; i < 3; i += 1) {
      const r = await platform.executeTool('blender_render', { scene }, ctx);
      assert.equal(r.error, true);
      assert.doesNotMatch(r.content, /stopped:/);
    }
    assert.equal(calls, 3);
    const blocked = await platform.executeTool('blender_start', { scene }, ctx);          // same family, other tool
    assert.match(blocked.content, /stopped: blender failed 3 times in a row/);
    assert.equal(blocked.retryStopped, true);
    assert.equal(calls, 3, 'the worker is not called while stopped');
    const other = await platform.executeTool('tts_synth', { text: '' }, ctx);              // another family is unaffected
    assert.doesNotMatch(other.content, /stopped:/);
    await new Promise((r) => setTimeout(r, 100));
    calls = 3;                                                                             // one more failure is allowed through, then success
    const again = await platform.executeTool('blender_render', { scene }, ctx);
    assert.equal(again.error, true);
    assert.doesNotMatch(again.content, /stopped:/);
    const good = await platform.executeTool('blender_render', { scene }, ctx);
    assert.equal(good.error, false);
    const after = await platform.executeTool('blender_render', { scene }, ctx);            // success cleared the counter
    assert.equal(after.error, false);
  });
});

test('malformed arguments do not count as failures, and the limit can be switched off', async () => {
  const ctx = { cfg: { toolRetryLimit: 2, autoStartWorkers: false }, session: {} };
  for (let i = 0; i < 4; i += 1) {
    const r = await platform.executeTool('blender_render', { scene: 'x', format: 5 }, ctx);   // format must be a string
    assert.match(r.content, /invalid arguments/);
  }
  assert.equal(platform.retryBlocked('blender_render', ctx), null);
  await withMockFetch(async () => jsonResponse({ detail: 'no' }, 422), async () => {
    const off = { cfg: { toolRetryLimit: 0, autoStartWorkers: false }, session: {} };
    for (let i = 0; i < 5; i += 1) {
      const r = await platform.executeTool('blender_render', { script: 'x=1' }, off);
      assert.doesNotMatch(r.content, /stopped:/);
    }
  });
});

/* ---------------------------------------------------------------- video_pipeline */

function fakeDeps(over = {}) {
  const calls = { tts: [], shot: [], render: [], captions: [], concat: [] };
  const files = new Set();
  const deps = {
    exists: (rel) => files.has(rel),
    duration: async (rel) => (rel.includes('voice-01') ? 3 : 4.5),
    tts: async (x) => { calls.tts.push(x); files.add(x.out); return { audio: x.out, duration: x.out.includes('voice-01') ? 3 : 4.5 }; },
    shot: async (x) => { calls.shot.push(x); files.add(x.out); return { out: x.out, duration: x.duration, warnings: [] }; },
    concat: async (list, out) => { calls.concat.push([list, out]); files.add(out); },
    captions: async (x) => { calls.captions.push(x); return { srt: x.out + '.srt' }; },
    render: async (x) => { calls.render.push(x); return { video: x.out, warnings: [] }; },
    ...over,
  };
  return { deps, calls, files };
}
const SCENES = [{ narration: 'One', preset: 'orb-reveal' }, { narration: 'Two', preset: 'turntable', shape: 'cube' }];

test('video_pipeline runs voice -> shot per scene, then captions and the final render', async () => {
  const { deps, calls } = fakeDeps();
  const progress = [];
  const res = await pipeline.runPipeline({ title: 'My Film', scenes: SCENES, lang: 'bn', quality: 'draft' }, { cfg: {}, onProgress: (p) => progress.push(p.stage) }, deps);
  assert.equal(res.ok, true);
  assert.equal(res.seconds, 7.5);
  assert.deepEqual(calls.tts.map((c) => c.text), ['One', 'Two']);
  assert.deepEqual(calls.shot.map((c) => c.duration), [3, 4.5]);                 // each shot is as long as its voice
  assert.deepEqual(calls.shot.map((c) => c.preset), ['orb-reveal', 'turntable']);
  assert.equal(calls.shot[1].shape, 'cube');
  assert.equal(calls.shot[0].quality, 'draft');
  assert.equal(calls.concat.length, 1);
  assert.equal(calls.captions[0].lang, 'bn');
  const r = calls.render[0];
  assert.deepEqual(r.shots.map((s) => [s.start, s.end]), [[0, 3], [0, 4.5]]);
  assert.equal(r.audio, calls.concat[0][1]);
  assert.equal(r.captions, calls.captions[0].out + '.srt');
  assert.equal(r.autoText, false);
  assert.match(res.dir, /^autoforge\/my-film-[0-9a-f]{8}$/);
  assert.equal(res.video, res.dir + '/final.mp4');
  assert.deepEqual(res.steps.map((s) => s.step), ['scene 1 voice', 'scene 1 shot', 'scene 2 voice', 'scene 2 shot', 'join voices', 'captions', 'render video']);
  assert.ok(res.steps.every((s) => s.status === 'ok'));
  assert.ok(progress.includes('render video'));
});

test('one scene needs no voice join; onScreenText and captions:false are honoured', async () => {
  const { deps, calls } = fakeDeps();
  const res = await pipeline.runPipeline({ scenes: [SCENES[0]], captions: false, onScreenText: true, out: 'films/a.mp4' }, { cfg: {} }, deps);
  assert.equal(calls.concat.length, 0);
  assert.equal(calls.captions.length, 0);
  assert.equal(calls.render[0].text, 'One');
  assert.equal(calls.render[0].autoText, undefined);
  assert.equal(calls.render[0].captions, undefined);
  assert.equal(res.video, 'films/a.mp4');
  assert.equal(res.steps.find((s) => s.step === 'join voices').status, 'skipped');
});

test('a failed step names itself, and repeating the call reuses what was finished', async () => {
  const f = fakeDeps();
  let shotCalls = 0;
  f.deps.shot = async (x) => {
    shotCalls += 1;
    if (x.out.includes('shot-02')) throw Object.assign(new Error('the preview frame is empty. Fix: lookAt'), { statusCode: 422 });
    f.files.add(x.out);
    return { out: x.out, duration: x.duration };
  };
  await assert.rejects(() => pipeline.runPipeline({ scenes: SCENES }, { cfg: {} }, f.deps), (e) => {
    assert.match(e.message, /stopped at "scene 2 shot"/);
    assert.match(e.message, /preview frame is empty/);
    assert.match(e.message, /SAME scenes/);
    assert.match(e.message, /scene 1 voice: ok; scene 1 shot: ok; scene 2 voice: ok/);
    assert.equal(e.steps.at(-1).status, 'failed');
    return true;
  });
  assert.equal(shotCalls, 2, 'a 422 is not retried');
  // second call: the broken scene now works, the finished work is reused
  f.deps.shot = async (x) => { shotCalls += 1; f.files.add(x.out); return { out: x.out, duration: x.duration }; };
  const ttsBefore = f.calls.tts.length;
  const res = await pipeline.runPipeline({ scenes: SCENES }, { cfg: {} }, f.deps);
  assert.equal(f.calls.tts.length, ttsBefore, 'voices are reused');
  assert.equal(shotCalls, 3, 'only the missing shot is rendered');
  assert.deepEqual(res.steps.filter((s) => s.status === 'reused').map((s) => s.step), ['scene 1 voice', 'scene 1 shot', 'scene 2 voice']);
  const fresh = await pipeline.runPipeline({ scenes: SCENES, resume: false }, { cfg: {} }, f.deps);
  assert.ok(fresh.steps.every((s) => s.status !== 'reused'));
});

test('temporary failures are retried, deterministic ones are not', async () => {
  const f = fakeDeps();
  let n = 0;
  f.deps.tts = async (x) => { n += 1; if (n === 1) throw Object.assign(new Error('worker busy'), { statusCode: 503 }); f.files.add(x.out); return { audio: x.out, duration: 2 }; };
  const res = await pipeline.runPipeline({ scenes: [SCENES[0]] }, { cfg: {} }, f.deps);
  assert.equal(n, 2);
  assert.equal(res.ok, true);
  assert.equal(pipeline.retryable(Object.assign(new Error('x'), { statusCode: 422 })), false);
  assert.equal(pipeline.retryable(new Error('fetch failed')), true);
  const g = fakeDeps();
  let m = 0;
  g.deps.tts = async () => { m += 1; throw new Error('voice refused'); };
  await assert.rejects(() => pipeline.runPipeline({ scenes: [SCENES[0]] }, { cfg: {} }, g.deps), /stopped at "scene 1 voice"/);
  assert.equal(m, 1);
});

test('captions failing never stops the video; a short render is reported', async () => {
  const f = fakeDeps({ captions: async () => { throw new Error('whisper is not installed'); } });
  f.deps.shot = async (x) => { f.files.add(x.out); return { out: x.out, duration: 2, warnings: ['CPU only: rendered the first 10s'] }; };
  const res = await pipeline.runPipeline({ scenes: SCENES }, { cfg: {} }, f.deps);
  assert.equal(res.ok, true);
  assert.equal(res.captions, null);
  assert.equal(f.calls.render[0].captions, undefined);
  assert.ok(res.warnings.some((w) => /captions skipped: whisper is not installed/.test(w)));
  assert.ok(res.warnings.some((w) => /scene 1: rendered 2 s for a 3 s voice/.test(w)));
  assert.equal(res.steps.find((s) => s.step === 'captions').status, 'skipped');
});

test('video_pipeline checks its input and can show a plan without rendering', async () => {
  const { deps, calls } = fakeDeps();
  const bad = [{}, { scenes: [] }, { scenes: [{ narration: '', preset: 'orb-reveal' }] }, { scenes: [{ narration: 'x' }] }, { scenes: Array(13).fill(SCENES[0]) }, { scenes: ['x'] }];
  for (const a of bad) await assert.rejects(() => pipeline.runPipeline(a, { cfg: {} }, deps), /scenes|narration|preset|too many/i, JSON.stringify(a).slice(0, 60));
  const plan = await pipeline.runPipeline({ scenes: SCENES, dryRun: true, title: 'x' }, { cfg: {} }, deps);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.plan.length, 2);
  assert.equal(calls.tts.length + calls.shot.length + calls.render.length, 0);
  const one = await pipeline.runPipeline({ narration: 'Solo', preset: 'orb-reveal' }, { cfg: {} }, deps);
  assert.equal(one.scenes, 1);
});
