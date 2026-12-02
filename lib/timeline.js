'use strict';

// timeline — the shared edit session behind "review before render".
//
// Auto-Forge plans the video as a list of cuts ({file, start, dur}); this module holds that list while
// a human looks at it. The UI (POST /api/autoforge/timeline) and the chat agent (the timeline_get /
// timeline_edit tools) both change the SAME timeline through the same operations, so they can work on
// it together. Every successful change bumps `revision`; a change that names an older `baseRevision`
// is rejected with the current timeline attached, so neither side silently overwrites the other.
//
// Only the human can start the render: `decide()` is called by the UI route, never by a tool, and it
// refuses a revision the person has not seen.
//
// Pure functions (applyOps / snapshot) carry the logic; the module-level store is one open session at a
// time. Zero dependencies.

const { EventEmitter } = require('node:events');

const MAX_CUTS = 400;
const MIN_DUR = 0.2;
const MAX_DUR = 3600;
const MAX_START = 86400;

class TimelineError extends Error {
  constructor(message, { status = 400, code = 'invalid', timeline = null } = {}) {
    super(message);
    this.name = 'TimelineError';
    this.status = status;
    this.code = code;
    this.timeline = timeline;
  }
}

function num(value, what, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n)) throw new TimelineError(`${what} must be a number`);
  if (n < min || n > max) throw new TimelineError(`${what} must be between ${min} and ${max}`);
  return Math.round(n * 1000) / 1000;
}

function cleanFile(file, validateFile, what = 'file') {
  const f = String(file == null ? '' : file).trim();
  if (!f) throw new TimelineError(`${what} is required`);
  if (validateFile) {
    try { validateFile(f); } catch (e) { throw new TimelineError(`${what} rejected: ${e.message}`); }
  }
  return f;
}

/** Build the initial timeline object from a worker plan. */
function create({ cuts, total = null, fps = 30, music = null, aspect, resolution, audio = null, library = [], warnings = [] } = {}) {
  const tl = {
    revision: 1,
    nextId: 1,
    cuts: [],
    total: total || null,
    fps,
    music: music ? { file: music.file, volume: music.volume, duck: music.duck !== false, fadeSeconds: music.fadeSeconds } : null,
    aspect: aspect || null,
    resolution: resolution || null,
    audio,
    library: [...new Set((library || []).filter(Boolean))],
    warnings: warnings || [],
  };
  for (const c of cuts || []) {
    tl.cuts.push({
      id: 'c' + tl.nextId++, file: c.file, start: Number(c.start) || 0, dur: Number(c.dur) || 0,
      srcDuration: Number(c.srcDuration) || 0,
    });
  }
  if (!tl.cuts.length) throw new TimelineError('a timeline needs at least one cut');
  return tl;
}

function findIndex(tl, id) {
  const i = tl.cuts.findIndex((c) => c.id === String(id));
  if (i < 0) throw new TimelineError(`no cut with id "${id}" (ids: ${tl.cuts.map((c) => c.id).join(', ')})`);
  return i;
}

