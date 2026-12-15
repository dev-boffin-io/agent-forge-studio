'use strict';

// layer-render — animated TEXT + IMAGE graphics, rendered to frames and merged into ONE file.
//
//   background   transparent (alpha)   → webm (VP9 + alpha) | mov (ProRes 4444) | png-seq (RGBA PNG frames)
//                any solid colour      → mp4 | webm | mov | png-seq
//                an existing video     → the graphics are burned onto it (over: "clip.mp4"), audio is kept
//
//   text         the kinetic-text styles (pop, slideUp, wordPop, typewriter, wipe, zoomBlur, stamp, bounce, slideSide)
//                × the graphic looks (clean, neon, comic, gold, retro), placed anywhere, in any colour. Rendered by
//                libass, so Bengali / Hindi / Arabic … are shaped correctly.
//   images       png / jpg / webp / gif (first frame): fade, zoomIn, pop, kenburns, float, slideFrom{Left,Right,Top,Bottom}
//
// Everything is one ffmpeg run (no per-pixel work in Node). libass cannot write an alpha channel, so a transparent
// text layer is rendered twice (on black and on white) and the alpha is recovered from the difference:
//     alpha = 1 - (white - black) / 255          colour = black / alpha
// which is exact for any antialiased / blurred / semi-transparent text. mergeLayer() puts an already rendered
// alpha layer (webm / mov / PNG folder) onto a video.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const guard = require('./proc-guard');
const kinetic = require('./kinetic-text');
const log = require('./log');

const FORMATS = ['png-seq', 'webm', 'mov', 'mp4'];
const IMAGE_ANIMATIONS = ['fade', 'none', 'zoomIn', 'pop', 'kenburns', 'float', 'slideFromLeft', 'slideFromRight', 'slideFromTop', 'slideFromBottom'];
const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i;
const LIMITS = { texts: 200, images: 40, maxSeconds: 600, minSide: 144, maxSide: 2160, maxFps: 60, textChars: 240 };

const COLOR_NAMES = {
  black: '000000', white: 'ffffff', red: 'ff0000', green: '00a650', blue: '0057ff', yellow: 'ffd400', orange: 'ff7a00',
  purple: '7b2ff7', pink: 'ff4fa3', gray: '808080', grey: '808080', navy: '0b1d51', teal: '0aa6a6', cyan: '00e5ff', magenta: 'ff00c8',
};
const TRANSPARENT_WORDS = new Set(['', 'transparent', 'none', 'clear', 'colorless', 'colourless', 'alpha']);

const bin = (opts) => ({
  ffmpeg: (opts && opts.ffmpeg) || process.env.FFMPEG_BIN || 'ffmpeg',
  ffprobe: (opts && opts.ffprobe) || process.env.FFPROBE_BIN || 'ffprobe',
});

/* ------------------------------------------------------------------ small helpers */

