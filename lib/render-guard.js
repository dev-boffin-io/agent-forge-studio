'use strict';

// Render guard: keeps video work honest and complete.
//
//  1. checkNarration     refuses Latin-script (romanized) Hindi/Bengali for TTS: it is read by an English voice
//                        and comes out robotic and unintelligible. Narration must be in the native script.
//  2. voice sidecar      tts_synth saves the sentence timings next to the mp3, so render_video can put the
//                        sentences on screen without the model having to remember to.
//  3. prepareRender      before render_video: uses EVERY picture in `assetsDir`, and burns animated text in
//                        automatically (kinetic-text) when the model did not pass an overlay.
//  4. buildReport        after render_video: a plain {text, motion, images, ...} report plus warnings.
//  5. facts + claims     what each rendered file really contains, and a check of the final answer against it,
//                        so the agent cannot say "animated text added" about a file that has none.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const log = require('./log');

const IMAGE_RE = /\.(png|jpe?g|webp|bmp)$/i;

/* ------------------------------------------------------------------ 1. narration language */

// Words that only appear in romanized Hindi/Urdu and Bengali (none of them is a common English word).
const ROMAN_HI = ['aap', 'aapka', 'aapke', 'apne', 'apna', 'nahi', 'nahin', 'hain', 'mein', 'kya', 'aur', 'bina', 'saath', 'sath', 'kuch', 'sab',
  'chalega', 'banao', 'karo', 'karna', 'karenge', 'liye', 'wala', 'wali', 'tumhare', 'tumhara', 'mera', 'meri', 'hamara', 'yeh', 'yahan', 'wahan',
  'kaise', 'kyun', 'kyu', 'bahut', 'bhi', 'abhi', 'sirf', 'lekin', 'toh', 'jaisa', 'dekho', 'suno', 'ghar', 'duniya', 'zindagi', 'shuru'];
const ROMAN_BN = ['ami', 'tumi', 'amar', 'tomar', 'apnar', 'apni', 'korun', 'kori', 'kore', 'korbo', 'hobe', 'ache', 'achhe', 'jonno', 'sathe', 'ekta',
  'ekhon', 'bhalo', 'kemon', 'keno', 'ebong', 'abar', 'shob', 'sobai', 'amader', 'tader', 'jani', 'bolchi', 'dekhun', 'shuru', 'noy', 'nei'];
const ROMAN_SET = new Set([...ROMAN_HI, ...ROMAN_BN]);

/** Is `text` Latin-script but really Hindi/Bengali/Urdu in English letters? */
function looksRomanizedIndic(text) {
  const t = String(text || '');
  const letters = t.replace(/[^\p{L}]/gu, '');
  if (!letters.length) return false;
  const latin = (t.match(/[A-Za-z]/g) || []).length;
  if (latin / letters.length < 0.85) return false;               // already (mostly) native script
  const words = (t.toLowerCase().match(/[a-z]+/g) || []);
  if (words.length < 5) return false;
  const hits = new Set(words.filter((w) => ROMAN_SET.has(w)));
  const hitCount = words.filter((w) => ROMAN_SET.has(w)).length;
  return hits.size >= 3 || hitCount / words.length >= 0.15;
}

/** {ok:true} or {ok:false, message}. `lang` / `voice` given explicitly, or allowRomanized, switch the check off. */
function checkNarration(text, { lang, voice, allowRomanized } = {}) {
  if (allowRomanized === true) return { ok: true };
  if (voice && String(voice).toLowerCase() !== 'auto') return { ok: true };
  if (lang && /^(en|es|fr|de|it|pt|nl|tr|id|ms|vi|pl|sv)\b/i.test(String(lang))) return { ok: true };
  if (!looksRomanizedIndic(text)) return { ok: true };
  return {
    ok: false,
    message: 'tts_synth refused: this narration is Hindi/Bengali written in English letters (romanized). The voice worker picks a native voice per script, '
      + 'so Latin letters are read by an ENGLISH voice, which sounds robotic and cannot be understood. Rewrite the narration in the real script '
      + '(Bengali বাংলা or Hindi हिन्दी) in the language the person writes in, then call tts_synth again. '
      + 'If this really is English with a few foreign words, pass lang:"en" or allowRomanized:true.',
  };
}

