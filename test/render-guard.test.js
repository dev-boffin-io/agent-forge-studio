'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup } = require('./helpers');
setup();

const guard = require('../lib/render-guard');
const tools = require('../lib/tools');

const ROMAN = 'Kya aapka Android sirf scrolling aur games ke liye hai? Ab nahi! vm-forge ke saath, apne phone ko banao ek Linux powerhouse! Bina root, bina tension.';
const BN = 'তুমি ছবি দিয়ে ভিডিও বানাতে পারবে এবং সুন্দর করে সাজাতে পারবে';
const EN = 'Run Linux virtual machines on your Android phone without root and with full speed today';

test('romanized Hindi/Bengali is refused for TTS; native script and English pass', () => {
  assert.equal(guard.checkNarration(ROMAN, {}).ok, false);
  assert.match(guard.checkNarration(ROMAN, {}).message, /native|script/i);
  assert.equal(guard.checkNarration(BN, {}).ok, true);
  assert.equal(guard.checkNarration(EN, {}).ok, true);
  assert.equal(guard.checkNarration('Ami tumi amar bhalo ache kore hobe jonno sathe', {}).ok, false);
  // explicit escape hatches
  assert.equal(guard.checkNarration(ROMAN, { lang: 'en' }).ok, true);
  assert.equal(guard.checkNarration(ROMAN, { allowRomanized: true }).ok, true);
  assert.equal(guard.checkNarration(ROMAN, { voice: 'hi-IN-MadhurNeural' }).ok, true);
});

test('tts_synth throws before calling any worker for romanized narration', async () => {
  const t = tools.PLATFORM_TOOLS.tts_synth;
  await assert.rejects(() => t.exec({ text: ROMAN }, { cfg: { autoStartWorkers: false, ttsWorkerUrl: 'http://127.0.0.1:1' } }), /romanized|English letters/i);
});

test('coverAllAssets adds every missing picture and keeps the total length', () => {
  const all = ['/d/1.png', '/d/2.png', '/d/3.png', '/d/4.png'];
  const r = guard.coverAllAssets([{ file: '/d/1.png', start: 0, dur: 4 }, { file: '/d/3.png', start: 4, dur: 6 }], all);
  assert.equal(r.added.length, 2);
  assert.deepEqual(r.cuts.map((c) => path.basename(c.file)), ['1.png', '2.png', '3.png', '4.png']);
  assert.ok(Math.abs(r.cuts.reduce((a, c) => a + c.dur, 0) - 10) < 0.01);
  const same = guard.coverAllAssets([{ file: '/d/1.png', dur: 5 }], ['/d/1.png']);
  assert.equal(same.added.length, 0);
  // a timeline with video clips is not re-balanced
  const mixed = guard.coverAllAssets([{ file: '/d/a.mp4', dur: 5 }], all);
  assert.equal(mixed.added.length, 0);
});

test('voice sidecar round trip works for .mix.mp3 too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-'));
  const mp3 = path.join(dir, 'v.mp3');
  assert.equal(guard.writeVoiceSidecar(mp3, { duration: 9, lines: [{ text: 'a b', start: 0, end: 4 }, { text: 'c d', start: 4.5, end: 9 }] }, 'a b. c d.'), true);
  const side = guard.readVoiceSidecar(path.join(dir, 'v.mix.mp3'));
  assert.equal(side.lines.length, 2);
  assert.equal(side.duration, 9);
});

test('prepareRender burns text in automatically from the voice sidecar and covers all pictures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-'));
  const pics = path.join(dir, 'pics'); fs.mkdirSync(pics);
  for (const n of ['1.png', '2.png', '3.png']) fs.writeFileSync(path.join(pics, n), 'x');
  const mp3 = path.join(dir, 'v.mp3'); fs.writeFileSync(mp3, 'x');
  guard.writeVoiceSidecar(mp3, { duration: 12, lines: [
    { text: 'Run Linux on your phone today.', start: 0, end: 4 },
    { text: 'No root needed at all.', start: 4.5, end: 8 },
    { text: 'Forge your Linux future now.', start: 8.5, end: 12 }] }, 'x');
  const deps = {
    resolve: (p) => path.resolve(String(p)),
    safeResolve: (rel) => path.join(dir, rel),
    kinetic: require('../lib/kinetic-text'),
    footageMatch: require('../lib/footage-match'),
  };
  const prep = await guard.prepareRender({
    audio: mp3, out: path.join(dir, 'out.mp4'), assetsDir: pics, aspect: '9:16',
    cuts: [{ file: path.join(pics, '1.png'), start: 0, dur: 6 }, { file: path.join(pics, '2.png'), start: 6, dur: 6 }],
  }, {}, deps);
  assert.equal(prep.info.overlay, 'auto');
  assert.ok(prep.args.overlayAss && fs.existsSync(prep.args.overlayAss));
  assert.match(fs.readFileSync(prep.args.overlayAss, 'utf8'), /Dialogue:/);
  assert.equal(prep.args.cuts.length, 3);
  assert.equal(prep.info.assetsAdded, 1);
  // autoText:false is respected
  const off = await guard.prepareRender({ audio: mp3, autoText: false }, {}, deps);
  assert.equal(off.args.overlayAss, undefined);
});

test('report and claims: an answer that claims text the file does not have is sent back once', () => {
  const session = {};
  const body = { video: '/w/v2_final.mp4', textAnimation: false, stillCuts: 4, movingCuts: 0, music: null };
  const { report, warnings } = guard.buildReport(body, { info: { assetsTotal: 12 }, notes: [] });
  assert.equal(report.onScreenText, false);
  assert.ok(warnings.some((w) => /NO animated text/.test(w)));
  assert.ok(warnings.some((w) => /no camera motion/.test(w)));
  guard.recordFacts(session, body.video, { onScreenText: false, stillPictures: 4, picturesWithMotion: 0, picturesInFolder: 12 });

  const lie = 'ভিডিওতে অ্যানিমেটেড টেক্সট আর Ken Burns মোশন যোগ করেছি, সব ছবি ব্যবহার করেছি। /w/v2_final.mp4';
  const c = guard.checkClaims(session, lie, 1);
  assert.equal(c.retry, true);
  assert.match(c.message, /NO burned-in text/);
  assert.match(c.message, /0 of 4/);
  assert.match(c.message, /4 of the 12/);
  assert.equal(guard.checkClaims(session, lie, 1), null, 'only one correction per turn');

  // after a layer_merge the merged file has text, so the same claim about it is fine
  guard.recordFacts(session, '/w/merged.mp4', { onScreenText: true, stillPictures: 4, picturesWithMotion: 4, picturesInFolder: 4 });
  assert.equal(guard.checkClaims(session, 'Animated text added: /w/merged.mp4', 2), null);
});

test('render_video schema exposes text, autoText, assetsDir and per-cut motion', () => {
  const p = tools.PLATFORM_TOOLS.render_video.parameters.properties;
  for (const k of ['text', 'autoText', 'assetsDir', 'useAllAssets']) assert.ok(p[k], k);
  assert.match(p.cuts.description, /motion/);
});
