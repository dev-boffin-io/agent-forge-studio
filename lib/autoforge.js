'use strict';

// Auto-Forge — the autonomous YouTube creator. A deterministic state machine that drives the
// full pipeline for one idea:
//
//   idea → script → voice → footage → render → thumbnail → [upload gate] → upload
//
// Each content step reuses the real infrastructure (the LLM, the deterministic tools, the
// yt-script skill, the workspace) and falls back to a clearly-marked placeholder (see
// autoforge-stubs.js) when a capability is not automated yet. Progress is streamed to the UI as
// an `autoforge` event: { step, total, id, label, status }. A failure halts the machine before
// the upload gate. Upload NEVER runs unless the human answers the question with exactly 'Yes,
// upload it!'.
//
// Zero new dependencies.

const path = require('node:path');
const log = require('./log');
const skills = require('./skills');
const tools = require('./tools');
const llm = require('./llm');
const ws = require('./workspace');
const stubs = require('./autoforge-stubs');
const footageLib = require('./footage');
const timelineStore = require('./timeline');
const musicLib = require('./music');
const { toNarration } = require('./narration');
const { getWorkDir } = require('./config');
const editorBridge = require('./autoforge-editor');
const tempwork = require('./tempwork');
const footageSession = require('./footage-session');
const footageMatch = require('./footage-match');
const kinetic = require('./kinetic-text');

const TOTAL = 7;

/** The ordered pipeline. `skill` marks steps that load a skill body into the prompt. */
const STEPS = [
  { id: 'idea', label: 'Researching the idea' },
  { id: 'script', label: 'Writing the script', skill: 'yt-script' },
  { id: 'voice', label: 'Generating voiceover' },
  { id: 'footage', label: 'Gathering stock footage' },
  { id: 'render', label: 'Rendering the video' },
  { id: 'thumbnail', label: 'Creating the thumbnail' },
  { id: 'upload', label: 'Uploading to YouTube', gated: true },
];

const UPLOAD_QUESTION = 'Video and thumbnail are ready. Do you want to upload it to YouTube now?';
const UPLOAD_YES = 'Yes, upload it!';
const UPLOAD_NO = 'No, let me review first';

/** slugify an idea into a safe folder name */
function slugify(text) {
  return String(text || 'video')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'video';
}

/**
 * Emit a step state transition.
 * @param {(event, data)=>void} emit
 * @param {number} index  0-based step index
 * @param {'start'|'done'|'skipped'|'error'} status
 */
function stepEvent(emit, index, status, extra = {}) {
  const step = STEPS[index];
  emit('autoforge', {
    step: index + 1,
    total: TOTAL,
    id: step.id,
    label: step.label,
    status,
    ...extra,
  });
}

/**
 * Short ENGLISH stock-footage search phrases for an idea. Stock sites match English keywords, so
 * a Bengali/Hindi/long idea searched verbatim finds nothing (→ no footage → no video). A short
 * ASCII idea is used as-is; otherwise the model translates it. Always returns at least one phrase.
 */
async function footageQueries({ idea, script, sendChat, provider, model, signal }) {
  const text = String(idea).trim();
  if (/^[\x20-\x7e]+$/.test(text) && text.split(/\s+/).length <= 8) return [text];
  try {
    const res = await sendChat(provider, {
      model,
      messages: [
        { role: 'system', content: 'You turn a video idea into stock-footage search phrases. Reply with ONLY a JSON array of 4 short English search phrases (2-4 words each): concrete things a camera can film, no abstract words. Translate if the idea is not in English.' },
        { role: 'user', content: `Idea: ${text}\n\nScript excerpt:\n${String(script || '').slice(0, 1200)}` },
      ],
      temperature: 0.2,
      timeoutMs: 60000,
      signal,
    });
    const m = /\[[\s\S]*\]/.exec((res && res.text) || '');
    const list = m ? JSON.parse(m[0]) : [];
    const qs = (Array.isArray(list) ? list : []).map((q) => String(q).replace(/[^\x20-\x7e]/g, '').trim()).filter((q) => q.length > 1).slice(0, 5);
    if (qs.length) return qs;
  } catch (e) { log.warn('autoforge', 'could not derive English footage queries', e); }
  const ascii = text.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim();
  return [ascii ? ascii.split(' ').slice(0, 6).join(' ') : 'cinematic b-roll'];
}