/* ------------------------------------------------------------------ 2. voice sidecar */

/** `x.mix.mp3` / `x.music.mp3` / `x.mp3` -> `x.voice.json` */
function sidecarPath(audioAbs) {
  const base = String(audioAbs || '').replace(/\.(mp3|wav|m4a|ogg)$/i, '').replace(/\.(mix|music)$/i, '');
  return base + '.voice.json';
}

function writeVoiceSidecar(audioAbs, body, text) {
  try {
    const lines = (Array.isArray(body && body.lines) ? body.lines : [])
      .filter((l) => l && l.text && Number.isFinite(Number(l.start)) && Number.isFinite(Number(l.end)))
      .map((l) => ({ text: String(l.text), start: Number(l.start), end: Number(l.end) }));
    const data = { text: String(text || ''), duration: Number(body && body.duration) || null, lines };
    fs.writeFileSync(sidecarPath(audioAbs), JSON.stringify(data));
    return true;
  } catch (e) { log.debug('render-guard', 'voice sidecar not written', e); return false; }
}

function readVoiceSidecar(audioAbs) {
  try { return JSON.parse(fs.readFileSync(sidecarPath(audioAbs), 'utf8')); } catch { return null; }
}

function probeDuration(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeout: 20000 }, (err, out) => {
      const n = Number(String(out || '').trim());
      resolve(!err && Number.isFinite(n) && n > 0 ? n : 0);
    });
  });
}

/* ------------------------------------------------------------------ 3. prepare a render */

function imagesIn(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => IMAGE_RE.test(f)).sort().map((f) => path.join(dir, f));
  } catch { return []; }
}

const samePath = (a, b) => path.resolve(String(a)) === path.resolve(String(b));

/**
 * Make `cuts` cover every picture of `all` (sorted by file name = creation order for numbered/timestamped
 * exports). Pictures already used keep their relative weight; each missing one gets an equal slot; the total
 * length is unchanged. Returns {cuts, added[]}; `cuts` is returned untouched when nothing is missing.
 */
function coverAllAssets(cuts, all) {
  const list = Array.isArray(cuts) ? cuts.filter((c) => c && c.file && Number(c.dur) > 0) : [];
  const files = Array.isArray(all) ? all : [];
  if (!list.length || !files.length || !list.every((c) => IMAGE_RE.test(String(c.file)))) return { cuts, added: [] };   // only pure picture timelines are re-balanced
  const used = new Set(list.map((c) => path.resolve(String(c.file))));
  const missing = files.filter((f) => !used.has(path.resolve(f)));
  if (!missing.length) return { cuts, added: [] };
  const total = list.reduce((a, c) => a + Number(c.dur), 0);
  const slot = total / (list.length + missing.length);
  const scale = Math.max(0.1, (total - slot * missing.length) / total);
  const round = (n) => Math.round(n * 1000) / 1000;
  const out = [];
  for (const f of files) {
    const hit = list.find((c) => samePath(c.file, f));
    if (hit) out.push({ ...hit, dur: round(Number(hit.dur) * scale) });
    else out.push({ file: f, start: 0, dur: round(slot) });
  }
  // pictures the model used from somewhere else keep their place at the end
  for (const c of list) if (!files.some((f) => samePath(f, c.file))) out.push({ ...c, dur: round(Number(c.dur) * scale) });
  return { cuts: out, added: missing };
}

/**
 * Fill in what the model forgot, before the render is sent to the worker. Never throws: a failure here
 * only means the render goes ahead as asked, with a note in `notes`.
 *   deps: { resolve(path) -> absolute, safeResolve(rel) -> absolute (workspace), kinetic, footageMatch }
 */
