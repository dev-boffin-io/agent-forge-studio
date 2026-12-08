'use strict';

// kinetic-text — animated on-screen phrases, written in the LANGUAGE OF THE NARRATION.
//
//   timed sentences  →  a few short phrases (copied/condensed from what is spoken, never translated)
//                    →  one animation style each (pop, slide, word-by-word, typewriter, wipe, zoom-blur, stamp, bounce)
//                    →  an ASS subtitle file that the render worker burns into the final video (libass shapes
//                       Bengali / Hindi / Arabic … correctly, which ffmpeg's drawtext cannot do).
//
// Nothing here needs a model: without one the phrases are taken straight from the sentences. With a model
// (cfg.textAnimation.llm !== false) it picks the punchiest phrase and style, and the answer is validated so a
// reply in the wrong language is thrown away.

const log = require('./log');

// mode 'words' (default): short 1–3 word captions on every spoken sentence, big yellow comic look, like Shorts/Reels
// captions. mode 'phrases': the older behaviour — one punchy phrase on every `every`-th sentence.
const DEFAULTS = { enabled: true, mode: 'words', wordsPerCaption: 2, captionLook: 'comic', every: 2, maxSeconds: 3.2, minSeconds: 1.2, maxWords: 6, llm: true };

const STYLES = ['pop', 'slideUp', 'slideSide', 'wordPop', 'typewriter', 'wipe', 'zoomBlur', 'stamp', 'bounce', 'caption'];

// Graphic looks (colours / outline / shadow / glow) that can be combined with any animation STYLE. 'clean' is the
// original white-on-dark-outline text and the default, so existing output does not change.
const ROTATION = STYLES.filter((x) => x !== 'caption');   // default cycle for phrase overlays (caption is opt-in)
const LOOKS = ['clean', 'neon', 'comic', 'gold', 'retro'];

/* ------------------------------------------------------------------ language / script */

// Unicode block → { lang code for fontconfig, fonts to try in order, complex: needs shaping (no per-char tricks), rtl }
const SCRIPTS = [
  { id: 'bengali',    re: /[\u0980-\u09FF]/,                 lang: 'bn', fonts: ['Noto Sans Bengali', 'Hind Siliguri', 'Kalpurush', 'Siyam Rupali', 'Lohit Bengali'], complex: true },
  { id: 'devanagari', re: /[\u0900-\u097F]/,                 lang: 'hi', fonts: ['Noto Sans Devanagari', 'Hind', 'Lohit Devanagari'], complex: true },
  { id: 'tamil',      re: /[\u0B80-\u0BFF]/,                 lang: 'ta', fonts: ['Noto Sans Tamil', 'Lohit Tamil'], complex: true },
  { id: 'arabic',     re: /[\u0600-\u06FF\u0750-\u077F]/,    lang: 'ar', fonts: ['Noto Sans Arabic', 'Noto Naskh Arabic', 'DejaVu Sans'], complex: true, rtl: true },
  { id: 'hebrew',     re: /[\u0590-\u05FF]/,                 lang: 'he', fonts: ['Noto Sans Hebrew', 'DejaVu Sans'], complex: true, rtl: true },
  { id: 'thai',       re: /[\u0E00-\u0E7F]/,                 lang: 'th', fonts: ['Noto Sans Thai', 'Loma'], complex: true },
  { id: 'cjk',        re: /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/, lang: 'ja', fonts: ['Noto Sans CJK JP', 'Noto Sans CJK SC', 'WenQuanYi Zen Hei'], complex: false, cjk: true },
  { id: 'cyrillic',   re: /[\u0400-\u04FF]/,                 lang: 'ru', fonts: ['Noto Sans', 'DejaVu Sans'], complex: false },
];
const LATIN = { id: 'latin', lang: 'en', fonts: ['Noto Sans', 'DejaVu Sans', 'Arial'], complex: false };

