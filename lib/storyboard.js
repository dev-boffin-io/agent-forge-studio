'use strict';

// Live storyboard — the scene_plan plus the state of every scene (waiting → voice → visual → ready | error).
// Kept in memory for the running server and mirrored to autoforge/<slug>/storyboard.json so a restart can
// rehydrate the page. public/storyboard.html polls GET /api/storyboard?slug=… to watch the board fill in live.

const fs = require('node:fs');
const path = require('node:path');

const boards = new Map();
const STATES = ['waiting', 'voice', 'visual', 'ready', 'error'];
const SAFE_SLUG = /^[a-z0-9][a-z0-9-]*$/i;

function create(slug, { idea = '', plan = null, pipeline = 'studio', persistDir = '' } = {}) {
  const b = { slug, idea, pipeline, status: 'running', step: null, updatedAt: Date.now(), plan: plan || null, scenes: {}, log: [], _dir: persistDir || '' };
  boards.set(slug, b);
  if (plan) for (const s of plan.scenes) b.scenes[s.id] = { state: 'waiting' };
  persist(slug);
  return b;
}
function get(slug) { return boards.get(slug) || null; }
function list() { return [...boards.values()].map((b) => ({ slug: b.slug, idea: b.idea, status: b.status, updatedAt: b.updatedAt })).sort((a, b) => b.updatedAt - a.updatedAt); }
function setPlan(slug, plan) {
  const b = boards.get(slug) || create(slug);
  b.plan = plan; b.scenes = {};
  for (const s of plan.scenes) b.scenes[s.id] = { state: 'waiting' };
  b.updatedAt = Date.now(); persist(slug); return b;
}
function setStep(slug, step, status) { const b = boards.get(slug); if (!b) return; b.step = step; if (status) b.status = status; b.updatedAt = Date.now(); persist(slug); }
function setScene(slug, id, patch) {
  const b = boards.get(slug); if (!b) return null;
  if (patch.state && !STATES.includes(patch.state)) throw new Error(`bad scene state "${patch.state}"`);
  b.scenes[id] = { ...(b.scenes[id] || {}), ...patch }; b.updatedAt = Date.now(); persist(slug); return b.scenes[id];
}
function note(slug, message) { const b = boards.get(slug); if (!b) return; b.log.push({ t: Date.now(), message: String(message).slice(0, 300) }); if (b.log.length > 100) b.log.shift(); b.updatedAt = Date.now(); persist(slug); }
function finish(slug, status, extra = {}) { const b = boards.get(slug); if (!b) return; b.status = status; Object.assign(b, extra); b.updatedAt = Date.now(); persist(slug); }

/** JSON-safe view for the page: never exposes absolute server paths. */
function view(slug) {
  const b = boards.get(slug); if (!b) return null;
  const scrub = (v) => (typeof v === 'string'
    ? v.replace(/(^|[\s("=])(?:\/|[A-Za-z]:[\\/])[^\s"()]*?[\\/](autoforge[\\/][^\s"()]*)/g, '$1$2')
    : v);
  const clean = (v) => Array.isArray(v) ? v.map(clean)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
      : scrub(v);
  const scenes = (b.plan ? b.plan.scenes : []).map((s) => ({
    id: s.id, kind: s.kind, narration: s.narration, duration: s.duration, transition: s.transition,
    visual: s.visual, ...(b.scenes[s.id] || { state: 'waiting' }),
    clip: clean((b.scenes[s.id] || {}).clip), audio: clean((b.scenes[s.id] || {}).audio),
  }));
  return { slug: b.slug, idea: b.idea, status: b.status, step: b.step, title: b.plan && b.plan.title, videoType: b.plan && b.plan.videoType, aspect: b.plan && b.plan.aspect, updatedAt: b.updatedAt, scenes, log: clean(b.log.slice(-20)), final: clean(b.final), check: clean(b.check) };
}
function persistPath(dir) { return path.join(dir, 'storyboard.json'); }

function persist(slug) {
  const b = boards.get(slug);
  if (!b || !b._dir) return;
  try {
    fs.mkdirSync(b._dir, { recursive: true });
    fs.writeFileSync(persistPath(b._dir), JSON.stringify(view(slug), null, 2) + '\n');
  } catch { /* a board is a live UI aid; never fail the render over it */ }
}

/** Load a board written by persist() when this server process did not create it (e.g. after a restart). */
function load(slug, dir) {
  slug = String(slug || '');
  if (!SAFE_SLUG.test(slug) || !dir) return null;
  if (boards.has(slug)) return boards.get(slug);
  let data;
  try { data = JSON.parse(fs.readFileSync(persistPath(dir), 'utf8')); } catch { return null; }
  if (!data || data.slug !== slug) return null;
  const scenes = Array.isArray(data.scenes) ? data.scenes : [];
  const plan = {
    title: data.title, videoType: data.videoType, aspect: data.aspect,
    scenes: scenes.map((s) => ({ id: s.id, kind: s.kind, narration: s.narration, duration: s.duration, transition: s.transition, visual: s.visual })),
  };
  const b = { slug, idea: String(data.idea || ''), pipeline: 'studio', status: data.status || 'done', step: data.step || null, updatedAt: Number(data.updatedAt) || Date.now(), plan, scenes: {}, log: Array.isArray(data.log) ? data.log : [], final: data.final, check: data.check, _dir: dir };
  for (const s of scenes) b.scenes[s.id] = { state: s.state, clip: s.clip, audio: s.audio, error: s.error, detail: s.detail };
  boards.set(slug, b);
  return b;
}

/** Hydrate every persisted storyboard under <workDir>/autoforge without overwriting live boards. */
function loadAll(workDir) {
  const base = path.join(String(workDir || ''), 'autoforge');
  let entries = [];
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (e.isDirectory() && !boards.has(e.name)) load(e.name, path.join(base, e.name));
}

module.exports = { create, get, list, setPlan, setStep, setScene, note, finish, view, persistPath, load, loadAll, STATES };