/**
 * Make sure `model` is really served by `provider`. When it is not (stale config, typo, a model that was
 * removed) fall back to the first installed model and say so, instead of failing deep inside step 2 with a
 * bare 404. When the provider cannot be asked (offline, no list API) the model is used unchanged.
 */
async function ensureUsableModel({ provider, model, listModels, emit }) {
  let names = [];
  try {
    const list = await Promise.race([
      listModels(provider, 8000),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 9000).unref()),
    ]);
    names = (Array.isArray(list) ? list : []).map((m) => (m && (m.name || m.id || m.model)) || '').filter(Boolean);
  } catch (e) { log.debug('autoforge', 'could not list models; using the configured one', e); return model; }
  if (!names.length) return model;
  const norm = (n) => String(n).replace(/:latest$/, '');
  if (names.some((n) => norm(n) === norm(model))) return model;
  const fallback = names[0];
  log.warn('autoforge', `model "${model}" is not served by ${provider.id || provider.type}; using "${fallback}"`);
  emit('warning', { message: `Model "${model}" is not installed on the server — using "${fallback}" instead. Pick a model in the top bar to choose another.` });
  return fallback;
}

/**
 * Run the full Auto-Forge pipeline for one idea.
 *
 * @param {object} opts
 * @param {string} opts.idea        the seed idea / topic
 * @param {object} opts.cfg         resolved config (model, endpoint, …)
 * @param {(event,data)=>void} opts.emit   SSE sink
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.onQuestion]  async (question, options) => answer  — interactive gate
 * @param {boolean} [opts.review]   plan the cuts first and let the person (and the chat agent) edit the
 *                                  timeline before the render starts (see lib/timeline.js)
 * @param {object} [opts.deps]      injectable dependencies (for tests)
 * @returns {{ok:boolean, failedStep?:string, artifacts?:object, uploaded?:object}}
 */