/** Dominant script of a text (by letter count). */
function detectScript(text) {
  const t = String(text || '');
  let best = null; let bestN = 0;
  for (const s of SCRIPTS) {
    const n = (t.match(new RegExp(s.re.source, 'g')) || []).length;
    if (n > bestN) { best = s; bestN = n; }
  }
  const latinN = (t.match(/[A-Za-z]/g) || []).length;
  return best && bestN >= Math.max(2, latinN * 0.5) ? best : LATIN;
}

/* ------------------------------------------------------------------ phrase selection */

const CLAUSE_SPLIT = /[,;:\u060C\u3001\uFF0C\u2013\u2014]|\s-\s/;
const wordsOf = (s) => String(s || '').trim().split(/\s+/).filter(Boolean);
const hasDigit = (s) => /[0-9\u09E6-\u09EF\u0966-\u096F\u0660-\u0669]/.test(s);

function clean(s) {
  return String(s || '').replace(/[\u0000-\u001f]+/g, ' ').replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim();
}

/** Deterministic phrase: the whole sentence when short, else a complete clause, else its first words + "…". */
function phraseFrom(sentence, maxWords = DEFAULTS.maxWords) {
  const base = clean(sentence).replace(/[.!?\u0964\u0965\u3002\uFF01\uFF1F\u061F\u2026]+$/u, '').trim();
  const room = maxWords + 2;                              // a slightly longer complete phrase beats a cut-off one
  const w = wordsOf(base);
  if (w.length <= room) return base;
  const clauses = base.split(CLAUSE_SPLIT).map((c) => c.trim()).filter((c) => wordsOf(c).length >= 2);
  const whole = clauses.find((c) => wordsOf(c).length <= room);
  if (whole) return whole;
  return wordsOf(clauses[0] || base).slice(0, maxWords).join(' ') + '\u2026';
}

/** Which timed lines get an overlay: every `every`-th one, plus the hook (first) and any line with a number. */
function chooseLines(timed, { every = DEFAULTS.every, minSeconds = DEFAULTS.minSeconds } = {}) {
  const step = Math.max(1, Math.round(Number(every) || DEFAULTS.every));
  const out = [];
  timed.forEach((L, i) => {
    if (!(L.seconds >= minSeconds + 0.3)) return;
    if (i === 0 || i % step === 0 || hasDigit(L.text)) out.push(L);
  });
  return out;
}

/** Ask the model for a punchy phrase + style per chosen sentence (same language). Returns Map(line → {text, style}). */
async function llmPhrases({ lines, sendChat, provider, model, signal, script, maxWords }) {
  const result = new Map();
  if (!sendChat || !provider || !model || !lines.length) return result;
  for (let at = 0; at < lines.length; at += 20) {
    const chunk = lines.slice(at, at + 20);
    try {
      const res = await sendChat(provider, {
        model,
        messages: [
          { role: 'system', content: [
            'You write short on-screen text for a video. For EACH numbered narration sentence give the most striking key phrase of at most ' + maxWords + ' words.',
            'RULES: the phrase must be in the SAME LANGUAGE and SAME SCRIPT as the sentence (never translate, never transliterate), reuse the sentence\'s own words, no quotes, no emoji, no hashtags.',
            'Also pick an animation style for each from: ' + ROTATION.join(', ') + '. Vary the styles; use "stamp" for numbers or shocking facts, "typewriter"/"wordPop" for calm explanations, "wipe"/"slideUp" for lists and steps.',
            'Reply with ONLY a JSON array like [{"i":1,"text":"...","style":"pop"}], one object per sentence.',
          ].join('\n') },
          { role: 'user', content: chunk.map((L, n) => `${n + 1}. ${L.text}`).join('\n') },
        ],
        temperature: 0.4, timeoutMs: 60000, signal,
      });
      const m = /\[[\s\S]*\]/.exec((res && res.text) || '');
      const arr = m ? JSON.parse(m[0]) : [];
      for (const o of Array.isArray(arr) ? arr : []) {
        const L = chunk[Number(o && o.i) - 1];
        const text = clean(o && o.text);
        if (!L || !text || wordsOf(text).length > maxWords + 2) continue;
        if (detectScript(text).id !== detectScript(L.text).id) continue;           // wrong language/script → ignore
        result.set(L.line, { text, style: ROTATION.includes(o.style) ? o.style : null });
      }
    } catch (e) {
      if (signal && signal.aborted) throw e;
      log.warn('kinetic-text', 'model could not pick phrases; using the sentences themselves', e);
    }
  }
  return result;
}

