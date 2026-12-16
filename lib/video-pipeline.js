'use strict';

// video_pipeline — script -> voice -> 3D shot -> captions -> final mp4 in ONE tool call.
//
// A small model that has to chain five tools by itself loses the thread (wrong durations, forgotten steps,
// endless retries). This orchestrator does the plumbing and keeps the model's job to "write the scenes":
//   per scene   tts_synth  -> voice-NN.mp3 (its real length)
//               blender    -> shot-NN.mp4  rendered for exactly that length
//   then        join the voices, captions (optional, never fatal), render_video -> final mp4.
// Every step is reported. Finished scenes are reused when the same call is repeated after a failure
// (the work folder name is a hash of the request), so a retry never re-renders what already worked.
//
// All side effects are injected (`deps`), so the flow is unit-tested without Blender, TTS or ffmpeg.

const crypto = require('node:crypto');

const MAX_SCENES = 12;
const slug = (t) => String(t || 'video').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'video';
const pad = (n) => String(n).padStart(2, '0');
const posix = (...p) => p.join('/').replace(/\\/g, '/');

/** Worth one more try? A timeout or a worker that is down yes; a rejected scene or a script error no. */
function retryable(e) {
  const code = Number(e && e.statusCode);
  if (code === 502 || code === 503 || code === 504) return true;
  return /ECONNREFUSED|ECONNRESET|fetch failed|timed out|temporarily|queue is full/i.test(String((e && e.message) || ''));
}

async function withRetry(fn, attempts, signal) {
  let last;
  for (let i = 1; i <= attempts; i += 1) {
    if (signal && signal.aborted) throw signal.reason || new Error('aborted');
    try { return { value: await fn(), attempts: i }; } catch (e) {
      last = e;
      if (i >= attempts || !retryable(e)) break;
    }
  }
  throw last;
}

function normalizeScenes(a) {
  let scenes = a.scenes;
  if ((!Array.isArray(scenes) || !scenes.length) && typeof a.narration === 'string' && a.narration.trim()) {
    scenes = [{ narration: a.narration, preset: a.preset, scene: a.scene, text: a.text, shape: a.shape, file: a.file }];
  }
  if (!Array.isArray(scenes) || !scenes.length) throw new Error('video_pipeline needs `scenes`: [{narration, preset | scene, ...}] (one scene per beat of the story, 3-12 s of narration each)');
  if (scenes.length > MAX_SCENES) throw new Error(`too many scenes (${scenes.length}); the limit is ${MAX_SCENES}. Fix: merge beats, or make several videos and join them with render_video.`);
  return scenes.map((s, i) => {
    if (!s || typeof s !== 'object') throw new Error(`scenes[${i}] must be an object like {narration:"...", preset:"orb-reveal"}`);
    const narration = String(s.narration || '').trim();
    if (!narration) throw new Error(`scenes[${i}].narration is empty. Fix: give the words that are spoken in this scene.`);
    if (!s.preset && !s.scene) throw new Error(`scenes[${i}] needs a \`preset\` (orb-reveal, turntable, title-3d, pillars-flythrough, floating-shapes, spotlight-stage) or a full \`scene\`. Call blender_shot with preset "list" to see them.`);
    return { ...s, narration };
  });
}

/**
 * @param {object} a tool arguments
 * @param {object} ctx tool context ({cfg, signal, onProgress})
 * @param {object} deps injected side effects:
 *   exists(rel)->bool, duration(rel)->seconds, tts(args)->{audio,duration}, shot(args)->{out}, concat(relFiles, relOut)->void,
 *   captions({audio,out,lang})->{srt}, render(args)->{video,...}
 */