const n3 = (v) => String(Math.round(Number(v) * 1000) / 1000);
const evenInt = (v) => Math.max(2, Math.round(Number(v) / 2) * 2);
const isNum = (v) => v != null && v !== '' && Number.isFinite(Number(v));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 'transparent' | 'none' | '' → null (colourless); '#rgb' / '#rrggbb' / 0xrrggbb / a colour name → 'rrggbb'. */
function parseBackground(value) {
  if (value == null) return null;
  const raw = String(value).trim().toLowerCase();
  if (TRANSPARENT_WORDS.has(raw)) return null;
  if (COLOR_NAMES[raw]) return COLOR_NAMES[raw];
  let v = raw.replace(/^#|^0x/, '');
  if (/^[0-9a-f]{3}$/.test(v)) v = v.split('').map((c) => c + c).join('');
  if (/^[0-9a-f]{6}$/.test(v)) return v;
  throw new Error(`background "${value}" is not a colour: use "transparent", a hex colour like "#1a2a6c", or one of ${Object.keys(COLOR_NAMES).join(', ')}`);
}

const dirOf = (p) => path.dirname(p);
const MEDIA_EXT = /\.(webm|mov|mp4|mkv|png)$/i;

const modeOf = (o) => (o && o.over ? 'over' : parseBackground(o && o.background) ? 'solid' : 'transparent');

/** The output format: explicit `format`, else the extension of `out`, else webm (alpha) / mp4 (solid colour or video). */
function pickFormat(o, mode) {
  let format = o.format ? String(o.format).toLowerCase().replace(/^\./, '') : '';
  if (!format && o.out) { const e = path.extname(String(o.out)).slice(1).toLowerCase(); if (FORMATS.includes(e)) format = e; }
  return format || (mode === 'transparent' ? 'webm' : 'mp4');
}

/** A fresh output path inside `dir` (a folder for png-seq, a file otherwise). */
function defaultOut(o, dir) {
  const mode = modeOf(o);
  const format = pickFormat(o || {}, mode);
  const stem = `${String((o && o.name) || 'layer').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'layer'}-${Date.now().toString(36)}`;
  return path.join(dir, stem + (format === 'png-seq' ? '' : '.' + format));
}

/* ------------------------------------------------------------------ tool discovery (cached per binary) */

const probeCache = new Map();

function parseListNames(text) {
  return new Set(String(text).split('\n').map((l) => (l.match(/^\s*[A-Z.]{2,6}\s+(\S+)/) || [])[1]).filter(Boolean));
}

async function ffmpegInfo(opts, signal) {
  const { ffmpeg } = bin(opts);
  if (probeCache.has(ffmpeg)) return probeCache.get(ffmpeg);
  const p = (async () => {
    const enc = await guard.run(ffmpeg, ['-hide_banner', '-encoders'], { timeoutMs: 20000, signal, tag: 'ffmpeg -encoders' });
    if (enc.error && /not installed/.test(enc.error)) throw new Error('ffmpeg is not installed (apt install ffmpeg), so frames cannot be rendered');
    const fil = await guard.run(ffmpeg, ['-hide_banner', '-filters'], { timeoutMs: 20000, signal, tag: 'ffmpeg -filters' });
    return { encoders: parseListNames(enc.stdout), filters: parseListNames(fil.stdout) };
  })();
  probeCache.set(ffmpeg, p);
  p.catch(() => probeCache.delete(ffmpeg));
  return p;
}

let fontCache = null;
/** Lower-cased installed font family names, or null when fontconfig is not available. */
async function installedFonts(signal) {
  if (fontCache) return fontCache;
  const r = await guard.run('fc-list', [':', 'family'], { timeoutMs: 15000, signal, tag: 'fc-list' });
  if (!r.ok || !r.stdout) return null;
  const set = new Set();
  for (const line of r.stdout.split('\n')) for (const f of line.split(',')) { const t = f.trim().replace(/\\/g, '').toLowerCase(); if (t) set.add(t); }
  fontCache = set;
  return set;
}

/** The first font the script prefers that is actually installed (so libass does not fall back to boxes). */
async function pickFont(texts, signal) {
  const sc = kinetic.detectScript(texts.map((t) => t.text).join(' '));
  const set = await installedFonts(signal);
  if (!set) return { font: null, script: sc.id };
  const hit = sc.fonts.find((f) => set.has(f.toLowerCase()));
  if (hit) return { font: hit, script: sc.id };
  const needsFont = sc.id !== 'latin' && sc.id !== 'cyrillic';
  return {
    font: null, script: sc.id,
    warning: needsFont ? `no installed font covers ${sc.id} text (looked for ${sc.fonts.slice(0, 3).join(', ')}): install one (apt install fonts-noto-core) or pass fontsDir, otherwise the text may draw as empty boxes` : undefined,
  };
}

async function probeVideo(file, opts, signal) {
  const { ffprobe } = bin(opts);
  const r = await guard.run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate:format=duration', '-of', 'json', file], { timeoutMs: 30000, signal, tag: 'ffprobe' });
  if (!r.ok) throw new Error(`could not read the video "${path.basename(file)}": ${r.error || String(r.stderr).trim().split('\n').pop() || 'ffprobe failed'}`);
  let j; try { j = JSON.parse(r.stdout); } catch { throw new Error(`ffprobe returned invalid JSON for "${path.basename(file)}"`); }
  const s = (j.streams || [])[0];
  if (!s || !s.width || !s.height) throw new Error(`"${path.basename(file)}" has no video stream`);
  const frac = (v) => { const [a, b] = String(v || '0/1').split('/').map(Number); return b ? a / b : 0; };
  const fps = frac(s.avg_frame_rate) || frac(s.r_frame_rate) || 30;
  return { width: Number(s.width), height: Number(s.height), fps: Math.round(fps * 1000) / 1000, duration: Number(j.format && j.format.duration) || 0 };
}

/* ------------------------------------------------------------------ validation → spec */

function parseTexts(list, warnings) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('texts must be a list of {text, start, end, style, look, color, x, y, size}');
  if (list.length > LIMITS.texts) throw new Error(`too many texts (${list.length}; max ${LIMITS.texts})`);
  let cursor = 0;
  return list.map((raw, i) => {
    const t = raw && typeof raw === 'object' ? raw : { text: raw };
    const text = String(t.text == null ? '' : t.text).replace(/[\u0000-\u0008\u000b-\u001f]+/g, ' ').trim();
    if (!text) throw new Error(`texts[${i}] has no text`);
    if ([...text].length > LIMITS.textChars) throw new Error(`texts[${i}] is too long (${[...text].length} characters; max ${LIMITS.textChars}): split it into several texts`);
    let style = t.style ? String(t.style) : kinetic.STYLES.filter((x) => x !== 'caption')[i % (kinetic.STYLES.length - 1)];
    if (!kinetic.STYLES.includes(style)) throw new Error(`texts[${i}].style "${style}" is not one of ${kinetic.STYLES.join(', ')}`);
    const look = t.look ? String(t.look) : 'clean';
    if (!kinetic.LOOKS.includes(look)) throw new Error(`texts[${i}].look "${look}" is not one of ${kinetic.LOOKS.join(', ')}`);
    if (t.color != null && t.color !== '' && !kinetic.assColor(t.color)) throw new Error(`texts[${i}].color "${t.color}" is not a hex colour like "#ffcc00"`);
    if (style === 'typewriter' && kinetic.detectScript(text).complex) {
      style = 'wordPop';
      warnings.push(`texts[${i}]: a per-letter typewriter would break ${kinetic.detectScript(text).id} letters apart, so wordPop is used`);
    }
    const start = isNum(t.start) ? Number(t.start) : cursor;
    if (start < 0) throw new Error(`texts[${i}].start must be 0 or more`);
    const words = text.split(/\s+/).length;
    const end = isNum(t.end) ? Number(t.end) : start + clamp(0.5 + words * 0.35, 1.6, 4);
    if (!(end > start)) throw new Error(`texts[${i}].end (${end}) must be after its start (${start})`);
    cursor = end;
    return { text, start, end, style, look, color: t.color ? String(t.color) : undefined, x: isNum(t.x) ? clamp(Number(t.x), 0, 1) : undefined, y: isNum(t.y) ? clamp(Number(t.y), 0, 1) : undefined, size: isNum(t.size) ? clamp(Number(t.size), 0.3, 3) : undefined };
  });
}

