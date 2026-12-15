'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runStudioFlow, STEPS, TOTAL, visualCall } = require('../lib/studio-flow');
const sp = require('../lib/scene-plan');
const defs = require('../lib/pipeline-defs');
const board = require('../lib/storyboard');
const av = require('../lib/av-check');
const composeLib = require('../lib/compose');

const haveFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));

/* ---------- pipeline defs ---------- */
test('studio steps are the requested seven, in order', () => {
  assert.deepEqual(STEPS.map((s) => s.id), ['research', 'proposal', 'script', 'scene_plan', 'assets', 'edit', 'compose']);
  assert.equal(TOTAL, 7);
  assert.deepEqual(Object.keys(defs.VIDEO_TYPES).sort(), ['animated-explainer', 'cartoon-dialogue', 'cinematic', 'code-explainer', 'documentary-montage', 'story-explainer']);
});
test('guessVideoType', () => {
  assert.equal(defs.guessVideoType('Overtime vs Salary'), 'cartoon-dialogue');
  assert.equal(defs.guessVideoType('how linux boots'), 'animated-explainer');
  assert.equal(defs.guessVideoType('a python function that flips gravity'), 'code-explainer');
  assert.equal(defs.guessVideoType('quiet mountains'), 'cinematic');
});

/* ---------- scene plan ---------- */
test('extractJson tolerates fences, prose and braces in strings', () => {
  assert.deepEqual(sp.extractJson('sure!\n```json\n{"a":{"b":"}"}}\n```\nbye'), { a: { b: '}' } });
  assert.equal(sp.extractJson('no json here'), null);
  assert.equal(sp.extractJson('{"broken": '), null);
});
test('normalizePlan repairs kinds, ids, durations and reports issues', () => {
  const p = sp.normalizePlan({ scenes: [
    { id: 'a b!', kind: 'weird', narration: 'One two three four five six seven.' },
    { id: 'a b!', kind: 'explainer', narration: 'Steps.', visual: { steps: ['x', 'y'] }, duration: 99 },
    { narration: '' },
    { kind: 'code', narration: 'Code.', visual: { code: Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n') } },
  ] }, { videoType: 'animated-explainer' });
  assert.equal(p.scenes.length, 3);
  assert.equal(new Set(p.scenes.map((s) => s.id)).size, 3);
  assert.equal(p.scenes[0].kind, 'explainer');
  assert.equal(p.scenes[1].duration, sp.MAX_SCENE);
  assert.equal(p.scenes[2].visual.code.split('\n').length, 14);
  assert.ok(p.issues.length >= 2);
  assert.equal(p.aspect, '9:16');
  assert.deepEqual(sp.validatePlan(p), p.scenes[0].visual.steps.length ? [] : sp.validatePlan(p));
});
test('generateScenePlan retries once, then falls back to a sentence plan', async () => {
  let calls = 0;
  const bad = async () => { calls++; return { text: 'not json' }; };
  const plan = await sp.generateScenePlan({ idea: 'x', script: 'One. Two. Three.', videoType: 'cinematic', sendChat: bad, provider: {}, model: 'm' });
  assert.equal(calls, 2);
  assert.equal(plan.scenes.length, 3);
  assert.match(plan.issues[0], /fallback/);
  let n = 0;
  const good = async () => ({ text: n++ ? '{"scenes":[{"kind":"text","narration":"Hi there friend."}]}' : 'oops' });
  const p2 = await sp.generateScenePlan({ idea: 'x', script: 's', videoType: 'cinematic', sendChat: good, provider: {}, model: 'm' });
  assert.equal(p2.scenes[0].kind, 'text');
});
test('splitSentences handles Bengali danda', () => {
  assert.equal(sp.splitSentences('আমি যাই। তুমি এসো। [ON SCREEN: x] শেষ।').length, 3);
});

/* ---------- visualCall ---------- */
test('visualCall maps scene kinds to the right tool', () => {
  const plan = { aspect: '9:16', cast: { boss: { gender: 'male', age: 'adult' }, raju: { gender: 'male', age: 'adult' } } };
  const c = visualCall({ kind: 'cartoon', visual: { preset: 'room' }, narration: 'x' }, plan, 4, 'o.mp4');
  assert.equal(c.tool, 'scene_render'); assert.equal(c.args.duration, 4); assert.equal(c.args.scene.characters.length, 2);
  const e = visualCall({ kind: 'explainer', visual: { title: 'T', steps: ['a', 'b', 'c'] }, narration: 'x' }, plan, 6, 'o.mp4');
  assert.equal(e.tool, 'layer_render'); assert.equal(e.args.texts.length, 4); assert.equal(e.args.aspect, '9:16');
  assert.ok(e.args.texts.every((t) => t.start >= 0 && t.start < 6));
  const k = visualCall({ kind: 'code', visual: { file: 'a.js', code: 'a\n\nb' }, narration: 'x' }, plan, 5, 'o.mp4');
  assert.equal(k.args.texts.length, 3); assert.equal(k.args.texts[1].style, 'typewriter');
});

/* ---------- compose backends ---------- */
test('hyperframes needs an explicit command; remotion detects a missing project; compose falls back to native', async () => {
  const dir = tmp();
  const plan = { title: 't', aspect: '9:16', fps: 24, scenes: [{ id: 's01', kind: 'text', duration: 2, visual: {} }] };
  const assets = { voice: 'v.mp3', scenes: { s01: { clip: 'c.mp4', duration: 2 } } };
  await assert.rejects(composeLib.composeHyperframes({ plan, assets, cfg: {}, workDir: dir, outAbs: path.join(dir, 'o.mp4'), slug: 's' }), /compose\.hyperframes\.command/);
  assert.equal(composeLib.detectRemotion(path.join(dir, 'nope')).ok, false);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { remotion: '4' } }));
  assert.match(composeLib.detectRemotion(dir).reason, /npm install/);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  assert.equal(composeLib.detectRemotion(dir).ok, true);

  // hyperframes with an injected runner: quoted arguments stay intact, placeholders substituted, no shell
  let seen;
  const run = async (cmd, args) => { seen = { cmd, args }; fs.writeFileSync(args[args.length - 1], 'x'); return { code: 0, stdout: '', stderr: '' }; };
  const r = await composeLib.composeHyperframes({ plan, assets, cfg: { compose: { hyperframes: { command: 'hf render "{plan}" --label "two words" {out}' } } }, workDir: dir, outAbs: path.join(dir, 'o.mp4'), slug: 's', run });
  assert.equal(r.backend, 'hyperframes'); assert.equal(seen.cmd, 'hf'); assert.match(seen.args[1], /compose-plan\.json$/);
  assert.deepEqual(seen.args.slice(2, 4), ['--label', 'two words']); assert.match(seen.args[4], /o\.mp4$/);

  // native: cartoon scenes are contained (with a blurred fill) when the plan is vertical
  let renderArgs;
  const native = await composeLib.composeNative({ plan: { aspect: '9:16', scenes: [{ id: 's01', kind: 'cartoon', duration: 2 }] }, assets, cfg: {}, outAbs: 'o.mp4', executeTool: async (_name, args) => { renderArgs = JSON.parse(args); return { content: JSON.stringify({ video: 'final.mp4' }) }; } });
  assert.equal(native.backend, 'native'); assert.equal(renderArgs.cuts[0].fit, 'contain');

  // compose(): selected backend unusable -> native with a warning
  const executeTool = async () => ({ content: JSON.stringify({ video: 'final.mp4' }) });
  const res = await composeLib.compose({ plan, assets, cfg: { compose: { backend: 'remotion' } }, workDir: dir, outAbs: path.join(dir, 'o.mp4'), slug: 's', executeTool });
  assert.equal(res.backend, 'native'); assert.match(res.warnings[0], /remotion backend failed/);
  await assert.rejects(composeLib.composeNative({ plan, assets, cfg: {}, outAbs: 'o', executeTool: async () => ({ content: JSON.stringify({ stub: true }) }) }), /offline/);
});

