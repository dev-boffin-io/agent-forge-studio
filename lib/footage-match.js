'use strict';

// footage-match — the GLOBAL frame-aware step shared by Auto-Forge, the Editor agent and chat-assembled videos.
//
// Given the script and a pool of downloaded clips it decides, for EVERY spoken sentence:
//   1. when the sentence is spoken (seconds + exact frame numbers at the project fps),
//   2. which clip fits it best — by LOOKING at sampled frames with a vision model when one is
//      available, otherwise by comparing the sentence with the clip's search query / title / tags,
//   3. which part of that clip to use (the in-point of the best-matching frame window),
// and returns frame-snapped cuts that cover the whole narration with no gaps:
//   [{ line, text, file, in, dur, startFrame, endFrame, at, score, reason }]
// "in" is the source in-point (seconds), "at" the position on the timeline. Cuts convert directly into
// render_video `cuts` ({file,start,dur}) or Editor `add_clip` operations (see toEditorOps).
//
// Every helper binary runs through proc-guard (hard timeouts), so a broken clip can never hang a run.

const fs = require('node:fs');
const path = require('node:path');
const log = require('./log');
const guard = require('./proc-guard');
const ws = require('./workspace');
const { toNarration } = require('./narration');
const { splitSentences } = require('./footage');

const DEFAULT_FPS = 30;
const MIN_CUT = 0.8;            // seconds: a cut shorter than this feels like a glitch, merge it
const MAX_LINE_CLIPS = 3;       // a very long sentence may use up to this many clips

const r3 = (n) => Math.round(Number(n) * 1000) / 1000;

/* ------------------------------------------------------------------ script → timed sentences */

/** Narration sentences of a script (markdown / [ON SCREEN] cues removed). */
function scriptLines(script) {
  const narration = toNarration(script) || String(script || '');
  return splitSentences(narration).filter((s) => s.length > 1);
}

/**
 * Put every sentence on the voiceover timeline. Real TTS segment timings are used when the worker
 * reports them ({text,start,end}); otherwise time is shared by character count. Boundaries snap to
 * whole frames at `fps`, the first sentence starts at frame 0 and the last ends exactly at `total`.
 */
function timeLines(lines, totalSeconds, { fps = DEFAULT_FPS, segments } = {}) {
  const list = (Array.isArray(lines) ? lines : []).map((t) => String(t || '').trim()).filter(Boolean);
  const total = Number(totalSeconds) || 0;
  const rate = Math.max(1, Number(fps) || DEFAULT_FPS);
  if (!list.length || total <= 0) return [];
  const totalFrames = Math.max(list.length, Math.round(total * rate));
  let edges = null;                                           // frame boundaries, length = list.length + 1

  const segs = Array.isArray(segments) ? segments.filter((s) => s && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end))) : [];
  if (segs.length === list.length) {
    edges = [0, ...segs.map((s) => Math.round(Number(s.end) * rate))];
  } else {
    const weights = list.map((t) => Math.max(8, t.length));
    const sum = weights.reduce((a, b) => a + b, 0);
    edges = [0];
    let acc = 0;
    for (const w of weights) { acc += w; edges.push(Math.round((acc / sum) * totalFrames)); }
  }
  edges[edges.length - 1] = totalFrames;
  for (let i = 1; i < edges.length; i++) {                    // strictly increasing, at least 1 frame each
    const room = totalFrames - (edges.length - 1 - i);
    edges[i] = Math.min(room, Math.max(edges[i], edges[i - 1] + 1));
  }
  edges[edges.length - 1] = totalFrames;
  return list.map((text, i) => ({
    line: i, text,
    startFrame: edges[i], endFrame: edges[i + 1], frames: edges[i + 1] - edges[i],
    start: r3(edges[i] / rate), end: r3(edges[i + 1] / rate), seconds: r3((edges[i + 1] - edges[i]) / rate),
  }));
}