function parseImages(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('images must be a list of {file, start, end, x, y, width, animation, opacity}');
  if (list.length > LIMITS.images) throw new Error(`too many images (${list.length}; max ${LIMITS.images})`);
  return list.map((raw, i) => {
    const im = raw && typeof raw === 'object' ? raw : { file: raw };
    const file = String(im.file || '');
    if (!file) throw new Error(`images[${i}] has no file`);
    if (/\.svg$/i.test(file)) throw new Error(`images[${i}]: SVG is not read directly: convert it to PNG first (graphics_render)`);
    if (!IMAGE_EXT.test(file)) throw new Error(`images[${i}]: "${path.basename(file)}" is not a png / jpg / webp / bmp / gif image`);
    let st; try { st = fs.statSync(file); } catch { throw new Error(`images[${i}]: file not found: ${file}`); }
    if (!st.isFile()) throw new Error(`images[${i}]: not a file: ${file}`);
    const animation = im.animation ? String(im.animation) : 'fade';
    if (!IMAGE_ANIMATIONS.includes(animation)) throw new Error(`images[${i}].animation "${animation}" is not one of ${IMAGE_ANIMATIONS.join(', ')}`);
    const start = isNum(im.start) ? Number(im.start) : 0;
    if (start < 0) throw new Error(`images[${i}].start must be 0 or more`);
    if (isNum(im.end) && !(Number(im.end) > start)) throw new Error(`images[${i}].end (${im.end}) must be after its start (${start})`);
    return {
      file, start, end: isNum(im.end) ? Number(im.end) : undefined, animation,
      x: isNum(im.x) ? clamp(Number(im.x), -0.5, 1.5) : 0.5, y: isNum(im.y) ? clamp(Number(im.y), -0.5, 1.5) : 0.5,
      width: isNum(im.width) ? clamp(Number(im.width), 0.02, 1.5) : 0.3,
      opacity: isNum(im.opacity) ? clamp(Number(im.opacity), 0, 1) : 1,
    };
  });
}

/**
 * Validate the request and resolve everything the encoder needs (sizes, duration, fonts, defaults).
 * Paths (images[].file, over, audio, out, fontsDir) must already be absolute — the tool layer resolves them inside the workspace.
 * @returns {Promise<object>} spec
 */
