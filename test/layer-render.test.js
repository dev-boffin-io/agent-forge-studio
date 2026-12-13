'use strict';

// layer-render — animated text + image layers on a transparent / solid / video background.
// Validation and the filter graph are checked without ffmpeg; the real renders run only where ffmpeg (with libass) exists.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const { setup } = require('./helpers');
const { dir: workspace } = setup(); // sets the workspace before lib/* load

const layer = require('../lib/layer-render');
const kt = require('../lib/kinetic-text');
const tools = require('../lib/tools');

/* ---------- environment ---------- */

const run = (args) => spawnSync('ffmpeg', ['-hide_banner', ...args], { encoding: 'utf8' });
const HAVE_FFMPEG = (() => { try { return run(['-version']).status === 0; } catch { return false; } })();
const FILTERS = HAVE_FFMPEG ? run(['-filters']).stdout : '';
const ENCODERS = HAVE_FFMPEG ? run(['-encoders']).stdout : '';
const HAVE_ASS = HAVE_FFMPEG && / ass +V->V/.test(FILTERS);
const HAVE_VP9 = HAVE_FFMPEG && /libvpx-vp9/.test(ENCODERS);
const HAVE_X264 = HAVE_FFMPEG && /libx264/.test(ENCODERS);
const skipReal = !HAVE_ASS ? 'ffmpeg with libass is not installed' : false;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'layer-test-'));

/** A small PNG with a solid orange disc and transparent corners. */
function writeLogo(file) {
  const { Canvas } = require('../lib/png');
  const c = new Canvas(64, 64);
  c.fillGradient([255, 120, 0], [255, 120, 0]);
  fs.writeFileSync(file, c.toPng());
}

/** One decoded frame as raw RGBA bytes. */
function frameRGBA(file, n, { vp9 = false } = {}) {
  const args = ['-v', 'error', ...(vp9 ? ['-c:v', 'libvpx-vp9'] : []), '-i', file, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'];
  return execFileSync('ffmpeg', args, { maxBuffer: 1 << 28 });
}
const alphaRange = (buf) => { let lo = 255; let hi = 0; for (let i = 3; i < buf.length; i += 4) { if (buf[i] < lo) lo = buf[i]; if (buf[i] > hi) hi = buf[i]; } return [lo, hi]; };
const px = (buf, w, x, y) => Array.from(buf.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));

const SHORT = [{ text: 'Short', start: 0.1, end: 0.9, style: 'pop' }];           // fits a 1-second clip
const TEXTS = [
  { text: 'Hello Forge', start: 0.1, end: 1.6, style: 'pop', look: 'neon' },
  { text: '50% FASTER', start: 1.6, end: 3, style: 'stamp', look: 'comic', y: 0.3 },
];

/* ---------- pure: colours, validation, graph ---------- */

test('ffmpeg list parsing accepts old and new filter flag widths', () => {
  const v7 = ' ... ass               V->V       Render ASS\n V..... libx264             H.264\n';
  const v8 = ' .. ass                V->V       Render ASS\n V..... libx264             H.264\n';
  for (const text of [v7, v8]) {
    const names = layer.parseListNames(text);
    assert.ok(names.has('ass'), 'the ass filter is found');
    assert.ok(names.has('libx264'), 'the libx264 encoder is found');
  }
});

test('parseBackground: colourless words, hex, names and a clear error', () => {
  for (const v of [undefined, null, '', 'transparent', 'None', 'colorless']) assert.equal(layer.parseBackground(v), null);
  assert.equal(layer.parseBackground('#1a2a6c'), '1a2a6c');
  assert.equal(layer.parseBackground('FA0'), 'ffaa00');
  assert.equal(layer.parseBackground('navy'), '0b1d51');
  assert.throws(() => layer.parseBackground('not-a-colour'), /not a colour/);
});