test('remotion template matches its contract and the backend stages assets', async () => {
  const tpl = path.join(__dirname, '..', 'templates', 'remotion');
  const pkg = JSON.parse(fs.readFileSync(path.join(tpl, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies.remotion && pkg.scripts.render.includes('SceneVideo'));
  assert.match(fs.readFileSync(path.join(tpl, 'src', 'Root.tsx'), 'utf8'), /id="SceneVideo"/);
  const sceneSrc = fs.readFileSync(path.join(tpl, 'src', 'SceneVideo.tsx'), 'utf8');
  assert.match(sceneSrc, /staticFile/); assert.match(sceneSrc, /objectFit: 'contain'/); assert.match(sceneSrc, /blur\(28px\)/);

  const dir = tmp(); const work = path.join(dir, 'work'); const remotionDir = path.join(dir, 'remotion');
  fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(path.join(remotionDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(remotionDir, 'package.json'), JSON.stringify({ dependencies: { remotion: '4' } }));
  fs.writeFileSync(path.join(work, 'clip.mp4'), 'clip'); fs.writeFileSync(path.join(work, 'voice.mp3'), 'voice');
  const plan = { title: 't', aspect: '9:16', fps: 24, scenes: [{ id: 's01', kind: 'cartoon', duration: 2, visual: {} }] };
  const assets = { voice: 'voice.mp3', scenes: { s01: { clip: 'clip.mp4', duration: 2 } } };
  const staged = composeLib.stagePlanForRemotion({ plan, assets, workDir: work, remotionDir, slug: 's' });
  assert.equal(staged.audio, 'afs/s/voice.mp3'); assert.equal(staged.scenes[0].clip, 'afs/s/clip.mp4');
  assert.ok(fs.existsSync(path.join(remotionDir, 'public', 'afs', 's', 'clip.mp4')));

  let seen;
  const run = async (cmd, args, opts) => { seen = { cmd, args, opts }; fs.writeFileSync(args[4], 'x'); return { code: 0, stdout: '', stderr: '' }; };
  const out = path.join(dir, 'out.mp4');
  const res = await composeLib.composeRemotion({ plan, assets, cfg: { compose: { remotion: { dir: remotionDir } } }, workDir: work, outAbs: out, slug: 's', run });
  assert.equal(res.backend, 'remotion'); assert.equal(seen.cmd, 'npx'); assert.match(seen.args.join(' '), /remotion render src\/index\.ts SceneVideo/);
  const props = JSON.parse(fs.readFileSync(path.join(remotionDir, 'public', 'afs', 's', 'plan.json'), 'utf8'));
  assert.equal(props.plan.audio, 'afs/s/voice.mp3'); assert.equal(props.plan.scenes[0].clip, 'afs/s/clip.mp4');
});

/* ---------- av-check (real ffprobe/ffmpeg) ---------- */
test('av-check flags missing audio, wrong aspect and unreadable files', { skip: !haveFfmpeg }, async () => {
  const dir = tmp();
  const good = path.join(dir, 'good.mp4'); const mute = path.join(dir, 'mute.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-pix_fmt', 'yuv420p', good]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24', '-t', '2', '-pix_fmt', 'yuv420p', mute]);
  const ok = await av.check(good, { aspect: '9:16', expectDuration: 2 });
  assert.equal(ok.ok, true, av.summarize(ok));
  const bad = await av.check(mute, { aspect: '9:16' });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.issues.map((i) => i.code).sort(), ['aspect', 'no-audio']);
  assert.equal((await av.check(path.join(dir, 'missing.mp4'))).ok, false);
  const wrongLen = await av.check(good, { aspect: '9:16', expectDuration: 10 });
  assert.ok(wrongLen.issues.some((i) => i.code === 'duration'));
});

test('storyboard rehydrates a persisted board after a restart', () => {
  const bdir = path.join(tmp(), 'autoforge', 'persisted');
  fs.mkdirSync(bdir, { recursive: true });
  fs.writeFileSync(path.join(bdir, 'storyboard.json'), JSON.stringify({
    slug: 'persisted', idea: 'x', status: 'done', title: 'T', aspect: '9:16',
    scenes: [{ id: 's01', kind: 'text', narration: 'n', duration: 1, visual: { text: 'T' }, state: 'ready' }],
    final: 'autoforge/persisted/final.mp4', log: [],
  }));
  const loaded = board.load('persisted', bdir);
  assert.equal(loaded.status, 'done');
  const v = board.view('persisted');
  assert.equal(v.scenes[0].state, 'ready'); assert.equal(v.final, 'autoforge/persisted/final.mp4');
  assert.equal(board.load('../escape', bdir), null);
});

/* ---------- full flow with injected deps ---------- */
function flowDeps(dir, over = {}) {
  const calls = [];
  const written = {};
  const concatOpts = [];
  const loadedSkills = [];
  const sendChat = async (_p, { messages }) => {
    const sys = messages[0].content;
    if (/research step/.test(sys)) return { text: 'Promise: explain how Linux boots\nFacts: firmware → GRUB → kernel → initramfs' };
    if (/video proposal/.test(sys)) return { text: '{"title":"How Linux boots","videoType":"animated-explainer","aspect":"9:16","hook":"Why can the kernel not read your disk?","outline":["firmware","grub","kernel","initramfs"],"seconds":20}' };
    if (/scene planner/.test(sys)) return { text: JSON.stringify({ title: 'How Linux boots', scenes: [
      { id: 's01', kind: 'text', narration: 'Your PC wakes up.', visual: { text: 'BOOT' } },
      { id: 's02', kind: 'explainer', narration: 'Firmware then GRUB then kernel.', visual: { title: 'BOOT', steps: ['firmware', 'GRUB', 'kernel'] } },
      { id: 's03', kind: 'footage', narration: 'A disk spins.', visual: { query: 'hard drive' } },
    ] }) };
    return { text: 'Script line one. Script line two. Script line three.' };
  };
  const executeTool = async (name, argsJson) => {
    const a = JSON.parse(argsJson || '{}'); calls.push([name, a]);
    if (name === 'topic_discover') return { content: 'research' };
    if (name === 'tts_synth') { fs.writeFileSync(a.out, 'a'); return { content: JSON.stringify({ audio: a.out, duration: 2 }) }; }
    if (name === 'layer_render' || name === 'scene_render') { fs.mkdirSync(path.dirname(path.join(dir, a.out)), { recursive: true }); fs.writeFileSync(path.join(dir, a.out), 'v'); return { content: JSON.stringify({ out: a.out }) }; }
    return { content: '{}' };
  };
  return {
    calls, written, concatOpts, loadedSkills,
    deps: {
      workDir: dir, resolve: () => ({ provider: { id: 'p' }, model: 'm' }), sendChat, loadSkill: (id) => { loadedSkills.push(id); return { body: `skill-body:${id}` }; }, executeTool,
      findStockFootage: async () => ({ shots: [{ file: 'stock/a.mp4' }] }),
      probe: async (f) => ({ file: f, duration: /\.mp3$/.test(f) ? 2 : 4, size: 1, video: /\.mp4$/.test(f) ? { width: 1080, height: 1920, fps: 24, duration: 4 } : null, audio: /\.mp3$/.test(f) ? { codec: 'mp3', channels: 1, duration: 2 } : null }),
      concatAudio: async (_parts, out, opts) => { concatOpts.push(opts); fs.writeFileSync(out, 'voice'); },
      compose: async ({ outAbs }) => { fs.mkdirSync(path.dirname(outAbs), { recursive: true }); fs.writeFileSync(outAbs, 'mp4'); return { video: outAbs, backend: 'native', warnings: [] }; },
      check: async () => ({ ok: true, issues: [], info: { duration: 6.75, video: { width: 1080, height: 1920, fps: 24 }, audio: { codec: 'aac' } } }),
      generateThumbnail: async () => ({ stub: true }),
      writeFile: (p, c) => { written[p] = c; fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); },
      ...over,
    },
  };
}

test('studio flow runs all seven steps in order and fills the storyboard', async () => {
  const dir = tmp(); const { deps, calls, written, concatOpts, loadedSkills } = flowDeps(dir); const events = [];
  const res = await runStudioFlow({ idea: 'How Linux boots', cfg: { model: 'm' }, emit: (e, d) => events.push([e, d]), deps });
  assert.equal(res.ok, true);
  const done = events.filter(([e, d]) => e === 'autoforge' && d.status === 'done' && d.step >= 1 && d.id !== 'done').map(([, d]) => d.id);
  assert.deepEqual(done, STEPS.map((s) => s.id));
  assert.equal(res.videoType, 'animated-explainer');
  for (const f of ['research.md', 'proposal.json', 'script.md', 'scene_plan.json', 'assets.json', 'edit.json', 'check.json']) assert.ok(Object.keys(written).some((k) => k.endsWith(f)), `${f} written`);
  const tools = calls.map((c) => c[0]);
  assert.equal(tools.filter((t) => t === 'tts_synth').length, 3);
  assert.equal(tools.filter((t) => t === 'layer_render').length, 2);        // text + explainer; footage used stock
  const b = board.view(res.slug);
  assert.equal(b.status, 'done'); assert.ok(b.scenes.every((s) => s.state === 'ready')); assert.ok(b.final.endsWith('final.mp4'));
  const start = events.find(([, d]) => d && d.id === 'start')[1];
  assert.equal(start.steps.length, 7); assert.match(start.storyboard, /storyboard\.html\?slug=/);
  assert.ok(events.some(([e]) => e === 'storyboard'));
  assert.equal(res.plan.scenes.every((s) => s.duration === 2.25), true);    // 2s voice + 0.25 pad
  assert.equal(concatOpts[0].padSeconds, 0.25);                             // pad the audio track to match the timeline
  assert.ok(loadedSkills.includes('vid-research'));                          // research uses its skill
  assert.match(written['autoforge/how-linux-boots/research.md'], /Promise:/);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'autoforge', res.slug, 'storyboard.json'), 'utf8'));
  assert.equal(persisted.slug, res.slug); assert.equal(persisted.status, 'done');
  assert.ok(!JSON.stringify(persisted).includes(dir));                       // persisted board has no absolute workDir
});