async function runPipeline(a, ctx, deps) {
  const cfg = (ctx && ctx.cfg) || {};
  const signal = (ctx && ctx.signal) || cfg.signal;
  const scenes = normalizeScenes(a);
  const attempts = Math.max(1, Math.min(3, Number(a.stepRetries != null ? a.stepRetries : cfg.pipelineStepRetries) || 2));
  const fps = Number(a.fps) > 0 ? Number(a.fps) : 24;
  const key = crypto.createHash('sha1').update(JSON.stringify({ scenes, v: a.voice, g: a.gender, ag: a.age, e: a.emotion, l: a.lang, q: a.quality, f: fps, w: a.width, h: a.height, b: a.budgetMinutes })).digest('hex').slice(0, 8);
  const dir = posix('autoforge', `${slug(a.title || a.name)}-${key}`);
  const finalOut = a.out || posix(dir, 'final.mp4');
  const reuse = a.resume !== false;

  if (a.dryRun) {
    return {
      dryRun: true, dir, out: finalOut, scenes: scenes.length,
      plan: scenes.map((s, i) => ({ scene: i + 1, voice: posix(dir, `voice-${pad(i + 1)}.mp3`), shot: posix(dir, `shot-${pad(i + 1)}.mp4`), preset: s.preset || 'custom scene', narration: s.narration.slice(0, 80) })),
      note: 'nothing was rendered; call again without dryRun to run it',
    };
  }

  const steps = [];
  const warnings = [];
  const unitsTotal = scenes.length * 2 + 3;
  let unitsDone = 0;
  const report = (stage, detail) => {
    if (ctx && typeof ctx.onProgress === 'function') {
      try { ctx.onProgress({ status: 'running', progress: Math.min(0.99, unitsDone / unitsTotal), stage, detail }); } catch { /* a bad listener must not break the job */ }
    }
  };
  const record = (step, status, extra = {}) => { steps.push({ step, status, ...extra }); unitsDone += 1; };
  const fail = (step, e) => {
    steps.push({ step, status: 'failed', error: String(e && e.message || e).slice(0, 1200) });
    const done = steps.filter((s) => s.status !== 'failed').map((s) => `${s.step}: ${s.status}`).join('; ') || 'nothing finished';
    const err = new Error(`video_pipeline stopped at "${step}": ${String(e && e.message || e).slice(0, 1500)}\nFinished before that: ${done}.\n`
      + 'Finished scenes are kept: fix the cause above (a simpler scene, another preset, a lower quality) and call video_pipeline again with the SAME scenes; they are reused, only the rest is redone.');
    err.steps = steps;
    err.statusCode = e && e.statusCode;
    return err;
  };

  const clips = [];
  for (let i = 0; i < scenes.length; i += 1) {
    const s = scenes[i];
    const n = pad(i + 1);
    const voiceRel = posix(dir, `voice-${n}.mp3`);
    const shotRel = posix(dir, `shot-${n}.mp4`);

    let seconds = 0;
    const tName = `scene ${i + 1} voice`;
    try {
      if (reuse && deps.exists(voiceRel) && (seconds = await deps.duration(voiceRel)) > 0) {
        record(tName, 'reused', { file: voiceRel, seconds: round(seconds) });
      } else {
        report(tName, `voicing scene ${i + 1}/${scenes.length}`);
        const t0 = Date.now();
        const { value } = await withRetry(() => deps.tts({
          text: s.narration, out: voiceRel, voice: s.voice || a.voice, lang: s.lang || a.lang, gender: s.gender || a.gender, age: s.age || a.age,
          emotion: s.emotion || a.emotion, expressive: a.expressive, allowRomanized: a.allowRomanized,
        }), attempts, signal);
        seconds = Number(value && value.duration) || (await deps.duration(voiceRel));
        if (!(seconds > 0)) throw new Error('the voice file has no length');
        record(tName, 'ok', { file: voiceRel, seconds: round(seconds), took: round((Date.now() - t0) / 1000) });
      }
    } catch (e) { throw fail(tName, e); }

    const sName = `scene ${i + 1} shot`;
    try {
      if (reuse && deps.exists(shotRel)) {
        record(sName, 'reused', { file: shotRel });
      } else {
        report(sName, `rendering scene ${i + 1}/${scenes.length} (${round(seconds)} s)`);
        const t0 = Date.now();
        const { value } = await withRetry(() => deps.shot({
          preset: s.preset, scene: s.scene, text: s.text, color: s.color || a.color, accent: s.accent || a.accent, background: s.background || a.background,
          shape: s.shape, file: s.file, font: s.font || a.font, duration: round(seconds), fps, out: shotRel, name: `${slug(a.title || a.name)}-${n}`,
          quality: a.quality, budgetMinutes: a.budgetMinutes, width: a.width, height: a.height, preview: a.preview, wait: true,
        }), attempts, signal);
        const rendered = Number(value && value.duration);
        const extra = { file: shotRel, took: round((Date.now() - t0) / 1000) };
        if (rendered && rendered + 0.25 < seconds) {
          extra.note = `rendered ${round(rendered)} s for a ${round(seconds)} s voice: the clip is looped to fill the scene`;
          warnings.push(`scene ${i + 1}: ${extra.note}`);
        }
        if (value && Array.isArray(value.warnings) && value.warnings.length) extra.warnings = value.warnings.slice(0, 4);
        record(sName, 'ok', extra);
      }
    } catch (e) { throw fail(sName, e); }
    clips.push({ voice: voiceRel, shot: shotRel, seconds });
  }

  // voices -> one track
  let audio = clips[0].voice;
  try {
    if (clips.length > 1) {
      audio = posix(dir, 'voice.mp3');
      if (reuse && deps.exists(audio)) record('join voices', 'reused', { file: audio });
      else {
        report('join voices', 'joining the scene voices');
        await deps.concat(clips.map((c) => c.voice), audio);
        record('join voices', 'ok', { file: audio });
      }
    } else record('join voices', 'skipped', { note: 'one scene' });
  } catch (e) { throw fail('join voices', e); }

  // captions never stop the video
  let srt;
  if (a.captions !== false) {
    try {
      report('captions', 'writing captions');
      const body = await deps.captions({ audio, out: posix(dir, 'captions'), lang: a.lang });
      srt = body && body.srt;
      record('captions', srt ? 'ok' : 'skipped', srt ? { file: srt } : { note: 'the captions worker returned no .srt' });
      if (!srt) warnings.push('captions: none were produced');
    } catch (e) {
      record('captions', 'skipped', { note: String(e && e.message || e).slice(0, 300) });
      warnings.push('captions skipped: ' + String(e && e.message || e).split('\n')[0].slice(0, 200));
    }
  } else record('captions', 'skipped', { note: 'captions:false' });

  let video;
  try {
    report('render video', 'putting voice, shots and captions together');
    const { value } = await withRetry(() => deps.render({
      shots: clips.map((c) => ({ file: c.shot, start: 0, end: round(c.seconds) })),
      audio, captions: srt, out: finalOut, aspect: a.aspect, resolution: a.resolution,
      music: a.music, noMusic: a.noMusic, text: a.onScreenText === true ? scenes.map((s) => s.narration).join('\n') : undefined,
      autoText: a.onScreenText === true ? undefined : false,
    }), attempts, signal);
    video = value;
    record('render video', 'ok', { file: value && value.video });
  } catch (e) { throw fail('render video', e); }

  return {
    ok: true,
    video: video && video.video,
    seconds: round(clips.reduce((t, c) => t + c.seconds, 0)),
    scenes: scenes.length,
    captions: srt || null,
    dir,
    steps,
    warnings: [...warnings, ...(video && Array.isArray(video.warnings) ? video.warnings : [])],
  };
}

const round = (x) => Math.round(Number(x) * 100) / 100;

module.exports = { runPipeline, normalizeScenes, retryable, MAX_SCENES };