test('prepare: rejects empty, mp4-with-alpha and unknown style / look / animation', async () => {
  await assert.rejects(layer.prepare({}), /nothing to render/);
  await assert.rejects(layer.prepare({ texts: TEXTS, format: 'mp4' }), /MP4 cannot hold transparency/);
  await assert.rejects(layer.prepare({ texts: [{ text: 'x', style: 'spin' }] }), /not one of pop/);
  await assert.rejects(layer.prepare({ texts: [{ text: 'x', look: 'glitter' }] }), /not one of clean, neon/);
  await assert.rejects(layer.prepare({ texts: [{ text: 'x', color: 'blue-ish' }] }), /hex colour/);
  await assert.rejects(layer.prepare({ texts: [{ text: 'x', start: 2, end: 1 }] }), /must be after its start/);
  await assert.rejects(layer.prepare({ texts: [{ text: 'x', start: 5 }], duration: 3 }), /after the end/);
  await assert.rejects(layer.prepare({ texts: [{ text: 'x' }], duration: 9999 }), /limit/);
  await assert.rejects(layer.prepare({ images: [{ file: '/nope/a.svg' }] }), /SVG is not read directly/);
  await assert.rejects(layer.prepare({ images: [{ file: '/nope/missing.png' }] }), /file not found/);
});

test('prepare: sizes, defaults, per-script typewriter fallback and clipping warnings', async () => {
  const d = tmp();
  const logo = path.join(d, 'logo.png'); writeLogo(logo);
  const s = await layer.prepare({ texts: [{ text: 'মহাকাশ কীভাবে কাজ করে', style: 'typewriter' }, { text: 'two', start: 5, end: 99 }], images: [{ file: logo, animation: 'pop' }], aspect: '9:16', resolution: 720, duration: 6, background: '#102030', font: 'Test Font' });
  assert.equal(s.mode, 'solid'); assert.equal(s.format, 'mp4');
  assert.deepEqual([s.width, s.height], [720, 1280]);
  assert.equal(s.texts[0].style, 'wordPop');                         // complex script → never a per-letter typewriter
  assert.equal(s.texts[1].end, 6);                                   // cut to the clip
  assert.ok(s.warnings.some((w) => /typewriter/.test(w)) && s.warnings.some((w) => /cut to end/.test(w)));
  assert.equal(s.images[0].end, 6);                                  // open-ended image lasts the whole clip
  const t = await layer.prepare({ texts: TEXTS });
  assert.equal(t.mode, 'transparent'); assert.equal(t.format, 'webm');
  assert.ok(t.duration > 3 && t.duration < 3.5);                     // last end + a small tail
  fs.rmSync(d, { recursive: true, force: true });
});