test('a failing scene is marked and skipped; all failing halts at assets', async () => {
  const dir = tmp();
  let n = 0;
  const f1 = flowDeps(dir, { });
  const base = f1.deps.executeTool;
  f1.deps.executeTool = async (name, a, c) => { if (name === 'tts_synth' && ++n === 2) throw new Error('tts down'); return base(name, a, c); };
  const r1 = await runStudioFlow({ idea: 'partial run', cfg: { model: 'm' }, emit() {}, deps: f1.deps });
  assert.equal(r1.ok, true); assert.equal(r1.plan.scenes.length, 2);
  assert.equal(board.view(r1.slug).scenes.filter((s) => s.state === 'error').length, 1);

  const f2 = flowDeps(tmp());
  const b2 = f2.deps.executeTool;
  f2.deps.executeTool = async (name, a, c) => { if (name === 'tts_synth') throw new Error('tts down'); return b2(name, a, c); };
  const evs = [];
  const r2 = await runStudioFlow({ idea: 'all fail', cfg: { model: 'm' }, emit: (e, d) => evs.push(d), deps: f2.deps });
  assert.equal(r2.ok, false); assert.equal(r2.failedStep, 'assets');
  assert.ok(evs.some((d) => d && d.id === 'assets' && d.status === 'error'));
});

