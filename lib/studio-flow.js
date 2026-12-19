'use strict';

// Studio flow — research → proposal → script → scene_plan → assets → edit → compose.
// Same event contract as lib/autoforge.js (`autoforge` events {step,total,id,label,status,detail}) plus
// `storyboard` events for the live board. Everything heavy is injectable (deps) so the state machine is testable.
// Upload is intentionally NOT part of this flow: run the classic gate / yt_upload tool on the finished file.

const fs = require('node:fs');
const path = require('node:path');
const log = require('./log');
const llm = require('./llm');
const skills = require('./skills');
const tools = require('./tools');
const ws = require('./workspace');
const stubs = require('./autoforge-stubs');
const { getWorkDir } = require('./config');
const { toNarration } = require('./narration');
const defs = require('./pipeline-defs');
const scenePlan = require('./scene-plan');
const board = require('./storyboard');
const avCheck = require('./av-check');
const composeLib = require('./compose');
const cleanupLib = require('./cleanup');

const STEPS = defs.STUDIO_STEPS;
const TOTAL = STEPS.length;
const PAD = 0.25; // seconds of air after each spoken scene

function normalizeCleanupMode(m) { return cleanupLib.normalizeMode(m); }

function slugify(t) { return String(t || 'video').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'video'; }

async function toolJson(executeTool, name, args, ctx) {
  const res = await executeTool(name, JSON.stringify(args), ctx);
  let body = res && res.content;
  try { body = typeof body === 'string' ? JSON.parse(body) : body; } catch { /* plain text */ }
  if (res && res.error) throw new Error(String(typeof body === 'string' ? body : JSON.stringify(body)).replace(/^error:\s*/i, '').slice(0, 300));
  return body;
}

/** concat mp3/wav parts into one mp3 with ffmpeg (re-encoded, so mixed sources are safe). */
async function concatAudio(parts, outAbs, { run = composeLib.runProcess, padSeconds = 0 } = {}) {
  const list = `${outAbs}.txt`;
  const silence = padSeconds > 0 ? `${outAbs}.silence.mp3` : null;
  const line = (p) => `file '${String(p).replace(/'/g, "'\\''")}'`;
  try {
    const entries = [];
    if (silence) {
      const s = await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(padSeconds), '-c:a', 'libmp3lame', '-q:a', '3', silence], { timeoutMs: 30000 });
      if (s.code !== 0) throw new Error(`ffmpeg silence failed: ${s.stderr.trim().slice(-200)}`);
    }
    for (const p of parts) { entries.push(p); if (silence) entries.push(silence); }
    fs.writeFileSync(list, entries.map(line).join('\n'));
    const r = await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c:a', 'libmp3lame', '-q:a', '3', outAbs], { timeoutMs: 300000 });
    if (r.code !== 0) throw new Error(`ffmpeg concat failed: ${r.stderr.trim().slice(-200)}`);
  } finally {
    try { fs.unlinkSync(list); } catch { /* ok */ }
    if (silence) { try { fs.unlinkSync(silence); } catch { /* ok */ } }
  }
}

