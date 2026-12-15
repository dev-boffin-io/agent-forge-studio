'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const story = require('../lib/story-render');
const sp = require('../lib/scene-plan');
const defs = require('../lib/pipeline-defs');
const board = require('../lib/storyboard');
const composeLib = require('../lib/compose');
const tools = require('../lib/platform-tools');
const { runStudioFlow, visualCall, picturePrompt } = require('../lib/studio-flow');

const haveFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'story-test-'));

/* ---------- story-render: options and filter graph (no ffmpeg needed) ---------- */
test('story-render: frame size from aspect and resolution', () => {
  assert.deepEqual(story.frameSize({ aspect: '9:16' }), { W: 720, H: 1280 });
  assert.deepEqual(story.frameSize({ aspect: '16:9', resolution: 540 }), { W: 960, H: 540 });
  assert.deepEqual(story.frameSize({ width: 1001, height: 501 }), { W: 1002, H: 502 });   // always even
});

test('story-render: plan clamps and reports bad values instead of failing', () => {
  const { spec, warnings } = story.plan({ duration: 999, motion: 'spin', particles: 'lava', fps: 500, labels: [{ text: '  Na : 2, 8, 1 ', start: 0, end: 99 }, { text: '' }] });
  assert.equal(spec.duration, 60); assert.equal(spec.fps, 60); assert.equal(spec.motion, 'zoomIn'); assert.equal(spec.particles, 'none');
  assert.equal(spec.labels.length, 1); assert.equal(spec.labels[0].text, 'Na : 2, 8, 1'); assert.ok(spec.labels[0].end <= 60);
  assert.equal(warnings.length, 3);
});

test('story-render: the graph has a particle input only when particles are on', () => {
  const none = story.buildFilter(story.plan({ duration: 4, particles: 'none' }).spec);
  assert.ok(!none.includes('[1:v]') && none.includes('zoompan') && none.endsWith('[v]'));
  const rain = story.buildFilter(story.plan({ duration: 4, particles: 'rain', bloom: true, flicker: true }).spec);
  assert.ok(rain.includes('[1:v]crop=720:1280') && rain.includes('blend=all_mode=screen') && rain.includes('gblur') && rain.includes("eq=brightness='"));
  const withText = story.buildFilter(story.plan({ duration: 4 }).spec, { assFile: 'k.ass' });
  assert.ok(withText.includes('ass=k.ass'));
});

test('story-render: every motion has complete zoompan expressions, panning never leaves the picture', () => {
  for (const m of story.MOTIONS) {
    const e = story.motionExpr(m, 150, 0.14);
    assert.ok(e.z && e.x && e.y, m);
  }
  assert.match(story.motionExpr('panRight', 150, 0.14).x, /\(iw-iw\/zoom\)\*/);   // x stays inside 0 .. iw-iw/zoom
});

test('story-render: rejects a missing or non-image file before touching ffmpeg', async () => {
  await assert.rejects(story.render({ image: '/nope.png', out: '/tmp/x.mp4' }), /not found/);
  await assert.rejects(story.render({ image: '/tmp/a.txt', out: '/tmp/x.mp4' }), /must be png/);
});