/**
 * Word-by-word captions: every timed sentence is cut into chunks of 1–3 words that follow each other on screen
 * (time shared by character count, because the matcher only knows sentence timings). Same language as the voice.
 * @returns {Array<{line,start,end,text,style,look,script}>}
 */
function planWordCaptions({ timed, cfg = {} } = {}) {
  const o = { ...DEFAULTS, ...((cfg && cfg.textAnimation) || {}) };
  const per = Math.max(1, Math.min(3, Math.round(Number(o.wordsPerCaption) || 2)));
  const look = LOOKS.includes(o.captionLook) ? o.captionLook : 'comic';
  const trim = (t) => t.replace(/[,;:.\u0964\u0965\u3002\u060C\u061B\u2026-]+$/u, '').trim();
  const plan = [];
  for (const L of Array.isArray(timed) ? timed : []) {
    const words = wordsOf(clean(L.text));
    const t0 = Number(L.start); const t1 = Number(L.end);
    if (!words.length || !(t1 - t0 > 0.3)) continue;
    const chunks = [];
    for (let i = 0; i < words.length; i += per) chunks.push(words.slice(i, i + per).join(' '));
    const weight = chunks.map((c) => Math.max(2, [...c].length));
    const total = weight.reduce((a, b) => a + b, 0);
    const script = detectScript(L.text);
    const span = Math.max(0.2, t1 - t0 - 0.05);
    let at = t0;
    chunks.forEach((c, k) => {
      const dur = span * weight[k] / total;
      const text = trim(c);
      if (text) plan.push({ line: L.line, start: Math.round(at * 1000) / 1000, end: Math.round((at + dur) * 1000) / 1000, text, style: 'caption', look, script: script.id });
      at += dur;
    });
  }
  return plan;
}

/**
 * Plan the overlays.
 * @param {Array} timed  [{line, text, start, end, seconds}] — matched sentences on the voiceover timeline
 * @returns {Promise<Array<{line,start,end,text,style,script}>>}
 */
async function planOverlays({ timed, cfg = {}, sendChat, provider, model, signal } = {}) {
  const o = { ...DEFAULTS, ...((cfg && cfg.textAnimation) || {}) };
  if (o.enabled === false || !Array.isArray(timed) || !timed.length) return [];
  if (o.mode !== 'phrases') return planWordCaptions({ timed, cfg });
  const chosen = chooseLines(timed, o);
  if (!chosen.length) return [];
  const smart = o.llm === false ? new Map() : await llmPhrases({ lines: chosen, sendChat, provider, model, signal, script: null, maxWords: o.maxWords });
  const plan = [];
  let n = 0;
  for (const L of chosen) {
    const pick = smart.get(L.line);
    const text = (pick && pick.text) || phraseFrom(L.text, o.maxWords);
    if (!text || text.length < 2) continue;
    const script = detectScript(L.text);
    let style = (pick && pick.style) || ROTATION[n % ROTATION.length];
    if (style === 'typewriter' && script.complex) style = 'wordPop';                // per-letter reveal would break conjuncts
    if (style === 'wipe' && script.rtl) style = 'slideUp';
    const start = L.start + 0.15;
    const end = Math.min(L.end - 0.1, start + Math.min(o.maxSeconds, Math.max(o.minSeconds, L.seconds - 0.4)));
    if (end - start < 0.8) continue;
    plan.push({ line: L.line, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, text, style, script: script.id });
    n++;
  }
  return plan;
}