/** A sentence shorter than MIN_CUT would give a one-second glitch cut: fold it into its neighbour BEFORE matching. */
function mergeShortLines(timed, fps) {
  const minFrames = Math.round(MIN_CUT * fps * 2);        // < 1.6 s of speech is too short for its own shot
  const out = timed.map((t) => ({ ...t }));
  for (let i = 0; i < out.length && out.length > 1;) {
    if (out[i].frames >= minFrames) { i++; continue; }
    const j = i > 0 ? i - 1 : i + 1;
    const a = Math.min(i, j); const b = Math.max(i, j);
    out[a] = {
      ...out[a], text: `${out[a].text} ${out[b].text}`, endFrame: out[b].endFrame, frames: out[b].endFrame - out[a].startFrame,
      end: out[b].end, seconds: r3(out[b].end - out[a].start),
    };
    out.splice(b, 1);
    i = Math.max(0, a);
  }
  return out.map((t, n) => ({ ...t, line: n, origLines: undefined }));
}

/* ------------------------------------------------------------------ frame sampling */

/** Extract `count` evenly spaced JPEG frames from a clip into `outDir`. Returns [{at, file}] (absolute paths). */
async function sampleFrames(file, { count = 4, outDir, duration, width = 384, signal, timeoutMs = 25000 } = {}) {
  const src = path.isAbsolute(file) ? file : ws.safeResolve(file);
  fs.mkdirSync(outDir, { recursive: true });
  let dur = Number(duration) || 0;
  if (!(dur > 0)) {
    const p = await guard.run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', src], { timeoutMs: 15000, signal, tag: 'ffprobe' });
    dur = Number(String(p.stdout).trim()) || 0;
  }
  if (!(dur > 0)) return [];
  const n = Math.max(1, Math.min(8, count));
  const stem = path.basename(src, path.extname(src)).replace(/[^a-z0-9_-]+/gi, '_');
  const frames = [];
  for (let i = 0; i < n; i++) {
    const at = r3(Math.min(dur - 0.05, (dur * (i + 0.5)) / n));
    const out = path.join(outDir, `${stem}-${String(i).padStart(2, '0')}.jpg`);
    if (!fs.existsSync(out)) {
      const r = await guard.run('ffmpeg', ['-y', '-v', 'error', '-ss', String(Math.max(0, at)), '-i', src, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '6', out], { timeoutMs, signal, tag: 'ffmpeg(frame)' });
      if (!r.ok || !fs.existsSync(out)) continue;
    }
    frames.push({ at, file: out });
  }
  return frames;
}

/* ------------------------------------------------------------------ scoring */

const STOP = new Set('a an and are as at be but by for from has have he her his i if in into is it its of on or our she so that the their them they this to was we were what when which who will with you your'.split(' '));

function words(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
}

/** 0..1 — how much of the sentence/query vocabulary shows up in the clip's metadata. No model involved. */
function metadataScore(lineText, lineQuery, clip) {
  const hay = new Set(words([clip.query, clip.title, ...(Array.isArray(clip.tags) ? clip.tags : [])].join(' ')));
  if (!hay.size) return 0;
  const want = new Set([...words(lineQuery), ...words(lineText)]);
  if (!want.size) return 0;
  let hit = 0;
  for (const w of want) if (hay.has(w)) hit++;
  return Math.min(1, hit / Math.min(want.size, 6));
}

/**
 * Ask a vision model which sampled frame shows what the sentence talks about.
 * Returns {best: index|null, score: 0..1, why} or null when no vision model / answer unusable.
 */
async function visionPick({ vision, line, query, frames, signal }) {
  if (!vision || !frames.length) return null;
  try {
    const images = frames.map((f) => fs.readFileSync(f.file).toString('base64'));
    const prompt = [
      'You match stock-video frames to a spoken sentence.',
      `Sentence: "${line}"`,
      query ? `Intended visual: ${query}` : '',
      `You are shown ${frames.length} frames numbered 0..${frames.length - 1}, in order.`,
      'Reply with ONLY JSON: {"best": <frame number or -1 if none fits>, "score": <0..1 how well it illustrates the sentence>, "why": "<8 words>"}',
    ].filter(Boolean).join('\n');
    const res = await vision.sendChat(vision.provider, {
      model: vision.model,
      messages: [{ role: 'user', content: prompt, images }],
      temperature: 0, timeoutMs: vision.timeoutMs || 60000, signal,
    });
    const m = /\{[\s\S]*\}/.exec((res && res.text) || '');
    if (!m) return null;
    const j = JSON.parse(m[0]);
    const best = Number(j.best);
    if (!Number.isInteger(best) || best < 0 || best >= frames.length) return { best: null, score: 0, why: String(j.why || 'no frame fits') };
    return { best, score: Math.max(0, Math.min(1, Number(j.score) || 0.5)), why: String(j.why || '').slice(0, 120) };
  } catch (e) {
    if (signal && signal.aborted) throw e;
    log.debug('footage-match', 'vision pick failed; falling back to metadata', e);
    return null;
  }
}