/* ---------- story-render: a real clip ---------- */
test('story-render: one picture becomes a 9:16 clip of the exact length (rain + label + captions)', { skip: !haveFfmpeg }, async () => {
  const dir = tmp(); const img = path.join(dir, 'p.png'); const out = path.join(dir, 'clip.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'gradients=s=800x800:c0=0x203040:c1=0xd0a060:seed=3', '-frames:v', '1', img]);
  const r = await story.render({ image: img, out, duration: 1.6, aspect: '9:16', resolution: 360, motion: 'panLeft', particles: 'rain', bloom: 0.3, flicker: true, labels: [{ text: 'NaCl', start: 0.2, end: 1.2 }], caption: 'hello there' });
  assert.equal(r.width, 360); assert.equal(r.height, 640);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames,codec_type', '-show_entries', 'format=duration', '-of', 'json', out]).toString());
  const v = probe.streams.find((x) => x.codec_type === 'video');
  assert.equal(v.width, 360); assert.equal(v.height, 640); assert.equal(Number(v.nb_read_frames), 48);
  assert.ok(Math.abs(Number(probe.format.duration) - 1.6) < 0.1);
  assert.ok(!probe.streams.some((x) => x.codec_type === 'audio'));
});

/* ---------- plan: illustrated scenes ---------- */
test('scene plan: illustrated scenes get motion, particles, labels; style and characters are kept', () => {
  const plan = sp.normalizePlan({ style: 'painterly', characters: { sodium: 'boy with fire hair', '': 'x' }, scenes: [
    { narration: 'one', kind: 'illustrated', visual: { prompt: 'a boy', particles: 'rain', motion: 'panUp', labels: ['Na : 2, 8, 1', { text: 'a' }, 'b', 'c', 'd'] } },
    { narration: 'two', kind: 'illustrated', visual: { particles: 'ash' } },
    { narration: 'three', kind: 'illustrated', visual: { prompt: 'x' } },
  ] }, { videoType: 'story-explainer' });
  assert.equal(plan.style, 'painterly'); assert.deepEqual(Object.keys(plan.characters), ['sodium']);
  assert.equal(plan.scenes[0].visual.motion, 'panUp'); assert.equal(plan.scenes[0].visual.labels.length, 4);
  assert.equal(plan.scenes[1].visual.prompt, 'two'); assert.equal(plan.scenes[1].visual.particles, 'none');
  assert.notEqual(plan.scenes[1].visual.motion, plan.scenes[2].visual.motion);   // auto motions alternate
  assert.ok(plan.issues.some((i) => /without a prompt/.test(i)));
  assert.deepEqual(sp.validatePlan(plan), []);
  assert.equal(sp.fallbackPlan('One. Two.', { videoType: 'story-explainer' }).scenes[0].kind, 'illustrated');
});

test('story-explainer video type is registered and guessed', () => {
  assert.ok(defs.SCENE_KINDS.includes('illustrated'));
  assert.deepEqual(defs.resolveVideoType('story-explainer').kinds, ['illustrated', 'text']);
  assert.equal(defs.guessVideoType('Sodium and Chlorine love story'), 'story-explainer');
  assert.equal(defs.guessVideoType('সোডিয়াম আর ক্লোরিনের গল্প'), 'story-explainer');
  assert.equal(defs.guessVideoType('Overtime vs Salary'), 'cartoon-dialogue');
  const sys = sp.buildPlanPrompt({ idea: 'x', script: 'y', videoType: 'story-explainer' })[0].content;
  assert.match(sys, /illustrated/); assert.match(sys, /"style"/); assert.match(sys, /"characters"/);
});

test('picturePrompt: style + the look of the characters in the scene + the scene, no text in the picture', () => {
  const plan = { aspect: '9:16', style: 'painterly rainy street', characters: { boy: 'fire hair, yellow raincoat', girl: 'long green hair' } };
  const p = picturePrompt({ visual: { prompt: 'The boy waits under a shelter' } }, plan);
  assert.match(p, /^painterly rainy street\./); assert.match(p, /boy: fire hair, yellow raincoat/);
  assert.ok(!/girl: long green hair/.test(p));                          // she is not in this picture
  assert.match(p, /no text/);
  assert.match(picturePrompt({ visual: { prompt: 'x', characters: ['girl'] } }, plan), /girl: long green hair/);
});

test('visualCall: an illustrated scene with a picture goes to story_render with the exact duration and staggered labels', () => {
  const plan = { aspect: '9:16' };
  const c = visualCall({ kind: 'illustrated', visual: { image: 'g/a.png', motion: 'panLeft', particles: 'rain', bloom: 0.3, flicker: true, labels: [{ text: 'A' }, { text: 'B' }] } }, plan, 5.5, 'o.mp4');
  assert.equal(c.tool, 'story_render');
  assert.equal(c.args.image, 'g/a.png'); assert.equal(c.args.duration, 5.5); assert.equal(c.args.aspect, '9:16'); assert.equal(c.args.out, 'o.mp4');
  assert.ok(c.args.labels[1].start > c.args.labels[0].start);
  assert.equal(visualCall({ kind: 'illustrated', visual: { prompt: 'p' }, narration: 'n' }, plan, 4, 'o.mp4').tool, 'layer_render');   // no picture → text card
});

/* ---------- the whole flow with injected deps ---------- */
function storyDeps(dir, { failImages = false, cfgStudio = {} } = {}) {
  const calls = [];
  const sendChat = async (_p, { messages }) => {
    const sys = messages[0].content;
    if (/research step/.test(sys)) return { text: 'Promise: sodium and chlorine' };
    if (/video proposal/.test(sys)) return { text: '{"title":"Salt story","videoType":"story-explainer","aspect":"9:16","hook":"h","outline":["a"],"seconds":20}' };
    if (/scene planner/.test(sys)) return { text: JSON.stringify({ title: 'Salt story', style: 'painterly illustration, rainy street', characters: { sodium: 'boy with flame hair, yellow raincoat', chlorine: 'girl with long green hair' }, scenes: [
      { id: 's01', kind: 'illustrated', narration: 'He was dangerous.', visual: { prompt: 'sodium stands in the rain', characters: ['sodium'], particles: 'rain', bloom: 0.3, flicker: true, labels: ['Na : 2, 8, 1'] } },
      { id: 's02', kind: 'illustrated', narration: 'She was bitter.', visual: { prompt: 'chlorine walks through a crowd', characters: ['chlorine'], particles: 'dust' } },
      { id: 's03', kind: 'illustrated', narration: 'Together they became salt.', visual: { prompt: 'both hold hands on a bench', characters: ['sodium', 'chlorine'], particles: 'fireflies', labels: ['NaCl'] } },
    ] }) };
    return { text: 'Line one. Line two. Line three.' };
  };
  const executeTool = async (name, argsJson) => {
    const a = JSON.parse(argsJson || '{}'); calls.push([name, a]);
    if (name === 'topic_discover') return { content: 'research' };
    if (name === 'tts_synth') { fs.writeFileSync(a.out, 'a'); return { content: JSON.stringify({ audio: a.out, duration: 2 }) }; }
    if (name === 'image_generate') {
      if (failImages) return { error: true, content: 'error: no image provider configured' };
      return { content: JSON.stringify({ image: `${a.out}.png` }) };
    }
    if (['layer_render', 'scene_render', 'story_render'].includes(name)) { fs.mkdirSync(path.dirname(path.join(dir, a.out)), { recursive: true }); fs.writeFileSync(path.join(dir, a.out), 'v'); return { content: JSON.stringify({ out: a.out }) }; }
    return { content: '{}' };
  };
  const composed = [];
  return {
    calls, composed, cfg: { model: 'm', studio: cfgStudio },
    deps: {
      workDir: dir, resolve: () => ({ provider: { id: 'p' }, model: 'm' }), sendChat, loadSkill: (id) => ({ body: `skill-body:${id}` }), executeTool,
      findStockFootage: async () => ({ shots: [] }),
      probe: async (f) => ({ file: f, duration: /\.mp3$/.test(f) ? 2 : 4, size: 1, video: /\.mp4$/.test(f) ? { width: 720, height: 1280, fps: 30, duration: 4 } : null, audio: /\.mp3$/.test(f) ? { codec: 'mp3', channels: 1, duration: 2 } : null }),
      concatAudio: async (_p, out) => { fs.writeFileSync(out, 'voice'); },
      compose: async ({ outAbs, plan }) => { composed.push(plan); fs.mkdirSync(path.dirname(outAbs), { recursive: true }); fs.writeFileSync(outAbs, 'mp4'); return { video: outAbs, backend: 'native', warnings: [] }; },
      check: async () => ({ ok: true, issues: [], info: { duration: 6.75, video: { width: 720, height: 1280, fps: 30 }, audio: { codec: 'aac' } } }),
      generateThumbnail: async () => ({ stub: true }),
      writeFile: (p, c) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); },
    },
  };
}