/** which tool call renders the picture of a non-footage scene, with the exact duration. */
function visualCall(scene, plan, duration, outRel) {
  const v = scene.visual || {};
  if (scene.kind === 'cartoon') {
    const characters = Array.isArray(v.characters) && v.characters.length ? v.characters : Object.keys(plan.cast || {}).slice(0, 3).map((id, i, a) => ({ id, x: plan.aspect === '16:9' || !plan.aspect ? Math.round(((i + 1) / (a.length + 1)) * 1920) : Math.round(960 + (i - (a.length - 1) / 2) * 340), pose: 'idle', expr: 'talk', ...(plan.cast[id] || {}) }));
    return { tool: 'scene_render', args: { scene: { background: { preset: v.preset || 'room', time: v.time || 'day' }, characters, camera: { from: { zoom: 1 }, to: { zoom: 1.06 } }, effects: v.effects || ['vignette'] }, duration, format: 'mp4', aspect: plan.aspect || '16:9', width: plan.aspect === '16:9' || !plan.aspect ? 1280 : 720, out: outRel } };
  }
  if (scene.kind === 'illustrated' && v.image) {
    const labels = (v.labels || []).map((l, i, a) => ({ ...l, start: l.start != null ? l.start : 0.4 + ((duration * 0.5) / Math.max(1, a.length)) * i, end: l.end != null ? l.end : Math.max(0.8, duration - 0.15), y: l.y != null ? l.y : 0.1 + 0.07 * i }));
    return { tool: 'story_render', args: { image: v.image, duration, motion: v.motion, particles: v.particles, bloom: v.bloom || undefined, flicker: v.flicker || undefined, labels: labels.length ? labels : undefined, aspect: plan.aspect, out: outRel } };
  }
  const bg = '#0b1020';
  const texts = [];
  const n = (v.steps || []).length;
  if (scene.kind === 'explainer') {
    if (v.title) texts.push({ text: v.title, start: 0.1, end: duration, style: 'slideUp', look: 'gold', y: 0.12, size: 1.1 });
    (v.steps || []).forEach((t, i) => { const start = 0.4 + ((duration * 0.7) / Math.max(1, n)) * i; texts.push({ text: `${i + 1}  ${t}`, start, end: duration, style: 'wordPop', look: 'clean', y: 0.25 + (0.6 / Math.max(1, n)) * i, size: 0.9 }); });
  } else if (scene.kind === 'code') {
    if (v.title || v.file) texts.push({ text: v.title || v.file, start: 0.1, end: duration, style: 'slideUp', look: 'neon', y: 0.1, size: 0.8 });
    String(v.code || '').split('\n').filter((l) => l.trim()).forEach((l, i, a) => { const start = 0.4 + ((duration * 0.7) / Math.max(1, a.length)) * i; texts.push({ text: l.slice(0, 70), start, end: duration, style: 'typewriter', look: 'clean', y: 0.22 + (0.6 / Math.max(1, a.length)) * i, size: 0.7 }); });
  } else {
    texts.push({ text: String(v.text || scene.narration).slice(0, 200), start: 0.1, end: duration, style: 'pop', look: 'comic', size: 1.2 });
  }
  return { tool: 'layer_render', args: { texts, background: bg, format: 'mp4', aspect: plan.aspect, duration, out: outRel } };
}

/** The image prompt of an illustrated scene: the plan's one style line + the fixed look of every character in it + the scene itself. */
function picturePrompt(scene, plan) {
  const v = scene.visual || {};
  const chars = plan.characters || {};
  const ids = (v.characters && v.characters.length ? v.characters : Object.keys(chars).filter((id) => new RegExp(`\\b${id.replace(/[^\w]/g, '')}\\b`, 'i').test(v.prompt || ''))).slice(0, 4);
  const looks = ids.filter((id) => chars[id]).map((id) => `${id}: ${chars[id]}`);
  const shape = plan.aspect === '16:9' ? 'wide 16:9 composition' : plan.aspect === '1:1' ? 'square composition' : 'vertical 9:16 composition, subject centred with space at the top for a label';
  return [plan.style, looks.length ? `Characters (keep exactly this look): ${looks.join('; ')}` : '', v.prompt, `${shape}, no text, no letters, no captions, no watermark`].filter(Boolean).join('. ');
}

