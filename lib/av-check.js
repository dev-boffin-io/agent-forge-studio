'use strict';

// Audio/video sanity check with ffprobe (+ one ffmpeg silencedetect pass). Used by the studio flow before
// and after composing: a render that "succeeded" but has no sound, a stretched frame or a 3-second tail of
// black is reported instead of being shipped.

const fs = require('node:fs');
const { execFile } = require('node:child_process');

function run(cmd, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** ffprobe a file → {duration, video:{width,height,fps,codec,duration}|null, audio:{codec,channels,duration}|null, size} */
async function probe(file, { ffprobe = 'ffprobe' } = {}) {
  if (!file || !fs.existsSync(file)) throw new Error(`file not found: ${file}`);
  const r = await run(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], 30000);
  if (!r.ok) throw new Error(`ffprobe failed (${r.code === 'ENOENT' ? 'ffprobe is not installed' : r.stderr.trim().slice(0, 200) || 'unreadable file'})`);
  let j; try { j = JSON.parse(r.stdout); } catch { throw new Error('ffprobe returned no JSON'); }
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = streams.find((s) => s.codec_type === 'audio');
  const fr = v && /^(\d+)\/(\d+)$/.exec(String(v.avg_frame_rate || v.r_frame_rate || ''));
  const num = (x) => (x == null || x === 'N/A' ? 0 : Number(x) || 0);
  const fmtDur = num(j.format && j.format.duration);
  return {
    file, size: num(j.format && j.format.size), duration: fmtDur,
    video: v ? { codec: v.codec_name, width: num(v.width), height: num(v.height), fps: fr && Number(fr[2]) ? Math.round((Number(fr[1]) / Number(fr[2])) * 100) / 100 : 0, duration: num(v.duration) || fmtDur } : null,
    audio: a ? { codec: a.codec_name, channels: num(a.channels), duration: num(a.duration) || fmtDur } : null,
  };
}

/** Fraction (0..1) of the audio that is silent (below `noiseDb`). null when it could not be measured. */
async function silenceRatio(file, { ffmpeg = 'ffmpeg', noiseDb = -50, minSilence = 0.4 } = {}) {
  const r = await run(ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilence}`, '-f', 'null', '-'], 120000);
  if (!r.ok && !/silence_/.test(r.stderr)) return null;
  const dur = /Duration:\s*(\d+):(\d+):(\d+\.?\d*)/.exec(r.stderr);
  const total = dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0;
  if (!total) return null;
  let silent = 0; let openAt = null;
  for (const m of r.stderr.matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
    if (m[1] === 'start') openAt = Number(m[2]); else if (openAt != null) { silent += Math.max(0, Number(m[2]) - openAt); openAt = null; }
  }
  if (openAt != null) silent += Math.max(0, total - openAt);
  return Math.min(1, silent / total);
}

const ASPECTS = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:5': 4 / 5 };

/**
 * Check one finished video.
 * @param {string} file
 * @param {{expectDuration?:number, tolerance?:number, aspect?:string, requireAudio?:boolean, checkSilence?:boolean, probeFn?:Function}} o
 * @returns {{ok:boolean, issues:{level:'error'|'warn', code:string, message:string}[], info:object|null}}
 */
async function check(file, o = {}) {
  const { expectDuration, tolerance = 1.0, aspect, requireAudio = true, checkSilence = true } = o;
  const issues = []; const add = (level, code, message) => issues.push({ level, code, message });
  let info;
  try { info = await (o.probeFn || probe)(file); } catch (e) { add('error', 'unreadable', e.message); return { ok: false, issues, info: null }; }
  if (!info.size) add('error', 'empty', 'the file is empty');
  if (!info.video) add('error', 'no-video', 'no video stream');
  if (!info.audio) { if (requireAudio) add('error', 'no-audio', 'no audio stream'); }
  if (info.video && info.audio) {
    const d = Math.abs(info.video.duration - info.audio.duration);
    if (d > 0.5) add('warn', 'av-drift', `audio (${info.audio.duration.toFixed(1)}s) and video (${info.video.duration.toFixed(1)}s) differ by ${d.toFixed(1)}s`);
  }
  if (expectDuration && info.duration && Math.abs(info.duration - expectDuration) > Math.max(tolerance, expectDuration * 0.05)) {
    add('warn', 'duration', `video is ${info.duration.toFixed(1)}s, the plan expected ${Number(expectDuration).toFixed(1)}s`);
  }
  if (aspect && info.video && info.video.height) {
    const want = ASPECTS[aspect]; const got = info.video.width / info.video.height;
    if (want && Math.abs(got - want) / want > 0.03) add('error', 'aspect', `frame is ${info.video.width}x${info.video.height}, expected ${aspect}`);
  }
  if (info.video && info.video.fps && info.video.fps < 10) add('warn', 'low-fps', `only ${info.video.fps} fps`);
  if (info.audio && checkSilence && o.silenceFn !== false) {
    const ratio = await (o.silenceFn || silenceRatio)(file);
    if (ratio != null) {
      info.silenceRatio = Math.round(ratio * 100) / 100;
      if (ratio > 0.97) add('error', 'silent', 'the audio track is silent');
      else if (ratio > 0.6) add('warn', 'mostly-silent', `${Math.round(ratio * 100)}% of the audio is silence`);
    }
  }
  return { ok: !issues.some((i) => i.level === 'error'), issues, info };
}

function summarize(res) {
  if (!res || !res.info) return (res && res.issues && res.issues[0] && res.issues[0].message) || 'not checked';
  const i = res.info;
  const head = `${i.video ? `${i.video.width}x${i.video.height}@${i.video.fps}` : 'no video'}, ${i.audio ? `${i.audio.codec} audio` : 'no audio'}, ${i.duration.toFixed(1)}s`;
  return res.issues.length ? `${head} — ${res.issues.map((x) => x.message).join('; ')}` : `${head} — OK`;
}

module.exports = { probe, silenceRatio, check, summarize };