async function prepare(opts = {}, { signal } = {}) {
  const warnings = [];
  const o = opts || {};
  const texts = parseTexts(o.texts, warnings);
  const images = parseImages(o.images);
  const over = o.over ? String(o.over) : null;
  const colour = over ? null : parseBackground(o.background);
  const mode = over ? 'over' : colour ? 'solid' : 'transparent';
  if (over && o.background != null && String(o.background).trim() && !TRANSPARENT_WORDS.has(String(o.background).trim().toLowerCase())) warnings.push('background is ignored when "over" (an existing video) is given');
  if (!texts.length && !images.length) throw new Error('nothing to render: give at least one of texts or images');

  const format = pickFormat(o, mode);
  if (!FORMATS.includes(format)) throw new Error(`unsupported format "${o.format}" (use ${FORMATS.join(', ')})`);
  if (format === 'mp4' && mode === 'transparent') throw new Error('MP4 cannot hold transparency: use webm (VP9 + alpha), mov (ProRes 4444) or png-seq for a colourless background, or give a background colour for MP4');

  let width; let height; let fps; let probe = null;
  if (over) {
    try { if (!fs.statSync(over).isFile()) throw new Error('x'); } catch { throw new Error(`video to put the graphics on not found: ${over}`); }
    probe = await probeVideo(over, o, signal);
    width = evenInt(probe.width); height = evenInt(probe.height);
    fps = isNum(o.fps) ? clamp(Number(o.fps), 1, LIMITS.maxFps) : clamp(probe.fps || 30, 1, LIMITS.maxFps);
  } else {
    fps = isNum(o.fps) ? clamp(Number(o.fps), 1, LIMITS.maxFps) : 30;
    if (isNum(o.width) && isNum(o.height)) { width = evenInt(o.width); height = evenInt(o.height); }
    else {
      const res = clamp(isNum(o.resolution) ? Number(o.resolution) : 1080, LIMITS.minSide, LIMITS.maxSide);   // short side in px
      const f = kinetic.frameFor(o.aspect || '16:9');
      width = evenInt(f.w * res / 1080); height = evenInt(f.h * res / 1080);
    }
  }
  if (Math.min(width, height) < LIMITS.minSide || Math.max(width, height) > LIMITS.maxSide * 2) throw new Error(`frame size ${width}x${height} is out of range`);

  const explicitEnds = [...texts.map((t) => t.end), ...images.filter((i) => i.end != null).map((i) => i.end)];
  let duration = isNum(o.duration) ? Number(o.duration) : over && probe.duration ? probe.duration : explicitEnds.length ? Math.max(...explicitEnds) + 0.25 : 3;
  if (over && isNum(o.duration) && probe.duration) duration = Math.min(duration, probe.duration);
  if (!(duration > 0)) throw new Error('duration must be greater than 0');
  if (duration > LIMITS.maxSeconds) throw new Error(`duration ${duration}s is over the ${LIMITS.maxSeconds}s limit: render it in parts`);
  duration = Math.round(duration * 1000) / 1000;

  for (const t of texts) {
    if (t.start >= duration) throw new Error(`text "${t.text.slice(0, 24)}" starts at ${t.start}s, after the end of the ${duration}s clip`);
    if (t.end > duration) { warnings.push(`text "${t.text.slice(0, 24)}" was cut to end with the clip (${duration}s)`); t.end = duration; }
  }
  for (const im of images) {
    if (im.start >= duration) throw new Error(`image ${path.basename(im.file)} starts at ${im.start}s, after the end of the ${duration}s clip`);
    if (im.end == null || im.end > duration) im.end = duration;
  }

  let audio = null;
  if (o.audio) {
    audio = String(o.audio);
    try { if (!fs.statSync(audio).isFile()) throw new Error('x'); } catch { throw new Error(`audio file not found: ${audio}`); }
    if (!['mp4', 'mov'].includes(format)) { warnings.push(`audio is ignored: ${format} output has no audio track (use mp4 or mov)`); audio = null; }
  }

  let font = o.font ? String(o.font) : null;
  if (texts.length && !font) {
    const pick = await pickFont(texts, signal);
    font = pick.font;
    if (pick.warning && !o.fontsDir) warnings.push(pick.warning);
  }
  let fontsDir = o.fontsDir ? String(o.fontsDir) : null;
  if (fontsDir) {
    if (/['\n\r]/.test(fontsDir)) { warnings.push('fontsDir contains a quote character and was ignored'); fontsDir = null; }
    else { try { if (!fs.statSync(fontsDir).isDirectory()) throw new Error('x'); } catch { warnings.push(`fontsDir not found and ignored: ${fontsDir}`); fontsDir = null; } }
  }

  const defaultName = `layer-${Date.now().toString(36)}`;
  const out = o.out ? String(o.out) : path.join(process.cwd(), defaultName + (format === 'png-seq' ? '' : '.' + format));
  return { mode, bg: colour, over, width, height, fps, duration, texts, images, format, out, audio, font, fontsDir, warnings, probe };
}

/* ------------------------------------------------------------------ filter graph */

/** Image animation → filter fragments. `S`/`E` are the image's start/end seconds. */
function imageMotion(im, W, H) {
  const S = n3(im.start); const E = n3(im.end);
  const life = Math.max(0.1, im.end - im.start);
  const p = (dur) => `clip((t-${S})/${n3(dur)},0,1)`;
  const settle = `pow(1-${p(0.6)},3)`;                  // 1 → 0 with an ease-out
  const e = `(1-pow(1-${p(0.5)},3))`;                   // 0 → 1 with an ease-out
  let zoom = null; let dx = '0'; let dy = '0';
  switch (im.animation) {
    case 'zoomIn':        zoom = `(0.6+0.4*${e})`; break;
    case 'pop':           zoom = `(0.4+0.6*${e}+0.12*sin(PI*${p(0.5)}))`; break;
    case 'kenburns':      zoom = `(1+0.14*clip((t-${S})/${n3(life)},0,1))`; break;
    case 'float':         dy = `${n3(H * 0.012)}*sin(2*PI*(t-${S})/3.2)`; break;
    case 'slideFromLeft':   dx = `-${n3(W * 0.6)}*${settle}`; break;
    case 'slideFromRight':  dx = `${n3(W * 0.6)}*${settle}`; break;
    case 'slideFromTop':    dy = `-${n3(H * 0.6)}*${settle}`; break;
    case 'slideFromBottom': dy = `${n3(H * 0.6)}*${settle}`; break;
    default: break;
  }
  const fadeIn = im.animation === 'none' ? 0 : Math.min(0.4, life / 3);
  const fadeOut = im.animation === 'none' ? 0 : Math.min(0.35, life / 3);
  return { S, E, zoom, dx, dy, fadeIn, fadeOut };
}

function imageFilters(im, inputIdx, label, W, H) {
  const m = imageMotion(im, W, H);
  const px = Math.max(8, Math.round(W * im.width));
  const f = [`[${inputIdx}:v]format=rgba`, `scale=${px}:-1:flags=lanczos`];
  if (im.opacity < 1) f.push(`colorchannelmixer=aa=${n3(im.opacity)}`);
  // fade before the animated zoom: that scale changes the frame size every frame, which the fade filter cannot
  // reinitialise for (overlay can), so keep the fades on the constant-size source.
  if (m.fadeIn > 0) f.push(`fade=t=in:st=${m.S}:d=${n3(m.fadeIn)}:alpha=1`);
  if (m.fadeOut > 0) f.push(`fade=t=out:st=${n3(Math.max(0, im.end - m.fadeOut))}:d=${n3(m.fadeOut)}:alpha=1`);
  if (m.zoom) f.push(`scale=w='max(2,iw*${m.zoom})':h='max(2,ih*${m.zoom})':eval=frame:flags=bicubic`);
  const overlay = `x='W*${n3(im.x)}-w/2+${m.dx}':y='H*${n3(im.y)}-h/2+${m.dy}':enable='between(t,${m.S},${m.E})':format=auto`;
  return { chain: `${f.join(',')}[${label}]`, overlay };
}

function escFontsDir(p) { return p.replace(/\\/g, '/').replace(/:/g, '\\:'); }

/**
 * The complete ffmpeg input list + filter graph for a spec.
 * @returns {{inputs:string[][], graph:string, hasAudioInput:number|null}}
 */
function buildGraph(spec, { assFile = 'k.ass' } = {}) {
  const { width: W, height: H, fps, duration: D } = spec;
  const size = `s=${W}x${H}:r=${fps}:d=${n3(D)}`;
  const inputs = []; const parts = [];
  const add = (args) => { inputs.push(args); return inputs.length - 1; };
  const ass = `ass=${assFile}${spec.fontsDir ? `:fontsdir='${escFontsDir(spec.fontsDir)}'` : ''}`;
  const hasText = spec.texts.length > 0;

  // 1. the canvas the images are laid on
  let base;                                              // label of the canvas stream
  if (spec.mode === 'over') {
    const i = add(['-i', spec.over]);
    parts.push(`[${i}:v]fps=${fps},setsar=1[base]`);
    base = 'base';
  } else if (spec.mode === 'solid') {
    const i = add(['-f', 'lavfi', '-i', `color=c=0x${spec.bg}:${size},format=rgba`]);
    parts.push(`[${i}:v]null[base]`);
    base = 'base';
  } else if (spec.images.length) {
    // format=rgba must be INSIDE the lavfi string, or the colour source drops its alpha
    const i = add(['-f', 'lavfi', '-i', `color=c=black@0.0:${size},format=rgba`]);
    parts.push(`[${i}:v]null[base]`);
    base = 'base';
  } else base = null;

  // 2. image layers (each animated), overlaid in the order given
  let cur = base;
  spec.images.forEach((im, k) => {
    const idx = add(['-loop', '1', '-framerate', String(fps), '-t', n3(D), '-i', im.file]);
    const f = imageFilters(im, idx, `im${k}`, W, H);
    parts.push(f.chain);
    parts.push(`[${cur}][im${k}]overlay=${f.overlay}[mix${k}]`);
    cur = `mix${k}`;
  });

  // 3. text
  let out;
  if (spec.mode === 'transparent') {
    if (hasText) {
      // format=rgb24 INSIDE the lavfi string: a yuv colour source round-trips through limited range and leaves a
      // thin non-zero alpha everywhere, so the recovered matte would not be fully transparent.
      const ib = add(['-f', 'lavfi', '-i', `color=c=black:${size},format=rgb24`]);
      const iw = add(['-f', 'lavfi', '-i', `color=c=white:${size},format=rgb24`]);
      parts.push(`[${ib}:v]${ass},format=rgb24,split[tb1][tb2]`);
      parts.push(`[${iw}:v]${ass},format=rgb24[tw]`);
      parts.push('[tw][tb1]blend=all_mode=subtract,format=gray,negate,split[ta1][ta2]');   // (1 - white + black) = alpha
      parts.push('[tb2]format=gbrp[tbp]');
      parts.push('[tbp][ta1]unpremultiply[tc]');                                         // colour = black / alpha
      parts.push('[tc][ta2]alphamerge,format=rgba[txt]');
      if (cur) { parts.push(`[${cur}][txt]overlay=format=auto,format=rgba[out]`); }
      else parts.push('[txt]null[out]');
    } else parts.push(`[${cur}]format=rgba[out]`);
    out = 'out';
  } else {
    parts.push(hasText ? `[${cur}]${ass}[out]` : `[${cur}]null[out]`);
    out = 'out';
  }
  return { inputs, graph: parts.join(';'), out };
}

/* ------------------------------------------------------------------ encoders */

function encoderArgs(spec, info) {
  const alpha = spec.mode === 'transparent';
  const need = (name, hint) => { if (info && info.encoders && !info.encoders.has(name)) throw new Error(`this ffmpeg has no ${name} encoder${hint ? ` (${hint})` : ''}`); };
  switch (spec.format) {
    case 'webm':
      need('libvpx-vp9', 'try mov or png-seq');
      return ['-c:v', 'libvpx-vp9', '-pix_fmt', alpha ? 'yuva420p' : 'yuv420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', alpha ? '24' : '28', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4'];
    case 'mov':
      need('prores_ks', 'try webm or png-seq');
      return alpha
        ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-vendor', 'apl0']
        : ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-vendor', 'apl0'];
    case 'mp4':
      need('libx264', 'try webm');
      return ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
    default:
      return ['-c:v', 'png', '-pix_fmt', alpha ? 'rgba' : 'rgb24'];
  }
}

/* ------------------------------------------------------------------ running ffmpeg with progress */

async function runFfmpeg({ ffmpeg, args, cwd, duration, signal, timeoutMs, onProgress, progressFile, tag }) {
  let timer = null;
  if (onProgress && progressFile) {
    timer = setInterval(() => {
      fs.readFile(progressFile, 'utf8', (err, text) => {
        if (err || !text) return;
        const all = text.match(/out_time_us=(\d+)/g);
        if (!all) return;
        const us = Number(all[all.length - 1].split('=')[1]);
        if (Number.isFinite(us) && duration > 0) { try { onProgress(clamp(us / 1e6 / duration, 0, 0.99)); } catch { /* a listener must not break the render */ } }
      });
    }, 500);
    timer.unref();
  }
  try {
    const r = await guard.run(ffmpeg, args, { cwd, timeoutMs, signal, tag });
    if (r.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
    if (!r.ok) {
      const tail = String(r.stderr || '').trim().split('\n').filter(Boolean).slice(-5).join(' | ');
      throw new Error(r.error || `ffmpeg failed${tail ? ': ' + tail : ''}`);
    }
    return r;
  } finally { if (timer) clearInterval(timer); }
}

async function makeWorkDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'layer-'));
}

const rmQuiet = (p) => fsp.rm(p, { recursive: true, force: true }).catch(() => {});
const frameFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^frame_\d+\.png$/.test(f)) : []);