async function runStudioFlow(opts) {
  const { idea, cfg, emit, signal, onQuestion, deps = {} } = opts;
  const sendChat = deps.sendChat || llm.sendChat;
  const resolve = deps.resolve || llm.resolve;
  const loadSkill = deps.loadSkill || skills.loadSkill;
  const executeTool = deps.executeTool || tools.executeTool;
  const findStockFootage = deps.findStockFootage || stubs.findStockFootage;
  const generateThumbnail = deps.generateThumbnail || stubs.generateThumbnail;
  const writeFile = deps.writeFile || ((p, c) => ws.writeFile(p, c));
  const probeFn = deps.probe || avCheck.probe;
  const checkFn = deps.check || avCheck.check;
  const composeFn = deps.compose || composeLib.compose;
  const concat = deps.concatAudio || concatAudio;
  const tidy = deps.tidy || cleanupLib.tidyProject;
  const sweepTmp = deps.sweepTmp || cleanupLib.sweepTmp;
  const workDir = deps.workDir || getWorkDir();
  const absOf = deps.absOf || ((rel) => (path.isAbsolute(rel) ? rel : path.join(workDir, rel)));
  const studioCfg = (cfg && cfg.studio) || {};

  if (!idea || !String(idea).trim()) throw new Error('studio flow: an idea is required');
  const modelRef = cfg && cfg.model;
  if (!modelRef) throw new Error('no model selected — open Providers and pick one');
  const resolved = resolve(cfg, modelRef);
  const provider = resolved && resolved.provider; const model = resolved && resolved.model;
  if (!provider || !model) throw new Error('no model selected — open Providers and pick one');

  const slug = slugify(idea);
  const dir = path.join('autoforge', slug);
  const out = (n) => path.join(dir, n);
  const artifacts = {};
  const say = (index, status, extra = {}) => emit('autoforge', { step: index + 1, total: TOTAL, id: STEPS[index].id, label: STEPS[index].label, status, ...extra });
  const snap = () => emit('storyboard', { slug, board: board.view(slug) });

  board.create(slug, { idea: String(idea).trim(), persistDir: absOf(dir) });
  emit('autoforge', { step: 0, total: TOTAL, id: 'start', label: 'Studio flow started', status: 'start', idea: String(idea).trim(), slug, pipeline: 'studio', steps: STEPS.map((s) => ({ id: s.id, label: s.label })), storyboard: `/storyboard.html?slug=${encodeURIComponent(slug)}` });

  const step = (index, fn) => async () => {
    say(index, 'start'); board.setStep(slug, STEPS[index].id, 'running'); snap();
    try { return { ok: true, value: await fn() }; } catch (e) {
      log.error('studio', `step "${STEPS[index].id}" failed`, e);
      say(index, 'error', { error: e.message || String(e) }); board.finish(slug, 'error'); board.note(slug, `${STEPS[index].id}: ${e.message}`); snap();
      return { ok: false, error: e };
    }
  };
  const fail = (id) => ({ ok: false, failedStep: id, artifacts });
  const skillBody = (id) => { try { const s = loadSkill(id); return (s && s.body) || ''; } catch { return ''; } };
  const ask = async (messages, temperature = 0.5) => {
    const res = await sendChat(provider, { model, messages, temperature, numCtx: Number(cfg.numCtx) || 0, timeoutMs: Number(cfg.requestTimeoutMs) || undefined, signal });
    return (res && res.text) || '';
  };

  // 1 ── research ────────────────────────────────────────────────────────────────
  let research = '';
  {
    const r = await step(0, async () => {
      let raw = '';
      try { const res = await executeTool('topic_discover', JSON.stringify({ query: String(idea), count: 6 }), { cfg }); raw = (res && res.content) || ''; } catch (e) { log.warn('studio', 'research unavailable', e); }
      const guide = skillBody('vid-research');
      const source = String(raw || '').slice(0, 6000);
      try {
        const text = await ask([
          { role: 'system', content: `You are the research step of a video studio. Collect the brief below; do not write the script yet.\n${guide || 'State the promise, 5-8 sourced facts, existing videos and the gap, and two misconceptions.'}` },
          { role: 'user', content: `Idea: ${String(idea).trim()}\n\nRaw research (may be empty):\n${source || '(none)'}` },
        ], 0.3);
        research = (text || '').trim() || source;
      } catch (e) {
        log.warn('studio', 'research synthesis unavailable', e);
        research = source;
      }
      await writeFile(out('research.md'), `# Research\n\n**Idea:** ${String(idea).trim()}\n\n${research || '(no research provider configured — continuing with the idea as given)'}\n`);
      artifacts.research = out('research.md');
      return artifacts.research;
    })();
    if (!r.ok) return fail('research');
    say(0, 'done', { detail: r.value });
  }

  // 2 ── proposal ────────────────────────────────────────────────────────────────
  let proposal = null; let videoType = null; let aspect = cfg.videoAspect || null;
  {
    const r = await step(1, async () => {
      const typeList = defs.listVideoTypes().map((t) => `- ${t.id}: ${t.hint}`).join('\n');
      const text = await ask([
        { role: 'system', content: `You write a short video proposal. Reply with ONLY one JSON object: {"title":str,"videoType":one of the ids below,"aspect":"16:9|9:16|1:1|4:5","language":str,"audience":str,"hook":str,"tone":str,"outline":[3-8 short beats],"seconds":target total length}.\nVideo types:\n${typeList}\n${skillBody('vid-proposal')}` },
        { role: 'user', content: `Idea: ${String(idea).trim()}\n\nResearch:\n${String(research).slice(0, 3000)}` },
      ], 0.5);
      let p = scenePlan.extractJson(text) || {};
      const chosen = defs.resolveVideoType(opts.videoType || p.videoType) || defs.resolveVideoType(defs.guessVideoType(idea));
      videoType = chosen.id;
      aspect = aspect || (['16:9', '9:16', '1:1', '4:5'].includes(p.aspect) ? p.aspect : chosen.aspect);
      p = { title: String(p.title || idea).trim(), ...p, videoType, aspect };
      proposal = p;
      await writeFile(out('proposal.json'), JSON.stringify(p, null, 2) + '\n');
      artifacts.proposal = out('proposal.json');
      if (studioCfg.approveProposal && onQuestion) {
        const ans = await onQuestion(`Proposal: "${p.title}" as ${videoType}, ${aspect}. Continue?`, ['Yes, continue', 'No, stop']);
        if (!/^yes/i.test(String(ans || ''))) throw new Error('the proposal was not approved');
      }
      return `${videoType} · ${aspect}`;
    })();
    if (!r.ok) return fail('proposal');
    say(1, 'done', { detail: r.value });
  }

  // 3 ── script ──────────────────────────────────────────────────────────────────
  let script = '';
  {
    const r = await step(2, async () => {
      const vt = defs.resolveVideoType(videoType);
      const system = ['You are the script writer of a video studio.', skillBody('yt-script'), vt ? skillBody(vt.skill) : ''].filter(Boolean).join('\n\n');
      const user = vt && vt.voice === 'dialogue'
        ? `Write a funny dialogue script between 2-3 named characters for:\n${proposal.title}\nOutline: ${JSON.stringify(proposal.outline || [])}\nFormat every line as "NAME: words". Keep the language of the idea. No narration lines.`
        : `Write the complete spoken script for:\n${proposal.title}\nHook: ${proposal.hook || ''}\nOutline: ${JSON.stringify(proposal.outline || [])}\nTarget length: ${Number(proposal.seconds) || 45}s. Beat by beat, language of the idea.`;
      script = (await ask([{ role: 'system', content: system }, { role: 'user', content: user }], Number(cfg.temperature) || 0.6)).trim();
      if (!script) throw new Error('the model returned an empty script');
      await writeFile(out('script.md'), script + '\n'); artifacts.script = out('script.md');
      return artifacts.script;
    })();
    if (!r.ok) return fail('script');
    say(2, 'done', { detail: r.value });
  }

  // 4 ── scene_plan ──────────────────────────────────────────────────────────────
  let plan = null;
  {
    const r = await step(3, async () => {
      const vt = defs.resolveVideoType(videoType);
      plan = deps.scenePlan
        ? await deps.scenePlan({ idea, proposal, script, videoType, aspect })
        : await scenePlan.generateScenePlan({ idea: String(idea).trim(), proposal, script, videoType, aspect, skillBody: [skillBody('vid-scene-plan'), vt ? skillBody(vt.skill) : ''].filter(Boolean).join('\n\n'), sendChat, provider, model, cfg, signal });
      const bad = scenePlan.validatePlan(plan);
      if (bad.length && !plan.scenes.length) throw new Error(`scene plan is empty: ${bad.join('; ')}`);
      await writeFile(out('scene_plan.json'), JSON.stringify(plan, null, 2) + '\n'); artifacts.scene_plan = out('scene_plan.json');
      board.setPlan(slug, plan); board.note(slug, `${plan.scenes.length} scenes, about ${scenePlan.totalDuration(plan)}s${plan.issues.length ? ` — ${plan.issues.length} repaired` : ''}`); snap();
      return `${plan.scenes.length} scenes, ~${scenePlan.totalDuration(plan)}s${plan.issues.length ? ` (${plan.issues.length} repaired)` : ''}`;
    })();
    if (!r.ok) return fail('scene_plan');
    say(3, 'done', { detail: r.value });
  }

  // 5 ── assets: voice per scene → exact duration → picture per scene ────────────
  const assets = { voice: null, voiceDuration: 0, scenes: {} };
  {
    const r = await step(4, async () => {
      const parts = []; let ok = 0; const sceneCount = plan.scenes.length;
      const vt = defs.resolveVideoType(videoType);
      const footageScenes = plan.scenes.filter((s) => s.kind === 'footage');
      let stock = [];
      if (footageScenes.length) {
        try {
          const queries = footageScenes.map((s) => String((s.visual && s.visual.query) || '').trim()).filter(Boolean);
          const found = await findStockFootage({ topic: String(idea).trim(), queries: queries.length ? queries : [String(proposal.title)], workDir, cfg, count: Math.min(Math.max(footageScenes.length, 1), 12) });
          stock = ((found && found.shots) || []).filter((x) => x && x.file && !found.stub);
          if (!stock.length) board.note(slug, `no stock footage (${(found && found.reason) || 'provider offline'}) — footage scenes become text cards`);
        } catch (e) { log.warn('studio', 'footage search failed', e); board.note(slug, `footage search failed: ${e.message}`); }
      }
      let fi = 0;
      // illustrated scenes: one generated picture each (a provider image model or Wan2GP, no GPU needed here)
      let firstPicture = null; let pictureFailures = 0; let pictureDead = false;
      const makePicture = async (sc) => {
        if (pictureDead) return null;
        const tries = 1 + (studioCfg.imageRetries != null ? Math.max(0, Number(studioCfg.imageRetries) || 0) : 1);   // one retry unless the settings say otherwise
        let lastErr = null;
        for (let k = 0; k < tries; k++) {
          if (signal && signal.aborted) throw new Error('cancelled');
          try {
            const args = { prompt: picturePrompt(sc, plan), out: out(`${sc.id}-picture`) };
            if (studioCfg.imageResolution) args.resolution = String(studioCfg.imageResolution);
            if (studioCfg.consistency === 'reference' && firstPicture) args.reference_images = [firstPicture];
            const body = await toolJson(executeTool, 'image_generate', args, { cfg, signal });
            const pic = body && (body.image || (Array.isArray(body.files) && body.files[0]) || body.file || body.path);
            if (!pic) throw new Error('image_generate returned no picture');
            if (!firstPicture) firstPicture = pic;
            pictureFailures = 0;
            return pic;
          } catch (e) { lastErr = e; }
        }
        pictureFailures++;
        board.note(slug, `${sc.id}: no picture (${lastErr && lastErr.message}) — the scene became a text card`);
        if (pictureFailures >= 2) { pictureDead = true; board.note(slug, 'image generation keeps failing — the remaining illustrated scenes become text cards. Set an image model in Settings (provider) or start Wan2GP, then run again.'); }
        return null;
      };
      for (let i = 0; i < plan.scenes.length; i++) {
        if (signal && signal.aborted) throw new Error('cancelled');
        const sc = plan.scenes[i]; const rec = {};
        emit('autoforge', { step: 5, total: TOTAL, id: 'assets', label: STEPS[4].label, status: 'progress', progress: i / plan.scenes.length, stage: `scene ${i + 1}/${plan.scenes.length}`, detail: sc.kind });
        try {
          // voice
          board.setScene(slug, sc.id, { state: 'voice' }); snap();
          const audioRel = out(`${sc.id}.mp3`);
          if (sc.lines.length && vt && vt.voice === 'dialogue') {
            await toolJson(executeTool, 'tts_dialogue', { lines: sc.lines.map((l) => ({ speaker: l.speaker, text: l.text })), cast: plan.cast, gap: 0.2, out: absOf(audioRel) }, { cfg, signal });
          } else {
            await toolJson(executeTool, 'tts_synth', { text: toNarration(sc.narration) || sc.narration, lang: cfg.voiceLang || undefined, voice: cfg.ttsVoice || undefined, out: absOf(audioRel), rate: cfg.voiceRate || undefined, gender: cfg.voiceGender || undefined, emotion: cfg.voiceEmotion || undefined }, { cfg, signal });
          }
          const pr = await probeFn(absOf(audioRel));
          if (!pr.audio && !pr.duration) throw new Error('voice file has no audio');
          rec.audio = audioRel; rec.duration = Math.round((pr.duration + PAD) * 100) / 100;
          parts.push(absOf(audioRel));
          // picture
          board.setScene(slug, sc.id, { state: 'visual', audio: audioRel, duration: rec.duration }); snap();
          if (sc.kind === 'footage' && stock.length) {
            rec.clip = stock[fi % stock.length].file; fi++;
            rec.source = 'stock';
          } else {
            let kindScene = sc.kind === 'footage' ? { ...sc, kind: 'text', visual: { text: sc.narration } } : sc;
            if (sc.kind === 'illustrated') {
              const pic = await makePicture(sc);
              if (pic) { kindScene = { ...sc, visual: { ...sc.visual, image: pic } }; rec.picture = pic; }
              else kindScene = { ...sc, kind: 'text', visual: { text: sc.visual.labels && sc.visual.labels[0] ? sc.visual.labels[0].text : sc.narration } };
            }
            const clipRel = out(`${sc.id}.mp4`);
            const call = visualCall(kindScene, plan, rec.duration, clipRel);
            const body = await toolJson(executeTool, call.tool, call.args, { cfg, signal });
            rec.clip = (body && (body.out || body.file || body.path || body.video)) || clipRel;
            rec.source = call.tool;
          }
          assets.scenes[sc.id] = rec; ok++;
          board.setScene(slug, sc.id, { state: 'ready', clip: rec.clip, audio: rec.audio, duration: rec.duration }); snap();
        } catch (e) {
          if (signal && signal.aborted) throw e;
          log.warn('studio', `scene ${sc.id} failed`, e);
          board.setScene(slug, sc.id, { state: 'error', error: e.message }); board.note(slug, `${sc.id}: ${e.message}`); snap();
        }
      }
      if (!ok) throw new Error('no scene could be produced — check the TTS and graphics/render workers');
      // the final voice track = the scene voices back to back (same order as the scene clips)
      const okScenes = plan.scenes.filter((s) => assets.scenes[s.id]);
      if (okScenes.length) {
        const voiceRel = out('voice.mp3');
        await concat(okScenes.map((s) => absOf(assets.scenes[s.id].audio)), absOf(voiceRel), { padSeconds: PAD });
        assets.voice = voiceRel; assets.voiceDuration = okScenes.reduce((a, s) => a + assets.scenes[s.id].duration, 0);
        artifacts.voice = voiceRel;
      }
      plan = { ...plan, scenes: plan.scenes.filter((s) => assets.scenes[s.id]).map((s) => ({ ...s, duration: assets.scenes[s.id].duration })) };   // new object: the board keeps the full original list (failed scenes stay visible)
      await writeFile(out('assets.json'), JSON.stringify(assets, null, 2) + '\n'); artifacts.assets = out('assets.json');
      const targetSeconds = Number(proposal.seconds) || 0;
      if (targetSeconds && assets.voiceDuration > targetSeconds * 1.25) board.note(slug, `length: ${assets.voiceDuration.toFixed(0)}s of voice against the ${targetSeconds}s you asked for — shorten the script or use fewer scenes (e.g. say "${targetSeconds} seconds, ${Math.max(3, Math.round(targetSeconds / 5))} scenes")`);
      return `${ok}/${sceneCount} scenes ready, ${assets.voiceDuration.toFixed(1)}s of voice`;
    })();
    if (!r.ok) return fail('assets');
    say(4, 'done', { detail: r.value });
  }

  // 6 ── edit: cut list + pre-render audio/video check ───────────────────────────
  let editInfo = null;
  {
    const r = await step(5, async () => {
      const cuts = []; const problems = [];
      for (const s of plan.scenes) {
        const a = assets.scenes[s.id];
        try {
          const pr = await probeFn(absOf(a.clip));
          if (!pr.video) { problems.push(`${s.id}: clip has no video`); continue; }
          if (pr.duration && pr.duration + 0.3 < a.duration) problems.push(`${s.id}: clip is ${pr.duration.toFixed(1)}s, scene needs ${a.duration}s (it will be looped)`);
          cuts.push({ id: s.id, file: a.clip, start: 0, dur: a.duration, transition: s.transition });
        } catch (e) { problems.push(`${s.id}: ${e.message}`); }
      }
      if (!cuts.length) throw new Error('no usable clips after the check');
      editInfo = { cuts, problems };
      await writeFile(out('edit.json'), JSON.stringify(editInfo, null, 2) + '\n'); artifacts.edit = out('edit.json');
      if (problems.length) board.note(slug, `edit check: ${problems.join('; ')}`);
      if (studioCfg.reviewBeforeCompose && onQuestion) {
        const ans = await onQuestion(`Storyboard ready (${cuts.length} scenes${problems.length ? `, ${problems.length} warnings` : ''}). Compose the video now?`, ['Yes, compose', 'No, stop here']);
        if (!/^yes/i.test(String(ans || ''))) throw new Error('stopped before composing');
      }
      return `${cuts.length} cuts${problems.length ? `, ${problems.length} warnings` : ''}`;
    })();
    if (!r.ok) return fail('edit');
    say(5, 'done', { detail: r.value });
  }

  // 7 ── compose + final audio/video check ───────────────────────────────────────
  {
    const r = await step(6, async () => {
      const outRel = out('final.mp4');
      const res = await composeFn({ plan, assets, cfg, workDir, slug, outAbs: absOf(outRel), executeTool, signal, backend: opts.backend, onProgress: (p) => emit('autoforge', { step: 7, total: TOTAL, id: 'compose', label: STEPS[6].label, status: 'progress', progress: Math.min(0.99, p), stage: 'rendering' }) });
      const finalAbs = res.video ? absOf(res.video) : absOf(outRel);
      const verdict = await checkFn(finalAbs, { expectDuration: assets.voiceDuration || scenePlan.totalDuration(plan), aspect: plan.aspect, requireAudio: true });
      artifacts.final = (res.video && !path.isAbsolute(res.video)) ? res.video : outRel;
      artifacts.check = verdict;
      await writeFile(out('check.json'), JSON.stringify(verdict, null, 2) + '\n');
      for (const w of res.warnings || []) board.note(slug, w);
      if (!verdict.ok) { board.finish(slug, 'error', { final: artifacts.final, check: verdict }); throw new Error(`the video failed the audio/video check: ${verdict.issues.filter((i) => i.level === 'error').map((i) => i.message).join('; ')}`); }
      try {
        const t = await generateThumbnail({ title: plan.title || proposal.title, outPath: absOf(out('thumbnail.png')), workDir });
        if (t && t.thumbnail && !t.stub) artifacts.thumbnail = out('thumbnail.png');
      } catch (e) { log.warn('studio', 'thumbnail failed', e); }
      // the video is done and verified: remove the per-scene voices / clips / pictures and stray temp copies
      try {
        const cl = (cfg && cfg.cleanup) || {};
        const r = tidy(absOf(dir), { mode: cl.mode, keepVoice: !!cl.keepVoice, finalAbs: finalAbs });
        artifacts.cleanup = r;
        if (r && r.removed && r.removed.length) board.note(slug, `tidied ${r.removed.length} leftover file(s), ${(r.bytes / 1048576).toFixed(1)} MB (${r.mode})`);
        if (normalizeCleanupMode(cl.mode) !== 'keep') sweepTmp({ olderThanMinutes: Math.min(Number(cl.tmpMaxAgeMinutes) || 120, 30) });
      } catch (e) { log.warn('studio', 'cleanup failed', e); }
      board.finish(slug, 'done', { final: artifacts.final, check: verdict }); snap();
      return { detail: `${artifacts.final} · ${avCheck.summarize(verdict)} · ${res.backend}`, warnings: res.warnings || [] };
    })();
    if (!r.ok) return fail('compose');
    say(6, 'done', { detail: r.value.detail, ...(r.value.warnings.length ? { warnings: r.value.warnings } : {}) });
  }
  emit('autoforge', { step: TOTAL, total: TOTAL, id: 'done', label: 'Finished', status: 'done', video: artifacts.final });
  return { ok: true, artifacts, slug, videoType, plan };
}

module.exports = { runStudioFlow, STEPS, TOTAL, visualCall, picturePrompt, concatAudio };