/* ------------------------------------------------------------------ matching */

/** Per-clip duration, probing only what is missing. */
async function clipInfo(shot, signal) {
  const dur = Number(shot.duration) || Number(shot.clipSeconds) || 0;
  if (dur > 0) return dur;
  if (!shot.file) return 0;
  const abs = path.isAbsolute(shot.file) ? shot.file : ws.safeResolve(shot.file);
  const p = await guard.run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', abs], { timeoutMs: 15000, signal, tag: 'ffprobe' });
  return Number(String(p.stdout).trim()) || 0;
}

/**
 * Frame-aware matching.
 *
 * @param {object} o
 * @param {string[]|string} o.lines        script text or its sentences
 * @param {Array}  o.shots                 [{file, query?, title?, tags?, duration?}]  (workspace-relative files)
 * @param {number} o.total                 voiceover length in seconds
 * @param {number} [o.fps]
 * @param {string[]} [o.queries]           per-line visual intent (same order as lines) — optional
 * @param {Array}  [o.segments]            real TTS timings [{start,end}] — optional
 * @param {string} [o.framesDir]           workspace-relative or absolute folder for sampled frames (temp)
 * @param {object} [o.vision]              {sendChat, provider, model} — optional vision model
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.framesPerClip]
 * @returns {Promise<{cuts:Array, lines:Array, report:object}>}
 */
