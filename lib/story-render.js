'use strict';

// story-render — one STILL picture (a generated illustration, a photo, a render) becomes a moving clip. CPU only, one ffmpeg run.
//
//   image  ──►  cover-crop to the frame  ──►  Ken Burns move (zoom / pan / drift)
//          ──►  bloom + flicker (fire, lamps)  ──►  particle layer (rain, snow, dust, fireflies, embers)
//          ──►  vignette  ──►  labels / captions burned by libass (Bengali, Hindi … shaped correctly)  ──►  fade  ──►  mp4
//
// It is the "illustrated" scene kind of the studio flow: the picture comes from image_generate (a provider model, no GPU
// needed here) and everything that moves is made on the CPU. No audio is written; the studio flow adds the voice.
//
// Particles are not simulated per frame in Node. One small ffmpeg call makes a tall random-speckle tile (cached), and the
// main graph scrolls a window over it with crop expressions and screen-blends it onto the picture.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const guard = require('./proc-guard');
const kinetic = require('./kinetic-text');
const layer = require('./layer-render');

const MOTIONS = ['zoomIn', 'zoomOut', 'panLeft', 'panRight', 'panUp', 'panDown', 'drift', 'none'];
const AUTO_MOTIONS = ['zoomIn', 'panRight', 'zoomOut', 'panLeft', 'drift', 'panUp'];
const ASPECTS = { '9:16': [9, 16], '16:9': [16, 9], '1:1': [1, 1], '4:5': [4, 5] };
const LIMITS = { minSeconds: 0.5, maxSeconds: 60, minSide: 240, maxSide: 1440, maxFps: 60, labels: 12, labelChars: 80 };
const IMAGE_EXT = /\.(png|jpe?g|webp|bmp)$/i;

// density: share of pixels that become a speckle · sigma/sigmaV: blur (sigmaV » sigma = streaks) · gain: brightness
// speed: window travel in frame-heights per second (negative = upwards) · sway: horizontal sine drift in frame-widths
// tint: colour multipliers of the speckle layer · opacity: strength of the screen blend
const PARTICLES = {
  rain:      { density: 0.9988,  sigma: 0.5, sigmaV: 16,  gain: 4,  speed: 0.95,  sway: 0,    tint: [0.75, 0.85, 1.0], opacity: 0.55 },
  snow:      { density: 0.9992,  sigma: 1.4, sigmaV: 1.4, gain: 4,  speed: 0.10,  sway: 0.05, tint: [1, 1, 1],          opacity: 0.85 },
  dust:      { density: 0.9990,  sigma: 1.0, sigmaV: 1.0, gain: 3,  speed: -0.03, sway: 0.03, tint: [1, 0.9, 0.7],      opacity: 0.45 },
  fireflies: { density: 0.99985, sigma: 3.0, sigmaV: 3.0, gain: 16, speed: -0.04, sway: 0.08, tint: [1, 0.92, 0.4],     opacity: 0.9 },
  embers:    { density: 0.99955, sigma: 1.5, sigmaV: 2.5, gain: 8,  speed: -0.22, sway: 0.04, tint: [1, 0.5, 0.15],     opacity: 0.9 },
};
const PARTICLE_NAMES = ['none', ...Object.keys(PARTICLES)];

const bin = (opts) => ({ ffmpeg: (opts && opts.ffmpeg) || process.env.FFMPEG_BIN || 'ffmpeg' });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const even = (v) => Math.max(2, Math.round(Number(v) / 2) * 2);
const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const f3 = (v) => String(Math.round(Number(v) * 1000) / 1000);