async function prepareRender(args, cfg, deps) {
  const a = { ...(args || {}) };
  const notes = [];
  const info = { assetsTotal: 0, assetsAdded: 0, overlay: a.overlayAss ? 'given' : 'none', overlayLines: 0 };
  const resolve = (deps && deps.resolve) || ((p) => path.resolve(String(p)));

  // (a) every picture of the folder
  if (a.assetsDir && a.useAllAssets !== false) {
    try {
      const all = imagesIn(resolve(a.assetsDir));
      info.assetsTotal = all.length;
      if (Array.isArray(a.cuts) && a.cuts.length && all.length) {
        const abs = a.cuts.map((c) => ({ ...c, file: resolve(c.file) }));
        const r = coverAllAssets(abs, all);
        if (r.added.length) {
          a.cuts = r.cuts;
          info.assetsAdded = r.added.length;
          notes.push(`${r.added.length} picture(s) from assetsDir were not in the timeline and were added so every picture is used.`);
        }
      } else if (!Array.isArray(a.cuts) && all.length) {
        notes.push('assetsDir was given without `cuts`; pass cuts (file/start/dur) so the pictures follow the script.');
      }
    } catch (e) { log.debug('render-guard', 'assetsDir check failed', e); }
  }

  // (b) animated on-screen text
  const textOn = !cfg || !cfg.textAnimation || cfg.textAnimation.enabled !== false;
  if (!a.overlayAss && a.autoText !== false && textOn && a.audio && deps && deps.kinetic && deps.footageMatch) {
    try {
      const audioAbs = resolve(a.audio);
      const side = readVoiceSidecar(audioAbs);
      const total = (side && side.duration) || await probeDuration(audioAbs);
      let lines = [];
      let segments;
      if (a.text && String(a.text).trim()) lines = deps.footageMatch.scriptLines(String(a.text));
      else if (side && side.lines && side.lines.length) { lines = side.lines.map((l) => l.text); segments = side.lines; }
      else if (a.script && String(a.script).trim()) lines = deps.footageMatch.scriptLines(String(a.script));
      if (lines.length && total > 0) {
        const timed = deps.footageMatch.timeLines(lines, total, { fps: Number(cfg && cfg.videoFps) || deps.footageMatch.DEFAULT_FPS, segments });
        const textCfg = { ...(cfg || {}), textAnimation: { ...((cfg && cfg.textAnimation) || {}), llm: false } };   // deterministic: no LLM round trip inside a tool
        const plan = await deps.kinetic.planOverlays({ timed, cfg: textCfg });
        const built = plan.length ? deps.kinetic.buildAss(plan, { aspect: a.aspect || (cfg && cfg.videoAspect) }) : null;
        if (built && built.ass) {
          const rel = path.join('autoforge', `${path.basename(String(a.out || 'video'), path.extname(String(a.out || ''))) || 'video'}.kinetic.ass`);
          const abs = deps.safeResolve(rel);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, built.ass);
          a.overlayAss = abs;
          info.overlay = 'auto';
          info.overlayLines = plan.length;
        } else notes.push('automatic on-screen text produced nothing (too few sentences or too short).');
      } else if (!lines.length) {
        notes.push('no narration text found for on-screen text: pass `text` (the narration) to render_video, or use tts_synth first.');
      }
    } catch (e) { log.warn('render-guard', 'automatic on-screen text failed; rendering without it', e); notes.push('automatic on-screen text failed: ' + (e && e.message)); }
  }
  return { args: a, notes, info };
}

/* ------------------------------------------------------------------ 4. report + facts */

/** What the finished file really contains, from the worker's own result. */
function buildReport(body, prep) {
  const b = body || {};
  const info = (prep && prep.info) || {};
  const still = Number(b.stillCuts) || 0;
  const moving = Number(b.movingCuts) || 0;
  const report = {
    video: b.video || null,
    onScreenText: !!b.textAnimation,
    textSource: b.textAnimation ? info.overlay : 'none',
    stillPictures: still,
    picturesWithMotion: moving,
    picturesInFolder: info.assetsTotal || undefined,
    picturesAddedToTimeline: info.assetsAdded || undefined,
    backgroundMusicBed: !!b.music,
    note: 'Say only what this report shows. Music may still be inside the voiceover mix file.',
  };
  const warnings = [];
  if (!b.textAnimation) warnings.push('NO animated text is burned into this video. Pass `text` (the narration) or overlayAss, or merge a layer_render layer ONTO THIS FILE with layer_merge (base = this video).');
  if (still && moving < still) warnings.push(`${still - moving} of ${still} picture cuts have no camera motion.`);
  for (const n of (prep && prep.notes) || []) warnings.push(n);
  return { report, warnings };
}

