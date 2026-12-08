'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const kt = require('../lib/kinetic-text');

const timed = [
  { line: 0, text: 'আজ আমরা জানব মহাকাশ কীভাবে কাজ করে।', start: 0, end: 4, seconds: 4 },
  { line: 1, text: 'সূর্য পৃথিবী থেকে ১৫ কোটি কিলোমিটার দূরে।', start: 4, end: 8, seconds: 4 },
  { line: 2, text: 'চাঁদ প্রতি বছর একটু একটু করে দূরে সরে যাচ্ছে, এটা সত্যি।', start: 8, end: 12, seconds: 4 },
];

test('detectScript recognises the narration language', () => {
  assert.equal(kt.detectScript('আজ আমরা জানব').id, 'bengali');
  assert.equal(kt.detectScript('आज हम जानेंगे').id, 'devanagari');
  assert.equal(kt.detectScript('Today we learn').id, 'latin');
});

test('phraseFrom keeps complete short sentences and clauses, and marks cut-off ones', () => {
  assert.equal(kt.phraseFrom('Space is silent.'), 'Space is silent');
  assert.equal(kt.phraseFrom('The Moon slowly drifts away from Earth every single year, which matters a lot to tides.', 4), 'which matters a lot to tides');
  assert.equal(kt.phraseFrom('The Moon slowly drifts away from Earth every single year, which matters.', 6), 'which matters');
  const cut = kt.phraseFrom('one two three four five six seven eight nine ten eleven', 6);
  assert.ok(cut.endsWith('\u2026'));
});

test('planOverlays writes phrases in the narration language, with a style each and no overlap', async () => {
  const plan = await kt.planOverlays({ timed, cfg: { textAnimation: { mode: 'phrases', llm: false, every: 1 } } });
  assert.ok(plan.length >= 2);
  for (const p of plan) {
    assert.equal(kt.detectScript(p.text).id, 'bengali');         // never translated
    assert.ok(kt.STYLES.includes(p.style));
    assert.ok(p.end - p.start >= 0.8);
  }
  for (let i = 1; i < plan.length; i++) assert.ok(plan[i].start >= plan[i - 1].end);
  assert.ok(new Set(plan.map((p) => p.style)).size > 1);           // varied
});

test('a model answer in the wrong language is ignored', async () => {
  const sendChat = async () => ({ text: '[{"i":1,"text":"How space works","style":"stamp"},{"i":2,"text":"১৫ কোটি কিলোমিটার","style":"stamp"}]' });
  const plan = await kt.planOverlays({ timed, cfg: { textAnimation: { mode: 'phrases', every: 1 } }, sendChat, provider: {}, model: 'm' });
  const first = plan.find((p) => p.line === 0);
  assert.equal(kt.detectScript(first.text).id, 'bengali');        // English reply rejected → the sentence's own words
  assert.equal(plan.find((p) => p.line === 1).text, '১৫ কোটি কিলোমিটার');
  assert.equal(plan.find((p) => p.line === 1).style, 'stamp');
});

test('complex scripts never get a per-letter typewriter', async () => {
  const sendChat = async () => ({ text: '[{"i":1,"text":"মহাকাশ","style":"typewriter"}]' });
  const plan = await kt.planOverlays({ timed: [timed[0]], cfg: { textAnimation: { mode: 'phrases' } }, sendChat, provider: {}, model: 'm' });
  assert.equal(plan[0].style, 'wordPop');
});

test('buildAss produces a valid file for every style and aspect', () => {
  for (const aspect of ['16:9', '9:16', '1:1', 'shorts']) {
    const ov = kt.STYLES.map((style, i) => ({ line: i, start: i * 2, end: i * 2 + 1.6, text: 'মহাকাশ কীভাবে কাজ করে', style }));
    const out = kt.buildAss(ov, { aspect });
    assert.equal(out.lang, 'bn');
    assert.equal((out.ass.match(/^Dialogue:/gm) || []).length, kt.STYLES.length);
    assert.match(out.ass, /PlayResX: \d+/);
    assert.ok(!/NaN|undefined/.test(out.ass));
  }
  assert.match(kt.buildAss([{ start: 0, end: 2, text: 'a', style: 'pop' }], { aspect: '9:16' }).ass, /PlayResX: 1080\nPlayResY: 1920/);
  assert.equal(kt.buildAss([], {}), null);
});

test('ASS timestamps carry rounded centiseconds without 60-second values', () => {
  const out = kt.buildAss([{ start: 59.999, end: 61.2, text: 'one minute', style: 'pop' }], { aspect: '16:9' });
  assert.match(out.ass, /Dialogue: 1,0:01:00\.00,0:01:01\.20,/);
  assert.doesNotMatch(out.ass, /:60\./);
});

test('text cannot inject ASS override tags', () => {
  const out = kt.buildAss([{ start: 0, end: 2, text: 'hi {\\fs999} \\N there', style: 'pop' }], { aspect: '16:9' });
  const body = out.ass.split('\n').find((l) => l.startsWith('Dialogue:')).split('}').pop();
  assert.ok(!body.includes('{') && !body.includes('\\fs999'));
});

test('words mode (default): 1–3 word comic captions follow each other across every sentence, in the narration language', async () => {
  const plan = await kt.planOverlays({ timed, cfg: { textAnimation: { wordsPerCaption: 2 } } });
  assert.ok(plan.length > timed.length, 'more chunks than sentences');
  for (const o of plan) {
    assert.equal(o.style, 'caption');
    assert.equal(o.look, 'comic');
    assert.ok(o.text.split(/\s+/).length <= 2);
    assert.ok(o.end > o.start);
  }
  for (let i = 1; i < plan.length; i++) assert.ok(plan[i].start >= plan[i - 1].end - 0.002, 'no overlap');
  const built = kt.buildAss(plan, { aspect: '9:16' });
  assert.ok(built && /Dialogue:.*\\1c&H00E5FF&/.test(built.ass), 'yellow comic fill');
});