async function matchFootage({ lines, shots, total, fps = DEFAULT_FPS, queries = [], segments, framesDir, vision, signal, framesPerClip = 4 } = {}) {
  const sentences = Array.isArray(lines) ? lines : scriptLines(lines);
  const timed = mergeShortLines(timeLines(sentences, total, { fps, segments }), fps);
  const pool = (Array.isArray(shots) ? shots : []).filter((s) => s && s.file && !s.stub);
  if (!timed.length) throw new Error('footage-match: no sentences to match (empty script or zero voiceover length)');
  if (!pool.length) throw new Error('footage-match: no usable footage files');

  const durations = [];
  for (const s of pool) durations.push(await clipInfo(s, signal));
  const clips = pool.map((s, i) => ({ ...s, duration: durations[i] })).filter((c) => c.duration > 0.5);
  if (!clips.length) throw new Error('footage-match: none of the clips could be probed');

  const framesAbs = framesDir ? (path.isAbsolute(framesDir) ? framesDir : ws.safeResolve(framesDir)) : null;
  const sampleCache = new Map();
  const frameSet = async (clip) => {
    if (!framesAbs) return [];
    if (!sampleCache.has(clip.file)) sampleCache.set(clip.file, await sampleFrames(clip.file, { count: framesPerClip, outDir: framesAbs, duration: clip.duration, signal }));
    return sampleCache.get(clip.file);
  };

  const usedAt = new Map();                         // file -> next unused in-point (rotate through a clip)
  const lastFile = { v: null };
  const cuts = [];
  const rows = [];
  let visionUsed = 0;

  for (const L of timed) {
    const q = String(queries[L.line] || '');
    // rank candidates by metadata first (free), look at frames only for the strongest few
    const ranked = clips.map((c) => ({ c, meta: metadataScore(L.text, q, c) - (c.file === lastFile.v ? 0.25 : 0) - Math.min(0.3, (usedAt.get(c.file) ? 0.1 : 0)) }))
      .sort((a, b) => b.meta - a.meta);
    const top = ranked.slice(0, vision ? 3 : 1);

    let choice = { clip: top[0].c, score: Math.max(0, top[0].meta), at: null, why: top[0].meta > 0 ? 'matched clip title/tags' : 'no metadata match — rotated through the pool' };
    if (vision) {
      for (const cand of top) {
        const fr = await frameSet(cand.c);
        const pick = await visionPick({ vision, line: L.text, query: q, frames: fr, signal });
        if (!pick) continue;
        visionUsed++;
        if (pick.best !== null && pick.score >= choice.score && pick.score > (choice.visual || 0)) {
          choice = { clip: cand.c, score: pick.score, at: fr[pick.best].at, why: `frame ${pick.best + 1}: ${pick.why}`, visual: pick.score };
        }
        if (choice.visual >= 0.8) break;
      }
    }

    // split the sentence over up to MAX_LINE_CLIPS clips when it is much longer than the clip
    const parts = Math.max(1, Math.min(MAX_LINE_CLIPS, Math.ceil(L.seconds / Math.max(MIN_CUT * 2, Math.min(choice.clip.duration, 10)))));
    const partFrames = Math.floor(L.frames / parts);
    let cursorFrame = L.startFrame;
    for (let p = 0; p < parts; p++) {
      const endFrame = p === parts - 1 ? L.endFrame : cursorFrame + partFrames;
      const frames = endFrame - cursorFrame;
      if (frames <= 0) continue;
      const need = frames / fps;
      let clip = choice.clip;
      if (p > 0) clip = ranked[p % ranked.length].c;      // follow-up pieces use the next best clip
      const maxIn = Math.max(0, clip.duration - need);
      let inPoint;
      if (p === 0 && choice.at != null && clip === choice.clip) inPoint = Math.min(maxIn, Math.max(0, choice.at - need / 2));
      else { const next = usedAt.get(clip.file) || 0; inPoint = next > maxIn ? 0 : next; }
      inPoint = Math.floor(inPoint * fps) / fps;          // snap the source in-point to a whole frame as well
      usedAt.set(clip.file, inPoint + need);
      lastFile.v = clip.file;

      // A clip shorter than its sentence is repeated as consecutive whole-frame cuts, so every cut is a real
      // sub-range of the file and the cuts still add up to exactly the sentence length (no timeline drift).
      const maxFrames = Math.max(1, Math.floor(clip.duration * fps));
      const pieces = Math.max(1, Math.ceil(frames / maxFrames));
      let f0 = cursorFrame;
      for (let k = 0; k < pieces; k++) {
        const f1 = k === pieces - 1 ? endFrame : f0 + Math.floor(frames / pieces);
        const pieceFrames = f1 - f0;
        const src = k === 0 ? inPoint : 0;
        const dur = Math.min(pieceFrames / fps, clip.duration - src);
        cuts.push({
          line: L.line, text: L.text, file: clip.file, in: r3(src), dur: r3(Math.max(dur, 1 / fps)),
          startFrame: f0, endFrame: f1, at: r3(f0 / fps), score: r3(choice.score), reason: choice.why,
          loops: k > 0,
        });
        f0 = f1;
      }
      cursorFrame = endFrame;
    }
    rows.push({ line: L.line, text: L.text, start: L.start, end: L.end, file: choice.clip.file, score: r3(choice.score), reason: choice.why });
  }

  const coverage = cuts.length ? r3(cuts[cuts.length - 1].endFrame / fps) : 0;
  return {
    cuts,
    lines: rows,
    report: {
      sentences: timed.length, clips: clips.length, cuts: cuts.length, fps, coverageSeconds: coverage,
      method: visionUsed ? 'frames+vision' : 'metadata', visionChecks: visionUsed,
      weakMatches: rows.filter((r) => r.score < 0.15).length,
    },
  };
}

/* ------------------------------------------------------------------ outputs */

/** render_video / render_plan style cuts: [{file, start(in), dur}] */
function toRenderCuts(cuts) {
  return (cuts || []).map((c) => ({ file: c.file, start: c.in, dur: c.dur }));
}

/** Editor operations: one video clip per cut on `trackId`, placed on the timeline at the sentence time. */
function toEditorOps(cuts, { trackId = 'video' } = {}) {
  return (cuts || []).map((c) => ({ op: 'add_clip', trackId, file: c.file, start: c.at, in: c.in, out: r3(c.in + c.dur), volume: 0, name: path.basename(String(c.file)) }));
}

module.exports = { scriptLines, timeLines, mergeShortLines, sampleFrames, metadataScore, matchFootage, toRenderCuts, toEditorOps, DEFAULT_FPS };