test('studio flow, story-explainer: one picture per scene, then story_render, no cartoon/text renderer', async () => {
  const dir = tmp(); const f = storyDeps(dir);
  const res = await runStudioFlow({ idea: 'Sodium and Chlorine love story', cfg: f.cfg, emit() {}, deps: f.deps });
  assert.equal(res.ok, true); assert.equal(res.videoType, 'story-explainer');
  const names = f.calls.map((c) => c[0]);
  assert.equal(names.filter((n) => n === 'image_generate').length, 3);
  assert.equal(names.filter((n) => n === 'story_render').length, 3);
  assert.equal(names.filter((n) => n === 'layer_render' || n === 'scene_render').length, 0);
  const imgs = f.calls.filter((c) => c[0] === 'image_generate').map((c) => c[1]);
  assert.match(imgs[0].prompt, /painterly illustration, rainy street/); assert.match(imgs[0].prompt, /sodium: boy with flame hair/);
  assert.ok(!/chlorine: girl/.test(imgs[0].prompt)); assert.match(imgs[2].prompt, /sodium:.*chlorine:/);
  assert.ok(!('reference_images' in imgs[1]));                                    // consistency 'prompt' by default
  const rend = f.calls.filter((c) => c[0] === 'story_render').map((c) => c[1]);
  assert.ok(rend.every((a) => /-picture\.png$/.test(a.image) && a.duration === 2.25 && a.aspect === '9:16'));
  assert.deepEqual(rend.map((a) => a.particles), ['rain', 'dust', 'fireflies']);
  assert.equal(rend[0].labels[0].text, 'Na : 2, 8, 1'); assert.equal(rend[0].flicker, true);
  assert.equal(f.composed[0].style, 'painterly illustration, rainy street');      // the plan reaches the composer
  assert.ok(board.view(res.slug).scenes.every((s) => s.state === 'ready'));
});