/** Frame size from an aspect name (or an explicit width/height); the short side defaults to 720. */
function frameSize({ aspect, width, height, resolution } = {}) {
  if (num(width, 0) > 0 && num(height, 0) > 0) return { W: even(clamp(width, LIMITS.minSide, LIMITS.maxSide * 2)), H: even(clamp(height, LIMITS.minSide, LIMITS.maxSide * 2)) };
  const a = String(aspect || '9:16').trim().replace(/x|\//g, ':');
  const [aw, ah] = ASPECTS[a] || ASPECTS['9:16'];
  const short = clamp(Math.round(num(resolution, 720)), LIMITS.minSide, LIMITS.maxSide);
  return aw >= ah ? { W: even(short * aw / ah), H: even(short) } : { W: even(short), H: even(short * ah / aw) };
}

/** Validate + normalise the options. Never touches the disk. Returns {spec, warnings}. */
function plan(opts = {}) {
  const warnings = [];
  const { W, H } = frameSize(opts);
  const fps = clamp(Math.round(num(opts.fps, 30)), 8, LIMITS.maxFps);
  const duration = clamp(num(opts.duration, 5), LIMITS.minSeconds, LIMITS.maxSeconds);
  if (num(opts.duration, 5) !== duration) warnings.push(`duration ${opts.duration} was clamped to ${duration}s`);
  let motion = String(opts.motion || 'zoomIn');
  if (!MOTIONS.includes(motion)) { warnings.push(`unknown motion "${motion}" → zoomIn (use: ${MOTIONS.join(', ')})`); motion = 'zoomIn'; }
  let particles = String(opts.particles || 'none');
  if (!PARTICLE_NAMES.includes(particles)) { warnings.push(`unknown particles "${particles}" → none (use: ${PARTICLE_NAMES.join(', ')})`); particles = 'none'; }
  const labels = [];
  for (const l of (Array.isArray(opts.labels) ? opts.labels : []).slice(0, LIMITS.labels)) {
    const text = String((l && l.text) || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.labelChars);
    if (!text) continue;
    const start = clamp(num(l.start, 0.2), 0, duration - 0.2);
    const end = clamp(num(l.end, duration - 0.1), start + 0.2, duration);
    labels.push({ text, start, end, x: l.x, y: num(l.y, 0.12), size: l.size, style: kinetic.STYLES.includes(l.style) ? l.style : 'pop', look: kinetic.LOOKS.includes(l.look) ? l.look : 'clean', color: l.color });
  }
  if ((opts.labels || []).length > LIMITS.labels) warnings.push(`only the first ${LIMITS.labels} labels are used`);
  return {
    warnings,
    spec: {
      W, H, fps, duration, frames: Math.max(2, Math.round(duration * fps)), motion,
      intensity: clamp(num(opts.intensity, 0.14), 0, 0.5),
      particles, particleOpacity: clamp(num(opts.particleOpacity, particles === 'none' ? 0 : PARTICLES[particles].opacity), 0, 1),
      bloom: opts.bloom === true ? 0.3 : clamp(num(opts.bloom, 0), 0, 0.8),
      flicker: !!opts.flicker, vignette: opts.vignette === false ? 0 : clamp(num(opts.vignette, 0.5), 0, 1),
      fade: clamp(num(opts.fade, 0.12), 0, 1),
      labels,
      caption: opts.caption && String(opts.caption.text || opts.caption).trim() ? { text: String(opts.caption.text || opts.caption).trim(), look: opts.caption.look, wordsPerCaption: opts.caption.wordsPerCaption } : null,
    },
  };
}

/* ------------------------------------------------------------------ the filter graph (pure, unit-tested) */

/** zoompan expressions for a motion. N = frames, I = intensity. `on` = output frame index. */
function motionExpr(motion, N, I) {
  const t = `on/${N}`;
  const cx = 'iw/2-(iw/zoom/2)'; const cy = 'ih/2-(ih/zoom/2)';
  switch (motion) {
    case 'zoomOut': return { z: `${f3(1 + I)}-${f3(I)}*${t}`, x: cx, y: cy };
    case 'panLeft': return { z: f3(1 + I), x: `(iw-iw/zoom)*(1-${t})`, y: cy };
    case 'panRight': return { z: f3(1 + I), x: `(iw-iw/zoom)*${t}`, y: cy };
    case 'panUp': return { z: f3(1 + I), x: cx, y: `(ih-ih/zoom)*(1-${t})` };
    case 'panDown': return { z: f3(1 + I), x: cx, y: `(ih-ih/zoom)*${t}` };
    case 'drift': return { z: `${f3(1 + I * 0.6)}+${f3(I * 0.4)}*sin(${t}*PI)`, x: `iw/2-(iw/zoom/2)+iw*0.012*sin(${t}*2*PI)`, y: `ih/2-(ih/zoom/2)+ih*0.010*cos(${t}*2*PI)` };
    case 'none': return { z: '1', x: '0', y: '0' };
    default: return { z: `1+${f3(I)}*${t}`, x: cx, y: cy };   // zoomIn
  }
}

/** The crop that moves a window over the particle tile (tile is 1.25 frame-widths wide, 2 frame-heights tall). */
function particleCrop(spec) {
  const p = PARTICLES[spec.particles];
  const sway = p.sway ? `+${f3(spec.W * p.sway)}*sin(t*0.8)` : '';
  const travel = `mod(t*${f3(Math.abs(p.speed) * spec.H)},ih-${spec.H})`;
  const y = p.speed >= 0 ? `(ih-${spec.H})-${travel}` : travel;
  return `crop=${spec.W}:${spec.H}:'(iw-${spec.W})/2${sway}':'${y}'`;
}

function tileSize(spec) { return { w: even(spec.W * 1.25), h: spec.H * 2 }; }

/** Filter graph for a spec. Input 0 = the picture, input 1 (only with particles) = the speckle tile. */
function buildFilter(spec, { assFile = null, fontsDir = null } = {}) {
  const parts = [];
  const m = motionExpr(spec.motion, spec.frames, spec.intensity);
  const W2 = spec.W * 2; const H2 = spec.H * 2;
  let cur = 'v0';
  parts.push(`[0:v]scale=${W2}:${H2}:force_original_aspect_ratio=increase,crop=${W2}:${H2},setsar=1,`
    + `zoompan=z='${m.z}':x='${m.x}':y='${m.y}':d=${spec.frames}:s=${spec.W}x${spec.H}:fps=${spec.fps},format=gbrp[${cur}]`);
  const next = (name) => { const prev = cur; cur = name; return prev; };

  if (spec.bloom > 0) {
    const a = next('v1');
    parts.push(`[${a}]split[ba][bb];[bb]gblur=sigma=${Math.max(8, Math.round(spec.H / 50))},eq=brightness=-0.06[bl];[ba][bl]blend=all_mode=screen:all_opacity=${f3(spec.bloom)}[${cur}]`);
  }
  if (spec.flicker) {
    const a = next('v2');
    parts.push(`[${a}]eq=brightness='0.022*sin(t*11)+0.012*sin(t*23.7)':eval=frame[${cur}]`);
  }
  if (spec.particles !== 'none' && spec.particleOpacity > 0) {
    const p = PARTICLES[spec.particles];
    const a = next('v3');
    parts.push(`[1:v]${particleCrop(spec)},format=gbrp,colorchannelmixer=rr=${p.tint[0]}:gg=${p.tint[1]}:bb=${p.tint[2]}[fx]`);
    parts.push(`[${a}][fx]blend=all_mode=screen:all_opacity=${f3(spec.particleOpacity)}[${cur}]`);
  }
  const tail = [];
  if (spec.vignette > 0) tail.push(`vignette=angle=${f3(Math.PI / (7 - spec.vignette * 3))}:eval=init`);
  if (assFile) tail.push(`ass=${assFile}${fontsDir ? `:fontsdir='${String(fontsDir).replace(/\\/g, '/').replace(/:/g, '\\:')}'` : ''}`);
  if (spec.fade > 0) tail.push(`fade=t=in:st=0:d=${f3(spec.fade)}`, `fade=t=out:st=${f3(Math.max(0, spec.duration - spec.fade))}:d=${f3(spec.fade)}`);
  tail.push('format=yuv420p');
  parts.push(`[${cur}]${tail.join(',')}[v]`);
  return parts.join(';');
}

/** Overlays for the ASS file: labels as given, plus word captions cut from `caption.text` over the whole clip. */
function overlaysOf(spec) {
  const list = spec.labels.map((l) => ({ ...l }));
  if (spec.caption) {
    const timed = [{ line: 0, text: spec.caption.text, start: 0.05, end: Math.max(0.5, spec.duration - 0.1) }];
    const cfg = { textAnimation: { captionLook: spec.caption.look, wordsPerCaption: spec.caption.wordsPerCaption } };
    list.push(...kinetic.planWordCaptions({ timed, cfg }));
  }
  return list;
}

/* ------------------------------------------------------------------ rendering */

const tileCache = new Map();

/** Make (or reuse) the speckle tile for a particle preset and frame size. */
async function ensureTile(spec, run, opts) {
  const p = PARTICLES[spec.particles];
  const { w, h } = tileSize(spec);
  const key = `${spec.particles}-${w}x${h}`;
  const file = path.join(os.tmpdir(), `afs-story-tile-${key}.png`);
  if (tileCache.has(key) && fs.existsSync(file)) return file;
  const seed = crypto.createHash('sha1').update(key).digest().readUInt16BE(0);
  const vf = `format=gray,geq=lum='if(gt(random(${seed}),${p.density}),255,0)',gblur=sigma=${p.sigma}:sigmaV=${p.sigmaV},lut=y='clip(val*${p.gain},0,255)'`;
  const r = await guard.run(bin(opts).ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:r=1`, '-vf', vf, '-frames:v', '1', file],
    { timeoutMs: 120000, signal: run.signal, tag: 'story tile' });
  if (r.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
  if (!r.ok || !fs.existsSync(file)) throw new Error(`could not make the ${spec.particles} particle layer: ${String(r.error || r.stderr || '').trim().split('\n').slice(-2).join(' | ')}`);
  tileCache.set(key, true);
  return file;
}

/**
 * Render one still into a clip.
 * @param {object} opts {image(abs path), out(abs path), duration, motion, intensity, particles, particleOpacity, bloom, flicker, vignette, fade,
 *                       labels:[{text,start,end,x,y,size,style,look,color}], caption:{text,look,wordsPerCaption}|string,
 *                       aspect|width,height,resolution, fps, font, fontsDir, ffmpeg}
 * @param {{signal?:AbortSignal, timeoutMs?:number}} [run]
 * @returns {Promise<{out:string, duration:number, width:number, height:number, fps:number, motion:string, particles:string, warnings:string[]}>}
 */
async function render(opts = {}, run = {}) {
  if (!opts.image) throw new Error('image is required (a png / jpg / webp file)');
  if (!IMAGE_EXT.test(String(opts.image))) throw new Error(`image must be png, jpg, webp or bmp, got "${opts.image}"`);
  if (!fs.existsSync(opts.image)) throw new Error(`image not found: ${opts.image}`);
  if (!opts.out) throw new Error('out (absolute .mp4 path) is required');
  const { spec, warnings } = plan(opts);
  const { ffmpeg } = bin(opts);
  const info = await layer.ffmpegInfo(opts, run.signal);
  for (const f of ['zoompan', 'blend', 'crop']) if (info.filters && !info.filters.has(f)) throw new Error(`this ffmpeg build has no "${f}" filter`);

  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'story-'));
  try {
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', opts.image];
    if (spec.particles !== 'none' && spec.particleOpacity > 0) {
      const tile = await ensureTile(spec, run, opts);
      args.push('-loop', '1', '-framerate', String(spec.fps), '-i', tile);
    }
    let assFile = null; let fontsDir = null;
    const overlays = overlaysOf(spec);
    if (overlays.length) {
      if (!info.filters || info.filters.has('ass')) {
        const pf = await layer.pickFont(overlays, run.signal);
        if (pf.warning) warnings.push(pf.warning);
        const built = kinetic.buildAss(overlays, { width: spec.W, height: spec.H, font: opts.font || pf.font || undefined });
        if (built) { assFile = 'k.ass'; await fsp.writeFile(path.join(work, assFile), built.ass); fontsDir = opts.fontsDir || null; }
      } else warnings.push('this ffmpeg has no libass ("ass" filter): labels and captions were skipped');
    }
    const graph = buildFilter(spec, { assFile, fontsDir });
    await fsp.mkdir(path.dirname(opts.out), { recursive: true });
    args.push('-filter_complex', graph, '-map', '[v]', '-t', f3(spec.duration), '-r', String(spec.fps), '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', opts.out);
    const r = await guard.run(ffmpeg, args, { cwd: work, timeoutMs: run.timeoutMs || 15 * 60 * 1000, signal: run.signal, tag: 'story_render' });
    if (r.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
    if (!r.ok) throw new Error(r.error || `ffmpeg failed: ${String(r.stderr || '').trim().split('\n').filter(Boolean).slice(-4).join(' | ')}`);
    if (!fs.existsSync(opts.out) || fs.statSync(opts.out).size < 1000) throw new Error('ffmpeg produced no video');
    return { out: opts.out, duration: spec.duration, width: spec.W, height: spec.H, fps: spec.fps, motion: spec.motion, particles: spec.particles, warnings };
  } finally {
    fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { MOTIONS, AUTO_MOTIONS, PARTICLES, PARTICLE_NAMES, ASPECTS, LIMITS, frameSize, plan, motionExpr, buildFilter, overlaysOf, render };
