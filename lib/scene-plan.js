'use strict';

// scene_plan — the contract between the script and everything that makes pictures.
//
//   { title, videoType, aspect, fps, language,
//     scenes: [{ id, kind, narration, duration, speaker?, lines?, cast?, query?, visual?, transition }] }
//
// kind: footage | cartoon | explainer | code | text | illustrated   (see pipeline-defs.SCENE_KINDS)
// visual by kind:
//   footage   { query }                                  stock search phrase (English)
//   cartoon   { preset, time, characters:[{id,x,pose,expr,...}] }   → graphics worker `scene_render`
//   explainer { title, steps:[string] }                  labelled steps revealed one by one
//   code      { title, file, code:"line\nline" }         code typed line by line
//   text      { text }                                   one big animated line
//   illustrated { prompt, characters:[id], motion, particles, bloom, flicker, labels:[{text}] }
//             one generated picture (image_generate) that the CPU turns into a moving clip (story_render)
// An illustrated plan also carries `style` (one style line added to every picture prompt) and `characters` {id: one-line look}
// so the same people look the same in every picture.
// cartoon scenes carry `lines:[{speaker,text}]` (dialogue) and the plan carries `cast`.

const { SCENE_KINDS } = require('./pipeline-defs');

const MIN_SCENE = 1.5;
const MAX_SCENE = 20;
const WORDS_PER_SECOND = 2.6;
const TRANSITIONS = ['cut', 'fade', 'slide', 'zoom'];

function estimateDuration(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return clamp(Math.round((words / WORDS_PER_SECOND + 0.4) * 10) / 10, MIN_SCENE, MAX_SCENE);
}
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

const STORY_MOTIONS = ['zoomIn', 'zoomOut', 'panLeft', 'panRight', 'panUp', 'panDown', 'drift'];
const STORY_PARTICLES = ['none', 'rain', 'snow', 'dust', 'fireflies', 'embers'];
const AUTO_MOTIONS = ['zoomIn', 'panRight', 'zoomOut', 'panLeft', 'drift', 'panUp'];
const MAX_LABELS = 4;