const factsOf = (session) => {
  if (!session || typeof session !== 'object') return null;
  if (!session.renderFacts || typeof session.renderFacts !== 'object') session.renderFacts = { byVideo: {}, last: null };
  return session.renderFacts;
};

function recordFacts(session, video, facts) {
  const f = factsOf(session);
  if (!f || !video) return;
  const key = path.basename(String(video));
  f.byVideo[key] = { ...(f.byVideo[key] || {}), ...facts, video: String(video) };
  f.last = key;
}

function factsForVideo(session, video) {
  const f = factsOf(session);
  if (!f) return null;
  return f.byVideo[path.basename(String(video || ''))] || null;
}

/* ------------------------------------------------------------------ 5. claims vs facts */

const CLAIM_TEXT = /(animated text|on-screen text|on screen text|kinetic|typewriter|wordpop|captions?\b|subtitles?|অ্যানিমেটেড টেক্সট|অ্যানিমেটেড|লেখা (?:উঠ|যোগ|দেখ)|টেক্সট|ক্যাপশন|সাবটাইটেল)/i;
const CLAIM_MOTION = /(ken burns|zoom|\bpan\b|motion effect|camera move|মোশন|জুম|প্যান)/i;
const CLAIM_ALL = /((all|every|each)\b[^.\n]{0,40}(images?|pictures?|assets?|frames?)|(সব|সবগুলো|সবকটি|প্রতিটি)[^.\n]{0,30}(ছবি|ইমেজ|অ্যাসেট|ফ্রেম))/i;

/**
 * Compare the final answer with what the renders really contain. Returns {retry, message} (at most once per
 * turn) when the answer claims something the newest/mentioned render does not have.
 */
function checkClaims(session, answer, turn) {
  const f = factsOf(session);
  const text = String(answer || '');
  if (!f || !f.last || !text) return null;
  if (f.checkedTurn === turn) return null;
  const mentioned = (text.match(/[\w.\-\/]+\.mp4/gi) || []).map((m) => path.basename(m)).filter((m) => f.byVideo[m]);
  const key = mentioned.length ? mentioned[mentioned.length - 1] : f.last;
  const facts = f.byVideo[key];
  if (!facts) return null;
  const problems = [];
  if (CLAIM_TEXT.test(text) && facts.onScreenText === false) problems.push(`your reply says on-screen/animated text was added, but ${key} has NO burned-in text (render report: onScreenText=false)`);
  if (CLAIM_MOTION.test(text) && facts.stillPictures > 0 && facts.picturesWithMotion < facts.stillPictures) problems.push(`your reply says the pictures have motion, but only ${facts.picturesWithMotion} of ${facts.stillPictures} picture cuts move in ${key}`);
  if (CLAIM_ALL.test(text) && facts.picturesInFolder && facts.stillPictures && facts.stillPictures < facts.picturesInFolder) problems.push(`your reply says all pictures were used, but ${key} uses ${facts.stillPictures} of the ${facts.picturesInFolder} pictures in the folder`);
  if (!problems.length) return null;
  f.checkedTurn = turn;
  return {
    retry: true,
    message: 'Before you answer: the render report contradicts your reply. ' + problems.join('; ') + '. '
      + 'Fix the video now (render_video with text/assetsDir, or layer_merge onto THIS file) and check the new report, '
      + 'or correct your reply so it states only what the report shows. Do not claim features the report does not show.',
  };
}

module.exports = {
  looksRomanizedIndic, checkNarration, sidecarPath, writeVoiceSidecar, readVoiceSidecar, probeDuration,
  imagesIn, coverAllAssets, prepareRender, buildReport, recordFacts, factsForVideo, checkClaims,
};