/* ------------------------------------------------------------------ ASS output */

const ASPECTS = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] };
const ALIASES = { landscape: '16:9', horizontal: '16:9', youtube: '16:9', wide: '16:9', portrait: '9:16', vertical: '9:16', shorts: '9:16', reels: '9:16', tiktok: '9:16', square: '1:1' };

/** Script-resolution frame (short side 1080) for an aspect name; libass scales it to the real video. */
function frameFor(aspect) {
  let a = String(aspect || '').trim().toLowerCase();
  if (ALIASES[a]) a = ALIASES[a];
  a = a.replace(/x|\//g, ':');
  const [aw, ah] = ASPECTS[a] || ASPECTS['16:9'];
  return aw >= ah ? { w: Math.round(1080 * aw / ah), h: 1080 } : { w: 1080, h: Math.round(1080 * ah / aw) };
}

const cs = (sec) => {                                    // ASS time h:mm:ss.cc
  let t = Math.max(0, Math.round(Number(sec) * 100));
  const h = Math.floor(t / 360000); t -= h * 360000;
  const m = Math.floor(t / 6000); t -= m * 6000;
  const s = Math.floor(t / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(t % 100).padStart(2, '0')}`;
};
const ms = (sec) => Math.max(0, Math.round(sec * 1000));

// accent colours in ASS BGR order (&HBBGGRR&)
const ACCENTS = ['&H00D7FF&', '&HFFE600&', '&H66FF99&', '&HB36BFF&', '&H4DA6FF&'];

function escapeAss(t) { return String(t).replace(/\\/g, '').replace(/[{}]/g, '').replace(/\n/g, '\\N'); }

/** Font size that keeps the phrase on at most two lines. */
function fitSize(text, base, frameW) {
  const chars = Math.max(1, [...text].length);
  const avg = 0.62;                                      // average glyph width / size (conservative for complex scripts)
  const maxSize = (frameW * 0.86 * 2) / (chars * avg);
  return Math.round(Math.max(base * 0.55, Math.min(base, maxSize)));
}

/** One Dialogue line for an overlay. `d` is the visible duration in seconds. */
function dialogue(ov, i, { w, h, script }) {
  const d = ov.end - ov.start;
  const accent = ACCENTS[i % ACCENTS.length];
  const text = escapeAss(ov.text);
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ox = num(ov.x); const oy = num(ov.y);            // optional placement, as fractions of the frame (0..1)
  const cx = ox != null ? Math.round(w * clamp(ox, 0, 1)) : Math.round(w / 2);
  const low = oy != null ? Math.round(h * clamp(oy, 0, 1)) : Math.round(h * 0.80);   // lower third
  const mid = oy != null ? Math.round(h * clamp(oy, 0, 1)) : Math.round(h * 0.50);
  const sizeMul = num(ov.size) > 0 ? clamp(num(ov.size), 0.3, 3) : 1;
  const size = (frac) => fitSize(ov.text, Math.round(h * frac * sizeMul), w);
  const b = Math.max(3, Math.round(h * 0.004));
  const fin = Math.min(450, ms(d) * 0.25);
  const fout = Math.min(300, ms(d) * 0.2);
  const words = wordsOf(ov.text).map(escapeAss);
  let tags = ''; let body = text; let layer = 1;
  switch (ov.style) {
    case 'slideUp':
      tags = `\\an5\\fs${size(0.075)}\\move(${cx},${low + 70},${cx},${low},0,380)\\fad(${Math.round(fin)},${Math.round(fout)})`; break;
    case 'slideSide': {
      const fromLeft = i % 2 === 0;
      tags = `\\an5\\fs${size(0.075)}\\move(${fromLeft ? -Math.round(w * 0.3) : w + Math.round(w * 0.3)},${low},${cx},${low},0,420)\\fad(0,${Math.round(fout)})`; break;
    }
    case 'pop':
      tags = `\\an5\\pos(${cx},${mid})\\fs${size(0.095)}\\fscx40\\fscy40\\alpha&HFF&\\t(0,160,\\fscx112\\fscy112\\alpha&H00&)\\t(160,300,\\fscx100\\fscy100)\\fad(0,${Math.round(fout)})`; break;
    case 'zoomBlur':
      tags = `\\an5\\pos(${cx},${mid})\\fs${size(0.09)}\\fscx150\\fscy150\\blur14\\alpha&HFF&\\t(0,520,\\fscx100\\fscy100\\blur0\\alpha&H00&)\\fad(0,${Math.round(fout)})`; break;
    case 'stamp':
      tags = `\\an5\\pos(${cx},${mid})\\fs${size(0.12)}\\fscx260\\fscy260\\frz-6\\alpha&HFF&\\1c${accent}\\t(0,130,\\fscx100\\fscy100\\alpha&H00&)\\t(130,260,\\frz-3)\\fad(0,${Math.round(fout)})`; break;
    case 'bounce':
      tags = `\\an5\\fs${size(0.085)}\\move(${cx},${mid - 260},${cx},${mid},0,260)\\t(260,380,\\fscx108\\fscy92)\\t(380,500,\\fscx100\\fscy100)\\fad(0,${Math.round(fout)})`; break;
    case 'wipe': {
      const bw = Math.round(w * 0.9);
      tags = `\\an5\\pos(${cx},${low})\\fs${size(0.075)}\\clip(${cx - Math.round(bw / 2)},0,${cx - Math.round(bw / 2)},${h})\\t(0,500,\\clip(${cx - Math.round(bw / 2)},0,${cx + Math.round(bw / 2)},${h}))\\fad(0,${Math.round(fout)})`; break;
    }
    case 'typewriter': {                                 // Latin / Cyrillic / CJK only (one karaoke syllable per character)
      const chars = [...ov.text];
      const per = Math.max(2, Math.min(9, Math.floor((Math.min(d * 0.6, 1.8) * 100) / Math.max(1, chars.length))));
      tags = `\\an5\\fs${size(0.075)}\\pos(${cx},${low})\\fad(0,${Math.round(fout)})`;
      body = chars.map((c) => `{\\k${per}}${escapeAss(c)}`).join('');
      break;
    }
    case 'caption': {                                    // one short chunk: quick scale-pop, big, lower-middle of the frame
      const y = oy != null ? mid : Math.round(h * 0.66);
      tags = `\\an5\\pos(${cx},${y})\\fs${size(0.105)}\\fscx72\\fscy72\\t(0,90,\\fscx108\\fscy108)\\t(90,170,\\fscx100\\fscy100)`;
      break;
    }
    case 'wordPop':
    default: {                                           // word by word — safe for every script (clusters stay whole)
      const per = Math.max(8, Math.min(45, Math.floor((Math.min(d * 0.65, 2.2) * 100) / Math.max(1, words.length))));
      tags = `\\an5\\fs${size(0.08)}\\pos(${cx},${low})\\fad(0,${Math.round(fout)})`;
      body = words.map((wd) => `{\\k${per}}${wd}`).join(' ');
    }
  }
  // karaoke styles use a transparent SecondaryColour (see style) so unrevealed words stay invisible
  const style = ov.style === 'typewriter' || ov.style === 'wordPop' || !ov.style ? 'Reveal' : 'Main';
  const look = LOOKS.includes(ov.look) ? ov.look : 'clean';
  const fill = assColor(ov.color);                       // an explicit colour wins over the look's fill
  const mainTags = tags + lookTags(look, accent, b) + (fill ? `\\1c${fill}` : '');
  const main = `Dialogue: ${layer},${cs(ov.start)},${cs(ov.end)},${style},,0,0,0,,{${mainTags}}${body}`;
  // neon: a second, blurred and fattened copy underneath makes the glow (not for the karaoke reveal styles)
  if (look === 'neon' && style === 'Main') {
    const glowColour = fill || accent;
    return `Dialogue: 0,${cs(ov.start)},${cs(ov.end)},${style},,0,0,0,,{${tags}\\1c${glowColour}\\3c${glowColour}\\bord${b * 4}\\be6\\shad0}${body}\n${main}`;
  }
  return main;
}

/** '#RRGGBB' / 'RRGGBB' / '#RGB' → ASS '&HBBGGRR&', or null when it is not a colour. */
function assColor(value) {
  let v = String(value == null ? '' : value).trim().replace(/^#|^0x/i, '');
  if (/^[0-9a-f]{3}$/i.test(v)) v = v.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(v)) return null;
  return `&H${v.slice(4, 6)}${v.slice(2, 4)}${v.slice(0, 2)}&`.toUpperCase();
}

/** Override tags of a look (appended after the animation tags). */
function lookTags(look, accent, b) {
  switch (look) {
    case 'neon':  return `\\1c&HFFFFFF&\\3c${accent}\\bord${Math.round(b * 0.9)}\\shad0`;
    case 'comic': return `\\1c&H00E5FF&\\3c&H000000&\\bord${b * 2}\\shad${Math.round(b * 1.6)}\\4c&H000000&`;
    case 'gold':  return `\\1c&H37AFD4&\\3c&H0A3C70&\\bord${Math.round(b * 1.4)}\\shad${b}\\4c&H000000&`;
    case 'retro': return `\\1c&HFFFFFF&\\3c${accent}\\bord${Math.round(b * 1.2)}\\shad${b * 3}\\4c&H201010&`;
    default:      return '';
  }
}

/**
 * Build the ASS file text.
 * @param {Array} overlays  from planOverlays()
 * @param {object} o        {aspect, width, height, font} — width/height (real pixels) win over aspect; font replaces the
 *                          script's default font name (e.g. one that is actually installed on this machine)
 * @returns {{ass:string, count:number, lang:string, script:string}|null}
 */
function buildAss(overlays, { aspect, width, height, font: fontOverride } = {}) {
  const list = (Array.isArray(overlays) ? overlays : []).filter((x) => x && x.text && x.end > x.start);
  if (!list.length) return null;
  const { w, h } = Number(width) > 0 && Number(height) > 0 ? { w: Math.round(Number(width)), h: Math.round(Number(height)) } : frameFor(aspect);
  // the file's font comes from the dominant script of all overlays; the worker swaps in an installed font
  const joined = list.map((x) => x.text).join(' ');
  const sc = detectScript(joined);
  const font = String(fontOverride || '').replace(/[,\r\n]/g, ' ').trim() || sc.fonts[0];
  const bord = Math.max(3, Math.round(h * 0.004));
  const styleLine = (name, secondaryAlpha) =>
    `Style: ${name},${font},${Math.round(h * 0.08)},&H00FFFFFF,${secondaryAlpha}000000,&H00101010,&H99000000,-1,0,0,0,100,100,0,0,1,${bord},3,5,40,40,40,1`;
  const header = [
    '[Script Info]',
    '; Generated by agent-forge-studio / kinetic-text',
    `; kinetic-lang: ${sc.lang}`,
    `; kinetic-fonts: ${sc.fonts.join('|')}`,
    'ScriptType: v4.00+',
    `PlayResX: ${w}`,
    `PlayResY: ${h}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    styleLine('Main', '&H00'),
    styleLine('Reveal', '&HFF'),                          // SecondaryColour fully transparent → karaoke reveal
    '',
    '[Events]',
    'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
  ];
  const lines = list.map((ov, i) => dialogue(ov, i, { w, h, script: sc }));
  return { ass: header.concat(lines).join('\n') + '\n', count: list.length, lang: sc.lang, script: sc.id };
}

module.exports = {
  STYLES, LOOKS, DEFAULTS, detectScript, phraseFrom, chooseLines, planOverlays, planWordCaptions, buildAss, frameFor, assColor,
};