test('a failed audio/video check fails the compose step', async () => {
  const f = flowDeps(tmp(), { check: async () => ({ ok: false, issues: [{ level: 'error', code: 'no-audio', message: 'no audio stream' }], info: null }) });
  const r = await runStudioFlow({ idea: 'no audio', cfg: { model: 'm' }, emit() {}, deps: f.deps });
  assert.equal(r.ok, false); assert.equal(r.failedStep, 'compose');
});

test('proposal and compose gates stop the run when declined', async () => {
  const f = flowDeps(tmp());
  const r = await runStudioFlow({ idea: 'gated', cfg: { model: 'm', studio: { approveProposal: true } }, emit() {}, onQuestion: async () => 'No, stop', deps: f.deps });
  assert.equal(r.failedStep, 'proposal');
  const f2 = flowDeps(tmp());
  const r2 = await runStudioFlow({ idea: 'gated two', cfg: { model: 'm', studio: { reviewBeforeCompose: true } }, emit() {}, onQuestion: async () => 'Yes, compose', deps: f2.deps });
  assert.equal(r2.ok, true);
});

test('an idea and a model are required', async () => {
  await assert.rejects(runStudioFlow({ idea: ' ', cfg: { model: 'm' }, emit() {}, deps: {} }), /idea is required/);
  await assert.rejects(runStudioFlow({ idea: 'x', cfg: {}, emit() {}, deps: {} }), /no model selected/);
});