/* ------------------------------------------------------------------ public: render */

/**
 * Render text + image animation to frames and merge them into one file.
 * @param {object} opts  {texts, images, background, over, format, out, aspect, resolution, width, height, fps, duration, audio, font, fontsDir, ffmpeg}
 * @param {{signal?:AbortSignal, onProgress?:(p:number)=>void, timeoutMs?:number}} [run]
 */
async function render(opts, run = {}) {
  const { signal, onProgress } = run;
  const info = await ffmpegInfo(opts, signal);
  const spec = await prepare(opts, { signal });
  if (spec.texts.length && info.filters && info.filters.size && !info.filters.has('ass')) throw new Error('this ffmpeg was built without libass (the "ass" filter), so animated text cannot be drawn: install a full ffmpeg build');
  const enc = encoderArgs(spec, info);
  const t0 = Date.now();
  const work = await makeWorkDir();
  try {
    let assText = null;
    if (spec.texts.length) {
      const built = kinetic.buildAss(spec.texts, { width: spec.width, height: spec.height, font: spec.font || undefined });
      if (!built) throw new Error('no text could be laid out');
      assText = built.ass;
      await fsp.writeFile(path.join(work, 'k.ass'), assText, 'utf8');
    }
    const g = buildGraph(spec);
    const inputs = g.inputs.flat();
    const audioIdx = spec.audio ? g.inputs.length : null;
    const progressFile = path.join(work, 'progress.txt');

    // output target: a temp sibling file (renamed when finished) or a frame folder
    await fsp.mkdir(spec.format === 'png-seq' ? spec.out : dirOf(spec.out), { recursive: true });
    let target; let finalFile = null;
    if (spec.format === 'png-seq') {
      const old = fs.readdirSync(spec.out);
      const foreign = old.filter((f) => !/^frame_\d+\.png$/.test(f) && f !== 'layer.json');
      if (foreign.length) throw new Error(`output folder "${spec.out}" already contains other files (${foreign.slice(0, 3).join(', ')}): pick an empty folder or a new name`);
      for (const f of old) fs.rmSync(path.join(spec.out, f), { force: true });
      target = path.join(spec.out, 'frame_%05d.png');
    } else {
      const ext = '.' + spec.format;
      finalFile = spec.out.replace(MEDIA_EXT, '') + ext;           // the name always matches what is inside
      target = finalFile.slice(0, -ext.length) + '.partial' + ext;
    }

    const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', progressFile, '-nostats', ...inputs];
    if (audioIdx != null) args.push('-i', spec.audio);
    args.push('-filter_complex', g.graph, '-map', `[${g.out}]`);
    if (audioIdx != null) args.push('-map', `${audioIdx}:a:0`);
    else if (spec.mode === 'over' && ['mp4', 'mov'].includes(spec.format)) args.push('-map', '0:a?');
    args.push(...enc);
    if (['mp4', 'mov'].includes(spec.format) && (audioIdx != null || spec.mode === 'over')) args.push('-c:a', 'aac', '-b:a', '192k');
    args.push('-r', String(spec.fps), '-t', n3(spec.duration), target);

    const timeoutMs = Number(run.timeoutMs) > 0 ? Number(run.timeoutMs) : 30 * 60 * 1000;
    try {
      await runFfmpeg({ ffmpeg: bin(opts).ffmpeg, args, cwd: work, duration: spec.duration, signal, timeoutMs, onProgress, progressFile, tag: 'ffmpeg layer render' });
    } catch (e) {
      if (finalFile) await rmQuiet(target);
      throw e;
    }

    let result;
    if (spec.format === 'png-seq') {
      const n = frameFiles(spec.out).length;
      if (!n) throw new Error('ffmpeg finished but wrote no frames');
      const meta = { fps: spec.fps, width: spec.width, height: spec.height, frames: n, alpha: spec.mode === 'transparent', pattern: 'frame_%05d.png', duration: spec.duration };
      await fsp.writeFile(path.join(spec.out, 'layer.json'), JSON.stringify(meta, null, 1));
      result = { out: spec.out, pattern: meta.pattern, frames: n, bytes: frameFiles(spec.out).reduce((a, f) => a + fs.statSync(path.join(spec.out, f)).size, 0) };
    } else {
      const st = await fsp.stat(target).catch(() => null);
      if (!st || st.size < 100) throw new Error('ffmpeg finished but the output file is empty');
      await fsp.rename(target, finalFile);
      result = { out: finalFile, bytes: st.size, frames: Math.round(spec.duration * spec.fps) };
    }
    if (onProgress) try { onProgress(1); } catch { /* ignore */ }
    return {
      ...result, format: spec.format, mode: spec.mode, transparent: spec.mode === 'transparent',
      background: spec.mode === 'solid' ? '#' + spec.bg : spec.mode === 'over' ? 'video' : 'transparent',
      width: spec.width, height: spec.height, fps: spec.fps, duration: spec.duration,
      texts: spec.texts.length, images: spec.images.length, font: spec.font || null,
      warnings: spec.warnings, tookMs: Date.now() - t0,
    };
  } finally { await rmQuiet(work); }
}