test('studio flow, story-explainer: consistency "reference" sends the first picture to the later scenes', async () => {
  const dir = tmp(); const f = storyDeps(dir, { cfgStudio: { consistency: 'reference' } });
  await runStudioFlow({ idea: 'Sodium and Chlorine love story', cfg: f.cfg, emit() {}, deps: f.deps });
  const imgs = f.calls.filter((c) => c[0] === 'image_generate').map((c) => c[1]);
  assert.ok(!('reference_images' in imgs[0])); assert.match(imgs[1].reference_images[0], /s01-picture\.png$/); assert.match(imgs[2].reference_images[0], /s01-picture\.png$/);
});

test('studio flow, story-explainer: no image model → text cards, a clear note, and it stops retrying after two failures', async () => {
  const dir = tmp(); const f = storyDeps(dir, { failImages: true });
  const res = await runStudioFlow({ idea: 'Sodium and Chlorine love story', cfg: f.cfg, emit() {}, deps: f.deps });
  assert.equal(res.ok, true);
  const names = f.calls.map((c) => c[0]);
  assert.equal(names.filter((n) => n === 'story_render').length, 0);
  assert.equal(names.filter((n) => n === 'layer_render').length, 3);               // text cards keep the video whole
  assert.equal(names.filter((n) => n === 'image_generate').length, 4);             // 2 scenes x (try + 1 retry), then the third is skipped
  const notes = JSON.stringify(board.view(res.slug));
  assert.match(notes, /no picture/); assert.match(notes, /keeps failing/);
});