test('buildGraph: transparent text recovers alpha from a black and a white render; solid and over do not', async () => {
  const d = tmp();
  const logo = path.join(d, 'logo.png'); writeLogo(logo);
  const T = await layer.prepare({ texts: TEXTS, images: [{ file: logo, animation: 'slideFromLeft' }], font: 'F', resolution: 360 });
  const gT = layer.buildGraph(T);
  assert.match(gT.graph, /blend=all_mode=subtract/); assert.match(gT.graph, /unpremultiply/); assert.match(gT.graph, /alphamerge/);
  assert.equal((gT.graph.match(/ass=k\.ass/g) || []).length, 2);     // black pass + white pass
  assert.ok(gT.inputs.some((i) => /color=c=black@0\.0:.*,format=rgba$/.test(i.join(' '))), 'the transparent canvas must carry format=rgba inside the lavfi string');
  assert.match(gT.graph, /slideFromLeft|pow\(1-clip/);                // eased slide expression
  assert.equal(gT.out, 'out');

  const S = await layer.prepare({ texts: TEXTS, images: [{ file: logo, animation: 'kenburns' }], background: 'navy', font: 'F', resolution: 360 });
  const gS = layer.buildGraph(S);
  assert.equal((gS.graph.match(/ass=k\.ass/g) || []).length, 1);
  assert.doesNotMatch(gS.graph, /unpremultiply/);
  assert.ok(gS.inputs.some((i) => /color=c=0x0b1d51:.*,format=rgba$/.test(i.join(' '))));   // exact colour, kept as RGBA
  assert.match(gS.graph, /eval=frame/);                              // kenburns scales per frame

  const noText = layer.buildGraph(await layer.prepare({ images: [{ file: logo }], resolution: 360 }));
  assert.doesNotMatch(noText.graph, /ass=/); assert.match(noText.graph, /\[mix0\]format=rgba\[out\]/);
  const fonts = layer.buildGraph({ ...S, fontsDir: '/tmp/my fonts' });
  assert.match(fonts.graph, /fontsdir='\/tmp\/my fonts'/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('defaultOut names a fresh file by format and a folder for png-seq', () => {
  assert.match(layer.defaultOut({ name: 'My Intro!' }, '/w/layers'), /my-intro-[a-z0-9]+\.webm$/);
  assert.match(layer.defaultOut({ background: '#fff' }, '/w'), /\.mp4$/);
  assert.doesNotMatch(layer.defaultOut({ format: 'png-seq' }, '/w'), /\.[a-z]+$/);
});

test('kinetic looks: clean is unchanged, neon adds a glow layer, colour/placement/size override', () => {
  const base = { start: 0, end: 2, text: 'Look', style: 'pop' };
  const clean = kt.buildAss([base], { width: 1280, height: 720 }).ass;
  assert.equal(clean, kt.buildAss([{ ...base, look: 'clean' }], { width: 1280, height: 720 }).ass);
  assert.match(clean, /PlayResX: 1280\nPlayResY: 720/);
  const neon = kt.buildAss([{ ...base, look: 'neon' }], { width: 1280, height: 720 }).ass;
  assert.equal((neon.match(/^Dialogue:/gm) || []).length, 2);
  assert.match(neon, /Dialogue: 0,.*\\be6/);
  const placed = kt.buildAss([{ ...base, style: 'wipe', x: 0.25, y: 0.1, size: 2, color: '#00ff88' }], { width: 1000, height: 1000, font: 'DejaVu Sans' }).ass;
  assert.match(placed, /\\pos\(250,100\)/); assert.match(placed, /\\1c&H88FF00&/); assert.match(placed, /Style: Main,DejaVu Sans,/);
  assert.equal(kt.assColor('nope'), null);
  for (const look of kt.LOOKS) for (const style of kt.STYLES) assert.ok(!/NaN|undefined/.test(kt.buildAss([{ ...base, style, look }], { aspect: '16:9' }).ass), `${look}/${style}`);
});

/* ---------- real renders ---------- */

test('transparent webm keeps real alpha: empty at the start, text and image opaque later', { skip: skipReal || (!HAVE_VP9 && 'libvpx-vp9 missing') }, async () => {
  const d = tmp(); const logo = path.join(d, 'logo.png'); writeLogo(logo);
  const out = path.join(d, 'a.webm');
  const r = await layer.render({ texts: TEXTS, images: [{ file: logo, start: 0.2, end: 2.8, x: 0.8, y: 0.25, width: 0.2, animation: 'pop' }], format: 'webm', resolution: 360, fps: 24, out });
  assert.equal(r.transparent, true); assert.equal(r.mode, 'transparent'); assert.equal(r.out, out);
  assert.deepEqual([r.width, r.height], [640, 360]);
  const first = frameRGBA(out, 0, { vp9: true }); assert.deepEqual(alphaRange(first), [0, 0]);   // nothing yet → fully transparent
  const mid = frameRGBA(out, 24, { vp9: true }); const [lo, hi] = alphaRange(mid);
  assert.equal(lo, 0); assert.ok(hi >= 250, 'text / image reach full opacity');
  const [r0, g0, b0, a0] = px(mid, 640, Math.round(640 * 0.8), Math.round(360 * 0.25));         // the orange image
  assert.ok(a0 > 240 && r0 > 200 && g0 > 80 && g0 < 170 && b0 < 60, `image pixel ${[r0, g0, b0, a0]}`);
  assert.ok(!fs.readdirSync(d).some((f) => f.includes('.partial')), 'no temp file left behind');
  fs.rmSync(d, { recursive: true, force: true });
});

test('png-seq: RGBA frames + layer.json; a second run into the same folder replaces the frames', { skip: skipReal }, async () => {
  const d = tmp(); const out = path.join(d, 'frames');
  const r = await layer.render({ texts: TEXTS, format: 'png-seq', resolution: 360, fps: 12, duration: 2, out });
  assert.equal(r.format, 'png-seq'); assert.equal(r.frames, 24);
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'layer.json'), 'utf8'));
  assert.equal(meta.alpha, true); assert.equal(meta.fps, 12); assert.equal(meta.frames, 24);
  const files = fs.readdirSync(out).filter((f) => f.endsWith('.png'));
  assert.equal(files.length, 24); assert.ok(files.includes('frame_00001.png'));
  const buf = frameRGBA(path.join(out, 'frame_00012.png'), 0); const [lo, hi] = alphaRange(buf);
  assert.ok(lo === 0 && hi === 255);
  await layer.render({ texts: SHORT, format: 'png-seq', resolution: 360, fps: 10, duration: 1, out });
  assert.equal(fs.readdirSync(out).filter((f) => f.endsWith('.png')).length, 10);
  fs.writeFileSync(path.join(out, 'notes.txt'), 'mine');
  await assert.rejects(layer.render({ texts: SHORT, format: 'png-seq', resolution: 360, duration: 1, out }), /already contains other files/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('any solid colour behind the image and text, exact in png frames', { skip: skipReal }, async () => {
  const d = tmp(); const logo = path.join(d, 'logo.png'); writeLogo(logo);
  const out = path.join(d, 'solid');
  await layer.render({ texts: TEXTS, images: [{ file: logo, x: 0.5, y: 0.8, width: 0.15, animation: 'fade' }], background: '#1a2a6c', format: 'png-seq', resolution: 360, fps: 10, duration: 2, out });
  const buf = frameRGBA(path.join(out, 'frame_00010.png'), 0);
  assert.deepEqual(alphaRange(buf), [255, 255]);                       // opaque
  assert.deepEqual(px(buf, 640, 4, 4), [0x1a, 0x2a, 0x6c, 255]);       // the exact colour in a corner
  fs.rmSync(d, { recursive: true, force: true });
});

test('mp4 on a colour and burned onto an existing video (audio kept)', { skip: skipReal || (!HAVE_X264 && 'libx264 missing') }, async () => {
  const d = tmp();
  const solid = path.join(d, 's.mp4');
  const r = await layer.render({ texts: TEXTS, background: 'navy', resolution: 360, out: solid });
  assert.equal(r.format, 'mp4'); assert.ok(fs.statSync(solid).size > 1000);
  const base = path.join(d, 'base.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=3', '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', base]);
  const over = path.join(d, 'o.mp4');
  const o = await layer.render({ texts: TEXTS, over: base, out: over });
  assert.equal(o.mode, 'over'); assert.deepEqual([o.width, o.height], [640, 360]); assert.equal(o.fps, 25);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', over], { encoding: 'utf8' }).stdout;
  assert.match(probe, /video/); assert.match(probe, /audio/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('merge: an alpha webm / png folder goes onto a video and leaves transparent areas untouched', { skip: skipReal || (!(HAVE_VP9 && HAVE_X264) && 'libvpx-vp9 / libx264 missing') }, async () => {
  const d = tmp();
  const base = path.join(d, 'base.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', base]);
  const webm = path.join(d, 'l.webm');
  await layer.render({ texts: [{ text: 'MERGED', start: 0.5, end: 2.5, style: 'stamp', look: 'gold' }], format: 'webm', width: 640, height: 360, fps: 25, duration: 3, out: webm });
  const merged = path.join(d, 'm.mp4');
  const m = await layer.merge({ base, layer: webm, out: merged });
  assert.deepEqual([m.width, m.height], [640, 360]);
  const a = frameRGBA(base, 0); const b = frameRGBA(merged, 0);       // before the text starts the picture is the original
  let diff = 0; for (let i = 0; i < a.length; i += 4) diff += Math.abs(a[i] - b[i]);
  assert.ok(diff / (a.length / 4) < 6, `mean difference ${diff / (a.length / 4)}`);
  const withText = frameRGBA(merged, 40); const plain = frameRGBA(base, 40);
  let changed = 0; for (let i = 0; i < plain.length; i += 4) if (Math.abs(plain[i] - withText[i]) > 40) changed++;
  assert.ok(changed > 500, 'the text is on the video');
  const seq = path.join(d, 'seq');
  await layer.render({ texts: TEXTS, format: 'png-seq', width: 640, height: 360, fps: 25, duration: 2, out: seq });
  const m2 = await layer.merge({ base, layer: seq, out: path.join(d, 'm2'), start: 0.5 });
  assert.match(m2.out, /m2\.mp4$/); assert.ok(m2.bytes > 1000);
  await assert.rejects(layer.merge({ base, layer: path.join(d, 'nope.webm'), out: path.join(d, 'x.mp4') }), /layer not found/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('an aborted render stops and leaves no partial file', { skip: skipReal || (!HAVE_X264 && 'libx264 missing') }, async () => {
  const d = tmp(); const out = path.join(d, 'long.mp4');
  const ac = new AbortController();
  const p = layer.render({ texts: [{ text: 'slow', start: 0, end: 50 }], background: '#000', resolution: 1080, fps: 60, duration: 120, out }, { signal: ac.signal });
  setTimeout(() => ac.abort(), 700);
  await assert.rejects(p, /cancelled/);
  assert.ok(!fs.existsSync(out)); assert.ok(!fs.readdirSync(d).some((f) => f.includes('.partial')));
  fs.rmSync(d, { recursive: true, force: true });
});

test('background job: start, poll to success, cancel a running one', { skip: skipReal }, async () => {
  const d = tmp(); const out = path.join(d, 'job');
  const id = layer.startJob('render', { texts: SHORT, format: 'png-seq', resolution: 360, fps: 10, duration: 1, out });
  let job; for (let i = 0; i < 100; i++) { job = layer.jobStatus(id); if (job.status !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(job.status, 'succeeded'); assert.equal(job.result.frames, 10); assert.equal(job.progress, 1);
  assert.equal(layer.jobStatus('nope'), null);
  const slow = layer.startJob('render', { texts: [{ text: 'x', start: 0, end: 50 }], background: '#000', format: 'png-seq', resolution: 1080, fps: 60, duration: 100, out: path.join(d, 'slow') });
  layer.jobStatus(slow, { cancel: true });
  for (let i = 0; i < 100; i++) { job = layer.jobStatus(slow); if (job.status !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(job.status, 'cancelled');
  fs.rmSync(d, { recursive: true, force: true });
});

/* ---------- tools ---------- */

test('tools: layer_* are registered, resolve paths inside the workspace and return relative paths', { skip: skipReal }, async () => {
  for (const n of ['layer_render', 'layer_start', 'layer_status', 'layer_merge']) assert.ok(tools.byName.get(n), n);
  const res = await tools.executeTool('layer_render', JSON.stringify({ texts: SHORT, format: 'png-seq', resolution: 360, fps: 10, duration: 1, out: 'layers/t1' }), { cfg: {} });
  assert.ok(!res.error, res.content);
  const body = JSON.parse(res.content);
  assert.equal(body.out, 'layers/t1'); assert.equal(body.frames, 10); assert.equal(body.transparent, true);
  assert.ok(fs.existsSync(path.join(workspace, 'layers', 't1', 'frame_00001.png')));

  const def = await tools.executeTool('layer_render', JSON.stringify({ texts: SHORT, background: 'transparent', format: 'png-seq', resolution: 360, duration: 1, name: 'My Title' }), { cfg: {} });
  assert.match(JSON.parse(def.content).out, /^layers\/my-title-[a-z0-9]+$/);

  const bad = await tools.executeTool('layer_render', JSON.stringify({ texts: TEXTS, images: [{ file: '../../outside.png' }] }), { cfg: {} });
  assert.ok(bad.error); assert.match(bad.content, /outside the working directory|\.\.|escape/i);
  const mp4 = await tools.executeTool('layer_render', JSON.stringify({ texts: TEXTS, format: 'mp4' }), { cfg: {} });
  assert.ok(mp4.error); assert.match(mp4.content, /MP4 cannot hold transparency/);

  const started = JSON.parse((await tools.executeTool('layer_start', JSON.stringify({ texts: SHORT, format: 'png-seq', resolution: 360, fps: 10, duration: 1, out: 'layers/t2' }), { cfg: {} })).content);
  assert.ok(started.jobId && started.out === 'layers/t2');
  let st; for (let i = 0; i < 100; i++) { st = JSON.parse((await tools.executeTool('layer_status', JSON.stringify({ jobId: started.jobId }), { cfg: {} })).content); if (st.status !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(st.status, 'succeeded'); assert.equal(st.result.out, 'layers/t2');
  const none = await tools.executeTool('layer_status', JSON.stringify({ jobId: 'zzz' }), { cfg: {} });
  assert.ok(none.error);
});