/* ------------------------------------------------------------------ public: merge a rendered layer onto a video */

/**
 * Put an alpha layer (webm / mov / a png-seq folder / a single png) on top of a video.
 * @param {{base:string, layer:string, out:string, start?:number, x?:number, y?:number, fit?:boolean, fps?:number}} opts
 */
async function merge(opts, run = {}) {
  const { signal, onProgress } = run;
  const o = opts || {};
  const base = String(o.base || ''); const layer = String(o.layer || ''); const outFile = String(o.out || '');
  if (!base || !layer || !outFile) throw new Error('merge needs base (video), layer (webm / mov / png folder / png) and out');
  for (const [k, v] of [['base', base], ['layer', layer]]) { if (!fs.existsSync(v)) throw new Error(`${k} not found: ${v}`); }
  const info = await ffmpegInfo(o, signal);
  if (info.encoders.size && !info.encoders.has('libx264')) throw new Error('this ffmpeg has no libx264 encoder');
  const bp = await probeVideo(base, o, signal);

  const layerIn = [];
  let layerFps = null; let layerSize = null;
  const st = fs.statSync(layer);
  if (st.isDirectory()) {
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(layer, 'layer.json'), 'utf8')); } catch { /* optional */ }
    if (!frameFiles(layer).length) throw new Error(`no frame_NNNNN.png files in ${layer}`);
    layerFps = isNum(o.fps) ? Number(o.fps) : Number(meta.fps) || 30;
    layerIn.push('-framerate', String(layerFps), '-start_number', '1', '-i', path.join(layer, 'frame_%05d.png'));
  } else if (/\.webm$/i.test(layer)) {
    layerIn.push('-c:v', 'libvpx-vp9', '-i', layer);                 // the native vp9 decoder drops the alpha channel
    layerSize = await probeVideo(layer, o, signal).catch(() => null);
  } else if (/\.(mov|mkv)$/i.test(layer)) {
    layerIn.push('-i', layer);
    layerSize = await probeVideo(layer, o, signal).catch(() => null);
  } else if (/\.(png|webp)$/i.test(layer)) layerIn.push('-loop', '1', '-framerate', String(bp.fps || 30), '-i', layer);
  else throw new Error('layer must be a .webm, .mov, a png-seq folder, or a .png');

  const start = isNum(o.start) ? Math.max(0, Number(o.start)) : 0;
  const w = evenInt(bp.width); const h = evenInt(bp.height);
  const chain = ['[1:v]format=rgba'];
  if (o.fit !== false) chain.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos`);
  if (start > 0) chain.push(`setpts=PTS+${n3(start)}/TB`);
  const ox = isNum(o.x) ? `W*${n3(o.x)}-w/2` : '(W-w)/2';
  const oy = isNum(o.y) ? `H*${n3(o.y)}-h/2` : '(H-h)/2';
  const graph = `[0:v]setsar=1[b];${chain.join(',')}[l];[b][l]overlay=x='${ox}':y='${oy}':format=auto:eof_action=pass[out]`;

  const ext = /\.(mp4|mov|mkv)$/i.test(outFile) ? path.extname(outFile) : '.mp4';
  const finalFile = outFile.replace(MEDIA_EXT, '') + ext;
  const target = finalFile.slice(0, -ext.length) + '.partial' + ext;
  await fsp.mkdir(dirOf(finalFile), { recursive: true });
  const work = await makeWorkDir();
  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', path.join(work, 'progress.txt'), '-nostats',
    '-i', base, ...layerIn, '-filter_complex', graph, '-map', '[out]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'copy', '-t', n3(bp.duration || 1e6), target];
  try {
    try {
      await runFfmpeg({ ffmpeg: bin(o).ffmpeg, args, cwd: work, duration: bp.duration, signal, timeoutMs: Number(run.timeoutMs) > 0 ? Number(run.timeoutMs) : 30 * 60 * 1000, onProgress, progressFile: path.join(work, 'progress.txt'), tag: 'ffmpeg layer merge' });
    } catch (e) { await rmQuiet(target); throw e; }
    const s = await fsp.stat(target).catch(() => null);
    if (!s || s.size < 100) throw new Error('ffmpeg finished but the output file is empty');
    await fsp.rename(target, finalFile);
    if (onProgress) try { onProgress(1); } catch { /* ignore */ }
    return { out: finalFile, bytes: s.size, width: bp.width, height: bp.height, duration: bp.duration, layer: path.basename(layer), layerFps, layerSize: layerSize ? `${layerSize.width}x${layerSize.height}` : null };
  } finally { await rmQuiet(work); }
}

/* ------------------------------------------------------------------ background jobs (start / status / cancel) */

const jobs = new Map();
const MAX_JOBS = 40;

function startJob(kind, opts, run = {}) {
  const id = `${kind}-${crypto.randomBytes(4).toString('hex')}`;
  const ac = new AbortController();
  const job = { id, kind, status: 'running', progress: 0, result: null, error: null, startedAt: Date.now(), finishedAt: null, controller: ac };
  jobs.set(id, job);
  while (jobs.size > MAX_JOBS) {                                       // forget the oldest finished jobs
    const old = [...jobs.values()].find((j) => j.status !== 'running');
    if (!old) break;
    jobs.delete(old.id);
  }
  const fn = kind === 'merge' ? merge : render;
  Promise.resolve().then(() => fn(opts, { ...run, signal: ac.signal, onProgress: (p) => { job.progress = Math.round(p * 100) / 100; } }))
    .then((res) => { job.status = 'succeeded'; job.progress = 1; job.result = res; })
    .catch((e) => { job.status = e && e.cancelled ? 'cancelled' : 'failed'; job.error = e && e.message ? e.message : String(e); if (job.status === 'failed') log.warn('layer-render', `job ${id} failed`, e); })
    .finally(() => { job.finishedAt = Date.now(); });
  return id;
}

function jobStatus(id, { cancel = false } = {}) {
  const job = jobs.get(String(id));
  if (!job) return null;
  if (cancel && job.status === 'running') job.controller.abort();
  const { controller, ...view } = job;
  return view;
}

module.exports = {
  FORMATS, IMAGE_ANIMATIONS, LIMITS, STYLES: kinetic.STYLES, LOOKS: kinetic.LOOKS,
  parseBackground, modeOf, pickFormat, defaultOut, prepare, buildGraph, render, merge, startJob, jobStatus, ffmpegInfo,
  parseListNames, pickFont,
};