/** Fill in the parts of an illustrated scene a small model leaves out; `n` is the scene's place among the illustrated ones. */
function normalizeIllustrated(visual, narration, n, issues, label) {
  const v = { ...visual };
  v.prompt = String(v.prompt || v.description || v.query || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!v.prompt) { v.prompt = narration.slice(0, 240); issues.push(`${label}: illustrated scene without a prompt → narration text`); }
  v.motion = STORY_MOTIONS.includes(v.motion) ? v.motion : AUTO_MOTIONS[n % AUTO_MOTIONS.length];   // alternate so the cuts do not all move the same way
  v.particles = STORY_PARTICLES.includes(v.particles) ? v.particles : 'none';
  v.characters = (Array.isArray(v.characters) ? v.characters : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
  v.bloom = Number.isFinite(Number(v.bloom)) ? clamp(Number(v.bloom), 0, 0.8) : 0;
  v.flicker = !!v.flicker;
  v.labels = (Array.isArray(v.labels) ? v.labels : []).map((l) => (typeof l === 'string' ? { text: l } : l))
    .filter((l) => l && String(l.text || '').trim()).map((l) => ({ ...l, text: String(l.text).trim().slice(0, 60) })).slice(0, MAX_LABELS);
  return v;
}

/** Pull the first balanced JSON object out of model text (code fences, preambles and trailing prose tolerated). */
function extractJson(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

/** Split narration into sentences (Latin and Bengali/Devanagari full stops). */
function splitSentences(text) {
  return String(text || '').replace(/\[[^\]]*\]/g, ' ').replace(/^#+\s*/gm, '').split(/(?<=[.!?।॥])\s+|\n{2,}/)
    .map((x) => x.replace(/\s+/g, ' ').trim()).filter((x) => x.length > 1);
}

/**
 * Normalise whatever the model returned into a valid plan. Never throws; problems are listed in `issues`
 * and repaired (unknown kinds → the video type's first kind, missing durations → estimated from the words).
 */
function normalizePlan(raw, { videoType, aspect, fps, title } = {}) {
  const issues = [];
  const vt = require('./pipeline-defs').resolveVideoType(videoType) || null;
  const defaultKind = vt ? vt.kinds[0] : 'footage';
  const src = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(src.scenes) ? src.scenes : [];
  if (!list.length) issues.push('no scenes');
  const seen = new Set();
  const scenes = [];
  let illustrated = 0;
  list.forEach((s, i) => {
    if (!s || typeof s !== 'object') { issues.push(`scene ${i + 1}: not an object`); return; }
    const lines = Array.isArray(s.lines) ? s.lines.filter((l) => l && String(l.text || '').trim()).map((l) => ({ ...l, speaker: String(l.speaker || 'narrator'), text: String(l.text).trim() })) : [];
    const narration = String(s.narration || (lines.length ? lines.map((l) => l.text).join(' ') : '') || '').trim();
    if (!narration && !(s.visual && (s.visual.text || s.visual.title))) { issues.push(`scene ${i + 1}: no narration`); return; }
    let kind = String(s.kind || '').toLowerCase();
    if (!SCENE_KINDS.includes(kind)) { if (kind) issues.push(`scene ${i + 1}: unknown kind "${kind}" → ${defaultKind}`); kind = defaultKind; }
    let id = String(s.id || `s${String(i + 1).padStart(2, '0')}`).replace(/[^A-Za-z0-9_-]/g, '');
    if (!id || seen.has(id)) id = `s${String(i + 1).padStart(2, '0')}`;
    seen.add(id);
    const visual = s.visual && typeof s.visual === 'object' ? { ...s.visual } : {};
    if (kind === 'footage' && !visual.query && s.query) visual.query = String(s.query);
    if (kind === 'explainer' && !Array.isArray(visual.steps)) {
      visual.steps = [];
      if (visual.steps.length === 0) issues.push(`scene ${i + 1}: explainer without steps`);
    }
    if (kind === 'explainer') visual.steps = visual.steps.map((x) => String(x).trim()).filter(Boolean).slice(0, 8);
    if (kind === 'code') visual.code = String(visual.code || '').split('\n').slice(0, 14).join('\n');
    if (kind === 'text' && !visual.text) visual.text = narration.slice(0, 120);
    const finalVisual = kind === 'illustrated' ? normalizeIllustrated(visual, narration, illustrated++, issues, `scene ${i + 1}`) : visual;
    const dur = Number(s.duration);
    scenes.push({
      id, kind, narration, lines,
      duration: Number.isFinite(dur) && dur > 0 ? clamp(dur, MIN_SCENE, MAX_SCENE) : estimateDuration(narration),
      visual: finalVisual,
      transition: TRANSITIONS.includes(String(s.transition)) ? String(s.transition) : 'cut',
    });
  });
  return {
    title: String(src.title || title || '').trim() || 'Untitled',
    videoType: vt ? vt.id : String(videoType || 'cinematic'),
    aspect: String(aspect || src.aspect || (vt && vt.aspect) || '16:9'),
    fps: Number(fps || src.fps) || 24,
    language: String(src.language || ''),
    cast: src.cast && typeof src.cast === 'object' && !Array.isArray(src.cast) ? src.cast : {},
    style: String(src.style || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    characters: src.characters && typeof src.characters === 'object' && !Array.isArray(src.characters)
      ? Object.fromEntries(Object.entries(src.characters).map(([k, v]) => [String(k).trim(), String(v || '').replace(/\s+/g, ' ').trim().slice(0, 300)]).filter(([k, v]) => k && v).slice(0, 8))
      : {},
    scenes, issues,
  };
}

/** Deterministic plan from a plain script — used when the model's JSON cannot be parsed twice. */
function fallbackPlan(script, { videoType, title, aspect } = {}) {
  const vt = require('./pipeline-defs').resolveVideoType(videoType);
  const kind = vt && vt.kinds.includes('illustrated') ? 'illustrated' : (vt && vt.kinds.includes('footage') ? 'footage' : 'text');
  const sentences = splitSentences(script);
  const scenes = sentences.map((t, i) => ({
    id: `s${String(i + 1).padStart(2, '0')}`, kind, narration: t,
    visual: kind === 'footage' ? { query: '' } : (kind === 'illustrated' ? { prompt: t.slice(0, 240) } : { text: t.slice(0, 120) }),
  }));
  const plan = normalizePlan({ title, scenes }, { videoType, aspect, title });
  plan.issues.unshift('fallback plan: one scene per sentence');
  return plan;
}

function validatePlan(plan) {
  const out = [];
  if (!plan || !Array.isArray(plan.scenes) || !plan.scenes.length) return ['plan has no scenes'];
  for (const s of plan.scenes) {
    if (!SCENE_KINDS.includes(s.kind)) out.push(`${s.id}: bad kind`);
    if (!(s.duration >= MIN_SCENE)) out.push(`${s.id}: duration too short`);
    if (s.kind === 'explainer' && !(s.visual.steps || []).length) out.push(`${s.id}: explainer has no steps`);
    if (s.kind === 'code' && !String(s.visual.code || '').trim()) out.push(`${s.id}: code scene has no code`);
    if (s.kind === 'illustrated' && !String(s.visual.prompt || '').trim()) out.push(`${s.id}: illustrated scene has no picture prompt`);
  }
  return out;
}

function totalDuration(plan) { return Math.round(plan.scenes.reduce((a, s) => a + (Number(s.duration) || 0), 0) * 10) / 10; }

function buildPlanPrompt({ idea, proposal, script, videoType, skillBody }) {
  const vt = require('./pipeline-defs').resolveVideoType(videoType);
  return [
    { role: 'system', content: [
      'You are the scene planner of a video studio. Turn the script into a scene_plan and reply with ONLY one JSON object, no prose.',
      'Schema: {"title":str,"language":str,"style":str,"characters":{"id":"one-line look"},"cast":{"name":{"gender":"male|female","age":"child|adult|elder"}},"scenes":[{"id":"s01","kind":"footage|cartoon|explainer|code|text|illustrated","narration":str,"duration":seconds,"transition":"cut|fade|slide|zoom","visual":{...},"lines":[{"speaker":str,"text":str}]}]}',
      'visual by kind: footage {"query":"2-4 English words a camera can film"}; cartoon {"preset":"room|forest|meadow|sea|desert|cave|attic|night_village|parchment","time":"day|dusk|night","characters":[{"id":str,"x":0-1920,"pose":str,"expr":str}]}; explainer {"title":str,"steps":[2-6 short labels]}; code {"title":str,"file":str,"code":"max 12 short lines"}; text {"text":str}.',
      'illustrated {"prompt":"English description of ONE picture for an image model: who, where, what they do, light, mood. No style words, the style line is added automatically","characters":["ids from the top-level characters that appear"],"motion":"zoomIn|zoomOut|panLeft|panRight|panUp|panDown|drift","particles":"none|rain|snow|dust|fireflies|embers","bloom":0-0.6 for fire or glow,"flicker":true for fire,"labels":[{"text":"short on-screen label, at most 3 per scene"}]}. For an illustrated video also fill the top-level "style" (one English line: medium, palette, light, e.g. "painterly illustration, rainy Indian street at dusk, warm lamp light, soft brush texture") and "characters" (id → fixed one-line look: age, hair, clothes, colours). The same character line is pasted into every picture, so keep it concrete and never change it.',
      `Video type: ${vt ? `${vt.id} — ${vt.hint}. Prefer scene kinds: ${vt.kinds.join(', ')}. About ${vt.sceneSeconds}s per scene.` : 'free'}.`,
      'Keep the script language in narration and on-screen text (never translate). Use only the scene kinds the video type prefers unless a scene clearly needs another.',
      skillBody ? `\n# Skill\n${skillBody}` : '',
    ].join('\n') },
    { role: 'user', content: `Idea: ${idea}\n\nProposal:\n${typeof proposal === 'string' ? proposal : JSON.stringify(proposal || {}, null, 2)}\n\nScript:\n${script}` },
  ];
}

/** Ask the model for the plan (one repair retry), normalise it, fall back to a sentence-per-scene plan. */
async function generateScenePlan({ idea, proposal, script, videoType, aspect, skillBody, sendChat, provider, model, cfg = {}, signal }) {
  const base = buildPlanPrompt({ idea, proposal, script, videoType, skillBody });
  const ask = async (messages) => {
    const res = await sendChat(provider, { model, messages, temperature: 0.3, numCtx: Number(cfg.numCtx) || 0, timeoutMs: Number(cfg.requestTimeoutMs) || undefined, signal });
    return (res && res.text) || '';
  };
  let text = await ask(base);
  let json = extractJson(text);
  if (!json || !Array.isArray(json.scenes) || !json.scenes.length) {
    text = await ask([...base, { role: 'assistant', content: text.slice(0, 2000) }, { role: 'user', content: 'That was not a valid scene_plan. Reply again with ONLY the JSON object that matches the schema.' }]);
    json = extractJson(text);
  }
  if (!json || !Array.isArray(json.scenes) || !json.scenes.length) return fallbackPlan(script, { videoType, aspect, title: idea });
  return normalizePlan(json, { videoType, aspect, title: idea });
}

module.exports = { STORY_MOTIONS, STORY_PARTICLES, normalizeIllustrated, estimateDuration, extractJson, splitSentences, normalizePlan, fallbackPlan, validatePlan, totalDuration, buildPlanPrompt, generateScenePlan, MIN_SCENE, MAX_SCENE };