async function runAutoForge(opts) {
  const {
    idea, cfg, emit, signal,
    onQuestion,
    review = false,
    toEditor = false,
    deps = {},
  } = opts;

  const sendChat = deps.sendChat || llm.sendChat;
  const resolve = deps.resolve || llm.resolve;
  const resolveProvider = deps.resolveProvider || llm.resolveProvider;
  const loadSkill = deps.loadSkill || skills.loadSkill;
  const executeTool = deps.executeTool || tools.executeTool;
  const findStockFootage = deps.findStockFootage || stubs.findStockFootage;
  const prepareFootage = deps.prepareFootage || footageLib.prepareFootage;
  const resolveMusic = deps.resolveMusic || musicLib.resolveMusic;
  const generateThumbnail = deps.generateThumbnail || stubs.generateThumbnail;
  const writeFile = deps.writeFile || ((p, c) => ws.writeFile(p, c));
  const workDir = deps.workDir || getWorkDir();
  const timeline = deps.timeline || timelineStore;

  if (!idea || !String(idea).trim()) throw new Error('autoforge: an idea is required');
  const modelRef = cfg && cfg.model;
  if (!modelRef) throw new Error('no model selected — open Providers and pick one');
  const resolved = resolve(cfg, modelRef);
  const provider = resolved && resolved.provider;
  let model = resolved && resolved.model;
  if (!provider) throw new Error('no model selected — open Providers and pick one');
  if (!model) throw new Error('no model selected — open Providers and pick one');

  // A stale/polluted config (e.g. model "fake" left behind by a test run) must not fail step 2 with a 404:
  // check the model against what the provider really serves and fall back to an installed one.
  model = await ensureUsableModel({ provider, model, listModels: deps.listModels || llm.listModels, emit });

  const slug = slugify(idea);
  const dir = path.join('autoforge', slug);
  const out = (name) => path.join(dir, name);
  const artifacts = {};
  // ONE temporary folder per run holds every downloaded clip and sampled frame; it is deleted once the final
  // video exists. For the Editor hand-off it is bound to the project (kept until the person exports).
  const editorId = toEditor ? editorBridge.projectId(slug) : null;
  let temp = null;
  let matched = null;                       // frame-aware result {cuts, lines, report}
  let overlayPlan = [];                     // animated on-screen phrases (kinetic-text), burned in at render time
  const cleanTemp = (reason, finalOutput) => {
    if (!temp) return null;
    const r = tempwork.cleanup(temp.id, { reason, ...(finalOutput ? { finalOutput } : {}) });
    emit('autoforge', { step: 0, total: TOTAL, id: 'cleanup', label: 'Temporary files', status: r.removed ? 'done' : 'info',
      detail: r.removed ? `temporary footage deleted (${(r.freedBytes / 1048576).toFixed(1)} MB freed)` : (r.reason || r.error || 'nothing to delete') });
    if (r.removed) temp = null;
    return r;
  };
  const onAbort = () => { if (!toEditor) { try { cleanTemp('run cancelled'); } catch (e) { log.debug('autoforge', 'cleanup after cancel failed', e); } } };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  emit('autoforge', { step: 0, total: TOTAL, id: 'start', label: 'Auto-Forge started', status: 'start', idea: String(idea).trim(), slug });

  /** run one step body with uniform error handling; returns [ok, value] */
  const guard = (index, fn, startExtra = {}) => async () => {
    stepEvent(emit, index, 'start', startExtra);
    try {
      const value = await fn();
      return { ok: true, value };
    } catch (e) {
      log.error('autoforge', `step "${STEPS[index].id}" failed`, e);
      stepEvent(emit, index, 'error', { error: e.message || String(e) });
      return { ok: false, error: e };
    }
  };

  // ---- Step 1: idea (research) -------------------------------------------------------------
  {
    const r = await guard(0, async () => {
      let research = '';
      try {
        const res = await executeTool('topic_discover', JSON.stringify({ query: String(idea), count: 6 }), { cfg });
        research = res && res.content ? res.content : '';
      } catch (e) { log.warn('autoforge', 'topic research unavailable; continuing', e); }
      const brief = `# Auto-Forge brief\n\n**Idea:** ${String(idea).trim()}\n\n## Research notes\n${research || '(no research provider configured — proceeding with the idea as given)'}\n`;
      writeFile(out('brief.md'), brief);
      artifacts.brief = out('brief.md');
      return { brief: artifacts.brief, hasResearch: !!research };
    })();
    if (!r.ok) return { ok: false, failedStep: 'idea' };
    stepEvent(emit, 0, 'done', { detail: r.value.brief });
  }

  // ---- Step 2: script (real — LLM + hook_score + yt-script skill) ----------------------------
  let script = '';
  {
    const r = await guard(1, async () => {
      const skill = loadSkill('yt-script');
      const system = [
        'You are the YouTube script writer for Auto-Forge. Follow the skill workflow exactly.',
        skill && skill.body ? `\n# Skill: yt-script\n${skill.body}` : '',
      ].join('\n');
      const res = await sendChat(provider, {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `Write a complete video script for this idea:\n\n${String(idea).trim()}\n\nReturn only the script, beat by beat, with [ON SCREEN: ...] cues and a marked hook.` },
        ],
        temperature: (cfg && cfg.temperature != null) ? cfg.temperature : 0.6,
        numCtx: Number(cfg && cfg.numCtx) || 0,
        timeoutMs: Number(cfg && cfg.requestTimeoutMs) || undefined,
        signal,
        onToken: (t) => emit('token', { text: t }),
      });
      const text = (res && res.text) || '';
      if (!text.trim()) throw new Error('the model returned an empty script');
      writeFile(out('script.md'), text.trim() + '\n');
      artifacts.script = out('script.md');
      script = text.trim();

      // score the first line as the hook (best-effort; never fatal)
      let hook = null;
      try {
        const firstLine = (script.split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '');
        const hs = await executeTool('hook_score', JSON.stringify({ hooks: firstLine }), { cfg });
        hook = hs && hs.content ? hs.content : null;
        if (hook) writeFile(out('hookscore.json'), hook.endsWith('\n') ? hook : hook + '\n');
      } catch (e) { log.warn('autoforge', 'hook_score failed; continuing', e); }
      return { script: artifacts.script, hook };
    })();
    if (!r.ok) return { ok: false, failedStep: 'script', artifacts };
    stepEvent(emit, 1, 'done', { detail: r.value.script });
  }

  // ---- Step 3: voice (TTS worker, or stub) ---------------------------------------------------
  let voiceDuration = 0;
  {
    const r = await guard(2, async () => {
      let audio = null;
      let reason = null;
      try {
        const outAbs = ws.safeResolve(out('voice.mp3'));
        // speak the narration only (no markdown / [ON SCREEN] cues, no mid-sentence truncation);
        // the worker detects each sentence's language and picks a native voice.
        const text = toNarration(script) || String(script).slice(0, 4000);
        const res = await executeTool('tts_synth', JSON.stringify({
          text, lang: cfg.voiceLang || undefined, voice: cfg.ttsVoice || undefined, out: outAbs,
          rate: cfg.voiceRate || undefined, pitch: cfg.voicePitch || undefined, volume: cfg.voiceVolume || undefined,
          gender: cfg.voiceGender || undefined, age: cfg.voiceAge || undefined, emotion: cfg.voiceEmotion || undefined,
          expressive: cfg.voiceExpressive ? true : undefined,
        }), { cfg });
        const body = res && res.content ? res.content : '';
        try {
          const parsed = JSON.parse(body);
          if (parsed && parsed.audio && !parsed.stub) {
            audio = parsed.audio;
            voiceDuration = Number(parsed.duration) || 0;
            // the worker may write outside the workspace; expose it workspace-relative
            try { audio = ws.rel(parsed.audio); } catch { /* keep absolute */ }
          }
        } catch { if (res && res.error) reason = String(body).replace(/^error:\s*/i, '').slice(0, 240); }
      } catch (e) { log.warn('autoforge', 'tts worker unavailable', e); reason = e && e.message; }
      return { audio, stub: !audio, reason };
    })();
    if (!r.ok) return { ok: false, failedStep: 'voice', artifacts };
    if (r.value.stub) stepEvent(emit, 2, 'skipped', { detail: `⚠ placeholder (${r.value.reason || 'TTS worker offline — start workers/tts on :8101'})` });
    else { artifacts.voice = r.value.audio; stepEvent(emit, 2, 'done', { detail: r.value.audio }); }
  }

  // ---- Step 4: footage — as many clips as the script needs, then FRAME-AWARE matching ---------
  // Every sentence gets its own search phrase; all clips land in the temporary folder. Then each spoken
  // sentence is given the clip / frame window that fits it (see lib/footage-match.js).
  let shots = [];
  {
    const r = await guard(3, async () => {
      if (deps.findStockFootage) {                  // injected provider (tests / custom setups): classic path
        const queries = await footageQueries({ idea, script, sendChat, provider, model, signal });
        const found = await findStockFootage({ topic: String(idea).trim(), queries, workDir, cfg, count: Math.min(queries.length, 10) });
        const prepared = prepareFootage({ shots: found.shots, workDir, cfg, stripAudio: true, alignTo: voiceDuration, script: toNarration(script) || script });
        return { ...found, ...prepared, stub: found.stub, reason: found.reason };
      }
      temp = toEditor
        ? tempwork.forProject(editorId, String(idea))
        : tempwork.create({ id: `af-${slug}-${Date.now().toString(36)}`, kind: 'autoforge', label: String(idea).slice(0, 80) });
      const narration = toNarration(script) || script;
      const gathered = await footageSession.gatherForScript({
        script: narration, topic: String(idea).trim(), cfg, workDir, destDir: temp.footageRel,
        sendChat, provider, model, signal, emit, perLine: cfg.stockFootage && cfg.stockFootage.perLine,
      });
      if (gathered.stub) return { shots: gathered.shots, stub: true, reason: gathered.reason };
      const prepared = prepareFootage({ shots: gathered.shots, workDir, cfg, stripAudio: true });
      const usable = prepared.shots.filter((x) => x && x.file && x.verified !== false);
      let out = prepared.shots;
      if (voiceDuration > 0 && usable.length) {
        try {
          let vision = null;
          try {
            const v = String(cfg.visionModel || model);
            const rv = llm.resolve ? resolve(cfg, v) : null;
            if (rv && rv.provider && rv.model && await llm.supportsVision(cfg, rv.provider, rv.model)) vision = { sendChat, provider: rv.provider, model: rv.model, timeoutMs: 60000 };
          } catch (e) { log.debug('autoforge', 'no vision model; matching by clip metadata', e); }
          matched = await footageMatch.matchFootage({
            lines: gathered.lines, shots: usable, total: voiceDuration, fps: Number(cfg.videoFps) || footageMatch.DEFAULT_FPS,
            queries: gathered.queries, framesDir: temp.framesRel, vision, signal,
            visionBudgetSeconds: Number(cfg.stockFootage && cfg.stockFootage.visionBudgetSeconds) || undefined,
            onProgress: (p) => emit('autoforge', {            // live bar + sentence counter in the step list
              step: 4, total: TOTAL, id: 'footage', label: STEPS[3].label, status: 'progress',
              progress: p.total ? Math.min(0.99, p.done / p.total) : 0, stage: p.phase === 'probe' ? 'reading clips' : 'matching footage', detail: p.detail,
            }),
            audio: artifacts.voice || undefined,                                        // real pauses in the voice place the sentence boundaries
            cutSeconds: Number(cfg.stockFootage && cfg.stockFootage.cutSeconds) || undefined,   // short shots (default ~2.6 s)
          });
          out = usable;
          if (!cfg.textAnimation || cfg.textAnimation.enabled !== false) {
            try {
              overlayPlan = await kinetic.planOverlays({ timed: matched.lines, cfg, sendChat, provider, model, signal });
            } catch (e) {
              if (signal && signal.aborted) throw e;
              log.warn('autoforge', 'text animation planning failed; continuing without it', e);
              overlayPlan = [];
            }
          }
        } catch (e) {
          if (signal && signal.aborted) throw e;
          log.warn('autoforge', 'frame-aware matching failed; using proportional timing', e);
          matched = null;
        }
      }
      if (!matched && voiceDuration > 0) out = footageLib.alignShots(out, voiceDuration, narration);
      // frame-aware matching failed or was skipped: the on-screen text must not depend on it. Time the sentences
      // across the voice (character-count share) and plan the captions from that.
      if (!matched && voiceDuration > 0 && !overlayPlan.length && (!cfg.textAnimation || cfg.textAnimation.enabled !== false)) {
        try {
          const sentences = Array.isArray(gathered.lines) && gathered.lines.length ? gathered.lines : footageMatch.scriptLines(narration);
          const timed = footageMatch.timeLines(sentences, voiceDuration, { fps: Number(cfg.videoFps) || footageMatch.DEFAULT_FPS });
          overlayPlan = await kinetic.planOverlays({ timed, cfg, sendChat, provider, model, signal });
        } catch (e) {
          if (signal && signal.aborted) throw e;
          log.warn('autoforge', 'fallback text animation planning failed; continuing without it', e);
          overlayPlan = [];
        }
      }
      return { ...gathered, ...prepared, shots: out, stub: false, partial: gathered.partial };
    })();
    if (!r.ok) return { ok: false, failedStep: 'footage', artifacts };
    shots = Array.isArray(r.value.shots) ? r.value.shots : [];
    writeFile(out('shots.json'), JSON.stringify(shots, null, 2) + '\n');
    artifacts.shots = out('shots.json');
    if (Array.isArray(r.value.report)) writeFile(out('footage-report.json'), JSON.stringify(r.value.report, null, 2) + '\n');
    if (matched) { writeFile(out('match.json'), JSON.stringify({ report: matched.report, lines: matched.lines, cuts: matched.cuts, overlays: overlayPlan }, null, 2) + '\n'); artifacts.match = out('match.json'); }
    const detail = r.value.stub
      ? `⚠ placeholder (${r.value.reason || 'no stock provider'})`
      : `${shots.length} clips downloaded${matched ? `, ${matched.report.cuts} short shots from ${matched.report.usedClips} clips over ${matched.report.sentences} sentences (${matched.report.method})${overlayPlan.length ? `, ${overlayPlan.length} animated text overlays` : ''}` : ''}${r.value.partial ? ' — stopped early (time/limit)' : ''}${r.value.verified === false ? ' — some clips need review' : ''}`;
    stepEvent(emit, 3, r.value.stub ? 'skipped' : 'done', { detail });
  }

  // ---- Step 5: render (render worker, or stub) ----------------------------------------------
  // Live progress streams to the UI as `autoforge` events with status 'progress'. With `review`, the
  // cut list is planned first and handed to the person to edit — together with the chat agent, which
  // has the timeline_get / timeline_edit tools — and the render starts when they press Render.
  let music = null;
  // No music file in the music folder: have the TTS worker compose original music that fits the script's mood.
  const generateMusic = async () => {
    const m = cfg.music || {};
    if (m.enabled === false || m.generate === false || !(voiceDuration > 0)) return null;
    try {
      const res = await executeTool('music_generate', JSON.stringify({
        text: `${idea}\n${String(script).slice(0, 3000)}`, mood: m.mood || undefined,
        seconds: Math.min(600, Math.ceil(voiceDuration + 3)), out: ws.safeResolve(out('music.mp3')),
      }), { cfg });
      const body = res && res.content ? JSON.parse(res.content) : null;
      if (body && body.audio) {
        const abs = path.isAbsolute(body.audio) ? body.audio : ws.safeResolve(body.audio);
        return musicLib.generatedTrack({ workDir, cfg, absolute: abs, mood: body.mood });
      }
    } catch (e) { log.warn('autoforge', 'could not generate background music', e); }
    return null;
  };
  if (toEditor) {
    // hand the cuts, voiceover and music to the multi-layer Editor; the person and the agent finish it there
    const r = await guard(4, async () => {
      if (!cfg.music || cfg.music.enabled !== false) {
        try { music = resolveMusic({ workDir, cfg, seed: String(idea), mood: String(idea) }); } catch (e) { log.warn('autoforge', 'could not choose background music', e); }
        if (!music) music = await generateMusic();
      }
      let plan = null;
      if (matched) plan = { cuts: footageMatch.toRenderCuts(matched.cuts), total: voiceDuration, fps: matched.report.fps };
      else if (shots.some((x) => x && x.file)) {
        try {
          const res = await executeTool('render_plan', JSON.stringify({ shots, audio: artifacts.voice || null }), { cfg });
          plan = JSON.parse(res && res.content ? res.content : '{}');
        } catch (e) { log.warn('autoforge', 'render_plan failed; opening the editor without cuts', e); }
      }
      return (deps.buildEditorProject || editorBridge.buildEditorProject)({
        id: editorId, idea: String(idea).trim(), slug, script, plan, audio: artifacts.voice || null, voiceDuration, music, cfg,
        overlays: overlayPlan,
      });
    }, { label: 'Opening in the Editor' })();
    if (!r.ok) return { ok: false, failedStep: 'editor', artifacts };
    artifacts.project = r.value.id;
    if (music && music.file) artifacts.music = music.file;
    stepEvent(emit, 4, 'done', { label: 'Opening in the Editor', detail: r.value.id, projectId: r.value.id });
  } else {
    const onProgress = (p) => emit('autoforge', {
      step: 5, total: TOTAL, id: 'render', label: STEPS[4].label, status: 'progress',
      progress: p.progress, stage: p.stage, detail: p.detail,
    });

    const persistTimeline = (snap) => {
      try { Promise.resolve(writeFile(out('timeline.json'), JSON.stringify(snap, null, 2) + '\n')).catch(() => {}); } catch { /* best effort */ }
    };

    /** Plan, open the shared timeline, wait for the person's verdict, return the render arguments. */
    const reviewTimeline = async () => {
      let plan = null;
      let res = null;
      if (matched) plan = { cuts: footageMatch.toRenderCuts(matched.cuts), total: voiceDuration, fps: matched.report.fps };
      else {
        res = await executeTool('render_plan', JSON.stringify({ shots, audio: artifacts.voice || null }), { cfg });
        try { plan = JSON.parse(res && res.content ? res.content : '{}'); } catch { /* error text */ }
      }
      if (!plan || !Array.isArray(plan.cuts) || !plan.cuts.length) {
        throw new Error(String((res && res.content) || 'could not plan the timeline').replace(/^error:\s*/i, '').slice(0, 240));
      }
      const unsubscribe = timeline.onChange((snap) => { emit('timeline', { state: 'open', timeline: snap }); persistTimeline(snap); });
      let opened = false;
      try {
        timeline.open({
          cuts: plan.cuts, total: plan.total, fps: plan.fps,
          music: music ? { file: music.file, volume: music.volume, duck: music.duck, fadeSeconds: music.fadeSeconds } : null,
          aspect: cfg.videoAspect || undefined, resolution: Number(cfg.videoResolution) || undefined,
          audio: artifacts.voice || null, library: shots.map((x) => x && x.file), warnings: plan.warnings,
        }, { validateFile: (f) => ws.safeResolve(f) });
        opened = true;
        emit('autoforge', { step: 5, total: TOTAL, id: 'render', label: STEPS[4].label, status: 'progress', progress: 0, stage: 'review', detail: 'waiting for your timeline review' });
        const decision = await timeline.waitForDecision(signal);
        if (decision.action !== 'render') throw new Error('render cancelled — the timeline review was closed');
        const tl = decision.timeline;
        return {
          cuts: tl.cuts.map((c) => ({ file: c.file, start: c.start, dur: c.dur })),
          shots: [],
          aspect: tl.aspect || cfg.videoAspect || undefined,
          resolution: tl.resolution || Number(cfg.videoResolution) || undefined,
          ...(tl.music
            ? { music: tl.music.file, musicVolume: tl.music.volume, duckMusic: tl.music.duck, fadeSeconds: tl.music.fadeSeconds }
            : { noMusic: true, music: undefined, musicVolume: undefined, duckMusic: undefined, fadeSeconds: undefined }),
        };
      } finally {
        unsubscribe();
        if (opened) {
          timeline.close();
          emit('timeline', { state: 'closed' });
        }
      }
    };

    const r = await guard(4, async () => {
      let video = null;
      let reason = null;
      if (!cfg.music || cfg.music.enabled !== false) {
        try {
          music = resolveMusic({ workDir, cfg, seed: String(idea), mood: String(idea) });
        } catch (e) { log.warn('autoforge', 'could not choose background music', e); }
        if (!music) music = await generateMusic();
      }
      let edited = null;
      if (review) {
        if (shots.some((x) => x && x.file)) edited = await reviewTimeline();     // cancel / abort ends the step with an error
        else emit('warning', { message: 'No footage files to review — rendering without the timeline editor.' });
      }
      let overlayAss = null;
      if (overlayPlan.length) {
        try {
          const built = kinetic.buildAss(overlayPlan, { aspect: (edited && edited.aspect) || cfg.videoAspect });
          if (built) {
            await Promise.resolve(writeFile(out('kinetic.ass'), built.ass));
            artifacts.overlays = out('kinetic.ass');
            overlayAss = ws.safeResolve(out('kinetic.ass'));
          }
        } catch (e) { log.warn('autoforge', 'could not write the text-animation file; rendering without it', e); }
      }
      try {
        const res = await executeTool('render_video', JSON.stringify({
          shots,
          overlayAss: overlayAss || undefined,
          audio: artifacts.voice || null,
          script: artifacts.script || null,
          out: ws.safeResolve(out('video.mp4')),
          aspect: cfg.videoAspect || undefined,
          resolution: Number(cfg.videoResolution) || undefined,
          music: music ? music.absolute : undefined,
          musicVolume: music ? music.volume : undefined,
          duckMusic: music ? music.duck : undefined,
          fadeSeconds: music ? music.fadeSeconds : undefined,
          ...(matched && !edited ? { cuts: footageMatch.toRenderCuts(matched.cuts), shots: [] } : {}),
          ...(edited || {}),
        }), { cfg, onProgress });
        const body = res && res.content ? res.content : '';
        try {
          const parsed = JSON.parse(body);
          if (parsed && parsed.video && !parsed.stub) video = parsed.video;
        } catch { if (res && res.error) reason = String(body).replace(/^error:\s*/i, '').slice(0, 240); }
      } catch (e) { log.warn('autoforge', 'render worker unavailable', e); reason = e && e.message; }
      return { video, stub: !video, reason };
    })();
    if (!r.ok) return { ok: false, failedStep: 'render', artifacts };
    if (music && music.file) artifacts.music = music.file;
    if (r.value.stub) stepEvent(emit, 4, 'skipped', { detail: `⚠ placeholder (${r.value.reason || 'render worker offline — start workers/render on :8102'})` });
    else {
      artifacts.video = r.value.video;
      // optional extra: the same animated text as a transparent layer (webm / mov / png-seq) to reuse in any editor
      const layerFormat = String((cfg.textAnimation && cfg.textAnimation.exportLayer) || '').toLowerCase();
      if (layerFormat && overlayPlan.length) {
        try {
          const layerRender = require('./layer-render');
          const lr = await layerRender.render({
            texts: overlayPlan, background: 'transparent', format: layerFormat,
            aspect: cfg.videoAspect, resolution: Number(cfg.videoResolution) || undefined,
            out: ws.safeResolve(out(layerFormat === 'png-seq' ? 'text-layer' : `text-layer.${layerFormat}`)),
          }, { signal });
          artifacts.textLayer = ws.rel(lr.out);
          if (lr.warnings && lr.warnings.length) emit('warning', { message: `text layer: ${lr.warnings[0]}` });
        } catch (e) {
          log.warn('autoforge', 'could not export the transparent text layer', e);
          emit('warning', { message: `Transparent text layer skipped: ${e && e.message}` });
        }
      }
      stepEvent(emit, 4, 'done', { detail: r.value.video });
      cleanTemp('final video ready', r.value.video);        // the final MP4 is verified first; a missing file keeps the footage
    }
  }

  // ---- Step 6: thumbnail (real PNG) ----------------------------------------------------------
  let title = '';
  {
    const r = await guard(5, async () => {
      // derive a working title from the script's first heading, else the idea
      title = (script.match(/^#\s+(.+)$/m) || [])[1] || String(idea).trim();
      const abs = ws.safeResolve(out('thumbnail.png'));
      const t = await generateThumbnail({ title, outPath: abs, workDir });
      return t;
    })();
    if (!r.ok) return { ok: false, failedStep: 'thumbnail', artifacts };
    artifacts.thumbnail = r.value.thumbnail || out('thumbnail.png');
    stepEvent(emit, 5, r.value.stub ? 'skipped' : 'done', {
      detail: r.value.stub ? `⚠ placeholder (${r.value.reason || 'PNG render failed'})` : r.value.thumbnail,
    });
  }

  if (toEditor) {
    stepEvent(emit, 6, 'skipped', { detail: 'render in the Editor, then ask the agent to upload' });
    emit('autoforge', { step: TOTAL, total: TOTAL, id: 'done', label: 'Ready in the Editor', status: 'done', artifacts, uploaded: null, projectId: artifacts.project });
    return { ok: true, uploaded: null, artifacts, projectId: artifacts.project };
  }

  // ---- Step 7: upload (GATED) ----------------------------------------------------------------
  // The gate is a blocking question; only an explicit "Yes, upload it!" proceeds.
  let answer = '';
  try {
    answer = onQuestion ? await onQuestion(UPLOAD_QUESTION, [UPLOAD_YES, UPLOAD_NO]) : '';
  } catch (e) {
    log.warn('autoforge', 'upload question failed', e);
    answer = '';
  }

  if (answer !== UPLOAD_YES) {
    log.info('autoforge', `upload declined ("${answer}") — stopping before yt_upload`);
    stepEvent(emit, 6, 'skipped', { detail: answer === UPLOAD_NO ? 'not uploaded — kept for review' : 'not uploaded — no confirmation' });
    emit('autoforge', { step: TOTAL, total: TOTAL, id: 'done', label: 'Auto-Forge finished (not uploaded)', status: 'done', artifacts, uploaded: null });
    return { ok: true, uploaded: null, artifacts };
  }

  // the human said yes — upload, still subject to the publish permission gate
  const r = await guard(6, async () => {
    const videoPath = artifacts.video || out('video.mp4');
    const res = await executeTool('yt_upload', JSON.stringify({
      videoPath,
      title: title || String(idea).trim(),
      description: `Auto-Forge: ${String(idea).trim()}`,
      privacyStatus: 'private',
    }), { cfg });
    let parsed = null;
    try { parsed = JSON.parse(res && res.content ? res.content : '{}'); } catch { /* text */ }
    if (!parsed || parsed.ok === false || parsed.error) {
      throw new Error((parsed && (parsed.error || parsed.message)) || 'yt_upload failed');
    }
    return parsed;
  })();

  if (!r.ok) return { ok: false, failedStep: 'upload', artifacts };
  stepEvent(emit, 6, 'done', { detail: (r.value && (r.value.url || r.value.id)) || 'uploaded' });
  emit('autoforge', { step: TOTAL, total: TOTAL, id: 'done', label: 'Auto-Forge finished', status: 'done', artifacts, uploaded: r.value });
  return { ok: true, uploaded: r.value, artifacts };
}

module.exports = { runAutoForge, ensureUsableModel, footageQueries, alignShots: footageLib.alignShots, sceneWeights: footageLib.sceneWeights, STEPS, TOTAL, slugify, UPLOAD_QUESTION, UPLOAD_YES, UPLOAD_NO };