function applyOp(tl, op, validateFile) {
  if (!op || typeof op !== 'object') throw new TimelineError('each operation must be an object');
  switch (op.op) {
    case 'trim': {
      const c = tl.cuts[findIndex(tl, op.id)];
      if (op.start == null && op.dur == null) throw new TimelineError('trim needs start and/or dur');
      if (op.start != null) c.start = num(op.start, 'start', { min: 0, max: MAX_START });
      if (op.dur != null) c.dur = num(op.dur, 'dur', { min: MIN_DUR, max: MAX_DUR });
      return;
    }
    case 'move': {
      const from = findIndex(tl, op.id);
      const to = Math.max(0, Math.min(tl.cuts.length - 1, Math.trunc(num(op.to, 'to'))));
      const [c] = tl.cuts.splice(from, 1);
      tl.cuts.splice(to, 0, c);
      return;
    }
    case 'remove': {
      const i = findIndex(tl, op.id);
      if (tl.cuts.length === 1) throw new TimelineError('the timeline must keep at least one cut');
      tl.cuts.splice(i, 1);
      return;
    }
    case 'replace': {
      const c = tl.cuts[findIndex(tl, op.id)];
      c.file = cleanFile(op.file, validateFile);
      c.start = op.start != null ? num(op.start, 'start', { min: 0, max: MAX_START }) : 0;
      c.srcDuration = 0;                       // unknown until the next plan/render probes it
      if (!tl.library.includes(c.file)) tl.library.push(c.file);
      return;
    }
    case 'insert': {
      if (tl.cuts.length >= MAX_CUTS) throw new TimelineError(`a timeline holds at most ${MAX_CUTS} cuts`);
      const file = cleanFile(op.file, validateFile);
      const cut = {
        id: 'c' + tl.nextId++, file,
        start: op.start != null ? num(op.start, 'start', { min: 0, max: MAX_START }) : 0,
        dur: num(op.dur, 'dur', { min: MIN_DUR, max: MAX_DUR }), srcDuration: 0,
      };
      const at = op.at == null ? tl.cuts.length : Math.max(0, Math.min(tl.cuts.length, Math.trunc(num(op.at, 'at'))));
      tl.cuts.splice(at, 0, cut);
      if (!tl.library.includes(file)) tl.library.push(file);
      return;
    }
    case 'split': {
      if (tl.cuts.length >= MAX_CUTS) throw new TimelineError(`a timeline holds at most ${MAX_CUTS} cuts`);
      const i = findIndex(tl, op.id);
      const c = tl.cuts[i];
      const at = num(op.at, 'at');
      if (at < MIN_DUR || c.dur - at < MIN_DUR) throw new TimelineError(`split point must leave at least ${MIN_DUR}s on both sides (cut is ${c.dur}s)`);
      const second = { ...c, id: 'c' + tl.nextId++, start: Math.round((c.start + at) * 1000) / 1000, dur: Math.round((c.dur - at) * 1000) / 1000 };
      c.dur = at;
      tl.cuts.splice(i + 1, 0, second);
      return;
    }
    case 'settings': {
      const m = () => (tl.music || (tl.music = { file: null, volume: 0.12, duck: true, fadeSeconds: 2 }));
      let touched = false;
      if (op.music !== undefined) {
        touched = true;
        if (op.music === null || op.music === '' || op.music === false) tl.music = null;
        else m().file = cleanFile(op.music, validateFile, 'music');
      }
      if (op.musicVolume != null) { touched = true; if (tl.music) tl.music.volume = num(op.musicVolume, 'musicVolume', { min: 0, max: 1 }); }
      if (op.duckMusic != null) { touched = true; if (tl.music) tl.music.duck = !!op.duckMusic; }
      if (op.fadeSeconds != null) { touched = true; if (tl.music) tl.music.fadeSeconds = num(op.fadeSeconds, 'fadeSeconds', { min: 0, max: 30 }); }
      if (op.aspect != null) { touched = true; tl.aspect = String(op.aspect).slice(0, 12); }
      if (op.resolution != null) { touched = true; tl.resolution = Math.trunc(num(op.resolution, 'resolution', { min: 240, max: 2160 })); }
      if (!touched) throw new TimelineError('settings needs music, musicVolume, duckMusic, fadeSeconds, aspect or resolution');
      if (tl.music && !tl.music.file) throw new TimelineError('there is no music file to change; set "music" to a workspace path first');
      return;
    }
    default:
      throw new TimelineError(`unknown operation "${op.op}" (use trim, move, remove, replace, insert, split, settings)`);
  }
}

/** Apply a batch of operations ATOMICALLY: either all succeed (new object returned) or none do. */
function applyOps(tl, ops, { validateFile } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new TimelineError('ops must be a non-empty array');
  if (ops.length > 100) throw new TimelineError('at most 100 operations per call');
  const next = JSON.parse(JSON.stringify(tl));
  ops.forEach((op, i) => {
    try { applyOp(next, op, validateFile); } catch (e) {
      if (e instanceof TimelineError) throw new TimelineError(`operation ${i + 1} (${op && op.op}): ${e.message}`, { status: e.status, code: e.code });
      throw e;
    }
  });
  next.revision = tl.revision + 1;
  return next;
}