/* ---------- captions burned at compose ---------- */
function captionFixture(dir) {
  const plan = { aspect: '9:16', scenes: [
    { id: 's01', kind: 'illustrated', narration: 'One two three four.', duration: 4 },
    { id: 's02', kind: 'explainer', narration: 'Has its own text on screen.', duration: 3 },
    { id: 's03', kind: 'illustrated', narration: 'Five six seven eight.', duration: 4 },
  ] };
  const assets = { scenes: { s01: { clip: 'a.mp4', duration: 4 }, s02: { clip: 'b.mp4', duration: 3 }, s03: { clip: 'c.mp4', duration: 4 } } };
  return { plan, assets, outAbs: path.join(dir, 'final.mp4') };
}

test('captions: auto covers illustrated scenes only and starts each at its place on the timeline', () => {
  const dir = tmp(); const { plan, assets, outAbs } = captionFixture(dir);
  const r = composeLib.buildCaptionsAss({ plan, assets, cfg: {}, outAbs });
  assert.ok(r && r.file.endsWith('final.captions.ass') && r.count >= 4);
  const ass = fs.readFileSync(r.file, 'utf8');
  const starts = [...ass.matchAll(/^Dialogue: \d+,(\d+):(\d+):(\d+\.\d+),/gm)].map((m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  assert.ok(starts.some((t) => t < 1));                                          // scene 1 captions start at the beginning
  assert.ok(starts.some((t) => t >= 7));                                         // scene 3 starts after 4 s + 3 s
  assert.ok(!starts.some((t) => t > 4.1 && t < 6.9));                           // nothing while the explainer scene plays
  assert.ok(!/Has its own/.test(ass));
});

test('captions: true covers every scene, false and textAnimation.enabled=false cover none', () => {
  const dir = tmp(); const { plan, assets, outAbs } = captionFixture(dir);
  const all = composeLib.buildCaptionsAss({ plan, assets, cfg: { studio: { captions: true } }, outAbs });
  assert.match(fs.readFileSync(all.file, 'utf8'), /own/);
  assert.equal(composeLib.buildCaptionsAss({ plan, assets, cfg: { studio: { captions: false } }, outAbs }), null);
  assert.equal(composeLib.buildCaptionsAss({ plan, assets, cfg: { textAnimation: { enabled: false } }, outAbs }), null);
});

test('composeNative passes the captions file to render_video as overlayAss', async () => {
  const dir = tmp(); const { plan, assets, outAbs } = captionFixture(dir); const seen = [];
  const executeTool = async (name, json) => { seen.push([name, JSON.parse(json)]); return { content: JSON.stringify({ video: outAbs }) }; };
  const res = await composeLib.composeNative({ plan, assets, cfg: {}, outAbs, executeTool });
  assert.equal(seen[0][0], 'render_video'); assert.match(seen[0][1].overlayAss, /final\.captions\.ass$/); assert.ok(res.captions > 0);
  const off = []; await composeLib.composeNative({ plan, assets, cfg: { studio: { captions: false } }, outAbs, executeTool: async (n, j) => { off.push(JSON.parse(j)); return { content: JSON.stringify({ video: outAbs }) }; } });
  assert.equal(off[0].overlayAss, undefined);
});

/* ---------- guards ---------- */
test('scene_render refuses a scene longer than one beat of the script', async () => {
  const t = tools.TOOLS.find((x) => x.name === 'scene_render');
  await assert.rejects(t.exec({ scene: { background: { preset: 'room' } }, duration: 34 }, { cfg: {} }), /too long.*one scene per beat/);
  await assert.rejects(t.exec({ scene: { background: { preset: 'room' }, duration: 25 } }, { cfg: { sceneMaxSeconds: 20 } }), /too long/);
});

test('story_render is a registered long-running tool with a clear schema', () => {
  const t = tools.TOOLS.find((x) => x.name === 'story_render');
  assert.ok(t); assert.deepEqual(t.parameters.required, ['image', 'duration']);
  assert.ok(t.parameters.properties.particles.enum.includes('fireflies'));
});