/** The view handed to the UI and the agent: positions are explicit, totals are computed. */
function snapshot(tl) {
  const duration = Math.round(tl.cuts.reduce((a, c) => a + c.dur, 0) * 1000) / 1000;
  let at = 0;
  const cuts = tl.cuts.map((c, i) => {
    const out = { id: c.id, position: i + 1, file: c.file, start: c.start, dur: c.dur, at: Math.round(at * 1000) / 1000, srcDuration: c.srcDuration || 0 };
    at += c.dur;
    return out;
  });
  return {
    revision: tl.revision, cuts, duration, total: tl.total, delta: tl.total ? Math.round((duration - tl.total) * 1000) / 1000 : null,
    music: tl.music, aspect: tl.aspect, resolution: tl.resolution, audio: tl.audio, library: tl.library, warnings: tl.warnings,
  };
}

// ---- the open session ------------------------------------------------------------------------

const bus = new EventEmitter();
bus.setMaxListeners(20);
let session = null;   // { tl, validateFile, decision, resolve, reject }

function open(initial, { validateFile } = {}) {
  if (session) throw new TimelineError('another timeline review is already open', { status: 409, code: 'busy' });
  const tl = create(initial);
  let resolve; let reject;
  const decision = new Promise((res, rej) => { resolve = res; reject = rej; });
  decision.catch(() => {});           // a closed session rejects; nobody must see an unhandled rejection
  session = { tl, validateFile, decision, resolve, reject };
  const snap = snapshot(tl);
  bus.emit('change', snap);
  return snap;
}

function get() { return session ? snapshot(session.tl) : null; }

function apply({ baseRevision, ops } = {}) {
  if (!session) throw new TimelineError('no timeline is open for editing right now', { status: 404, code: 'none' });
  if (baseRevision === undefined || baseRevision === null || !Number.isInteger(Number(baseRevision))) {
    throw new TimelineError('baseRevision is required for timeline edits', { status: 400, code: 'revision_required', timeline: snapshot(session.tl) });
  }
  if (Number(baseRevision) !== session.tl.revision) {
    throw new TimelineError(`the timeline changed (you edited revision ${baseRevision}, it is now ${session.tl.revision}); review the current one and retry`,
      { status: 409, code: 'conflict', timeline: snapshot(session.tl) });
  }
  session.tl = applyOps(session.tl, ops, { validateFile: session.validateFile });
  const snap = snapshot(session.tl);
  bus.emit('change', snap);
  return snap;
}

/** The human's verdict: 'render' (with the revision they looked at) or 'cancel'. */
function decide({ action, baseRevision } = {}) {
  if (!session) throw new TimelineError('no timeline is open for editing right now', { status: 404, code: 'none' });
  if (action !== 'render' && action !== 'cancel') throw new TimelineError('action must be "render" or "cancel"');
  if (action === 'render' && Number(baseRevision) !== session.tl.revision) {
    throw new TimelineError(`the timeline changed while you were reviewing it (now revision ${session.tl.revision}); look at it again before rendering`,
      { status: 409, code: 'conflict', timeline: snapshot(session.tl) });
  }
  session.resolve({ action, timeline: snapshot(session.tl) });
  return { ok: true };
}

/** Resolves with {action, timeline} when the person decides; rejects if the run is aborted. */
function waitForDecision(signal) {
  if (!session) return Promise.reject(new TimelineError('no timeline is open', { status: 404, code: 'none' }));
  const s = session;
  if (signal) {
    if (signal.aborted) { s.reject(new Error('aborted')); }
    else signal.addEventListener('abort', () => s.reject(new Error('aborted')), { once: true });
  }
  return s.decision;
}

function close() {
  if (!session) return;
  const s = session;
  session = null;
  s.reject(new Error('timeline closed'));
  bus.emit('closed');
}

function onChange(fn) { bus.on('change', fn); return () => bus.off('change', fn); }
function onClosed(fn) { bus.on('closed', fn); return () => bus.off('closed', fn); }

module.exports = { TimelineError, create, applyOps, snapshot, open, get, apply, decide, waitForDecision, close, onChange, onClosed, MAX_CUTS, MIN_DUR };
