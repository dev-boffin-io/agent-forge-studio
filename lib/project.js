'use strict';

// Project store for the multi-layer video editor. A project is a small JSON document plus an append-only
// operation log; the UI, the chat agent and future render workers all go through the same revisioned API.
// Everything here is synchronous on purpose: writes are tiny, and synchronous apply/persist makes a
// batch all-or-nothing even when two HTTP requests arrive close together.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ws = require('./workspace');
const log = require('./log');

const TRACK_TYPES = ['video', 'overlay', 'text', 'voice', 'music', 'captions'];
const TRACK_TYPE_SET = new Set(TRACK_TYPES);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_TRACKS = 24;
const MAX_CLIPS = 2000;
const MAX_OPS = 100;
const MIN_DUR = 0.05;
const MAX_DUR = 86400;
const MAX_START = 86400;
const MIN_SPEED = 0.1;
const MAX_SPEED = 8;
const MAX_TEXT = 20000;
const UNDO_LIMIT = 100;

const bus = new EventEmitter();
bus.setMaxListeners(0);

class ProjectError extends Error {
  constructor(message, { status = 400, code = 'invalid', project = null } = {}) {
    super(message);
    this.name = 'ProjectError';
    this.status = status;
    this.code = code;
    this.project = project;
  }
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const round = (n) => Math.round(n * 1000) / 1000;

function num(value, what, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n)) throw new ProjectError(`${what} must be a number`);
  if (n < min || n > max) throw new ProjectError(`${what} must be between ${min} and ${max}`);
  return round(n);
}

function cleanId(value, what = 'id') {
  const id = String(value == null ? '' : value).trim();
  if (!ID_RE.test(id)) throw new ProjectError(`${what} must match ${ID_RE}`);
  return id;
}

function slug(value) {
  return String(value == null ? '' : value)
    .toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function author(value) {
  const a = String(value || 'user').toLowerCase();
  if (a !== 'user' && a !== 'agent') throw new ProjectError('author must be "user" or "agent"');
  return a;
}

function plainObject(value, what) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ProjectError(`${what} must be an object`);
  return value;
}

function assetPath(value, what = 'file') {
  const file = String(value == null ? '' : value).trim().replace(/\\/g, '/');
  if (!file) throw new ProjectError(`${what} is required`);
  let full;
  try { full = ws.safeResolve(file); } catch (e) { throw new ProjectError(`${what} rejected: ${e.message}`); }
  if (!fs.existsSync(full)) throw new ProjectError(`${what} not found in the workspace: ${file}`, { status: 404, code: 'asset_missing' });
  return ws.rel(full);
}

function validateEffects(value) {
  const effects = plainObject(value, 'effects');
  for (const key of ['file', 'lut', 'fontFile', 'overlayFile', 'maskFile']) {
    if (effects[key] != null && effects[key] !== '') effects[key] = assetPath(effects[key], `effects.${key}`);
  }
  return clone(effects);
}

function validateTransition(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') return value.slice(0, 64);
  const transition = plainObject(value, 'transition');
  if (transition.file != null && transition.file !== '') transition.file = assetPath(transition.file, 'transition.file');
  if (transition.type != null) transition.type = String(transition.type).slice(0, 64);
  if (transition.duration != null) transition.duration = num(transition.duration, 'transition.duration', { min: 0, max: 30 });
  return clone(transition);
}

function trackType(value) {
  const type = String(value == null ? '' : value);
  if (!TRACK_TYPE_SET.has(type)) throw new ProjectError(`track type must be one of ${TRACK_TYPES.join(', ')}`);
  return type;
}

function uniqueTrackId(project, wanted) {
  if (wanted != null && wanted !== '') {
    const id = cleanId(wanted, 'track id');
    if (project.tracks.some((t) => t.id === id)) throw new ProjectError(`track id "${id}" already exists`, { status: 409, code: 'id_exists' });
    return id;
  }
  let n = project.nextTrack || 1;
  while (project.tracks.some((t) => t.id === `t${n}`)) n++;
  project.nextTrack = n + 1;
  return `t${n}`;
}

function uniqueClipId(project, wanted) {
  if (wanted != null && wanted !== '') {
    const id = cleanId(wanted, 'clip id');
    if (project.clips.some((c) => c.id === id)) throw new ProjectError(`clip id "${id}" already exists`, { status: 409, code: 'id_exists' });
    return id;
  }
  let n = project.nextClip || 1;
  while (project.clips.some((c) => c.id === `c${n}`)) n++;
  project.nextClip = n + 1;
  return `c${n}`;
}

function uniqueSuggestionId(project, wanted) {
  if (wanted != null && wanted !== '') {
    const id = cleanId(wanted, 'suggestion id');
    if ((project.suggestions || []).some((x) => x.id === id)) throw new ProjectError(`suggestion id "${id}" already exists`, { status: 409, code: 'id_exists' });
    return id;
  }
  let n = project.nextSuggestion || 1;
  while ((project.suggestions || []).some((x) => x.id === `s${n}`)) n++;
  project.nextSuggestion = n + 1;
  return `s${n}`;
}

function findTrack(project, id) {
  const track = project.tracks.find((t) => t.id === String(id));
  if (!track) throw new ProjectError(`no track with id "${id}"`, { status: 404, code: 'not_found' });
  return track;
}

function findClip(project, id) {
  const clip = project.clips.find((c) => c.id === String(id));
  if (!clip) throw new ProjectError(`no clip with id "${id}"`, { status: 404, code: 'not_found' });
  return clip;
}

function moveCompatible(clip, track) {
  if (track.type === clip.type) return;
  const visual = new Set(['video', 'overlay']);
  const audio = new Set(['voice', 'music']);
  if ((visual.has(clip.type) && visual.has(track.type)) || (audio.has(clip.type) && audio.has(track.type))) return;
  throw new ProjectError(`cannot move a ${clip.type} clip to a ${track.type} track`);
}

function normalizeTrack(source = {}) {
  if (typeof source === 'string') source = { type: source };
  const type = trackType(source.type);
  return {
    id: source.id != null ? cleanId(source.id, 'track id') : null,
    type,
    name: String(source.name || type.charAt(0).toUpperCase() + type.slice(1)).slice(0, 80),
    muted: !!source.muted,
    hidden: !!source.hidden,
    locked: !!source.locked,
    volume: source.volume == null ? 1 : num(source.volume, 'track volume', { min: 0, max: 2 }),
  };
}

function defaultTracks() {
  return TRACK_TYPES.map((type) => normalizeTrack({ id: type, type }));
}

function normalizeClipFields(project, op) {
  const trackId = op.trackId != null ? op.trackId : op.track;
  if (trackId == null || trackId === '') throw new ProjectError('clip needs a trackId');
  const track = findTrack(project, trackId);
  const type = track.type;

  const start = op.start == null ? 0 : num(op.start, 'start', { min: 0, max: MAX_START });
  const sourceIn = op.in == null ? 0 : num(op.in, 'in', { min: 0, max: MAX_DUR });
  let sourceOut;
  if (op.out != null) sourceOut = num(op.out, 'out', { min: 0, max: MAX_DUR });
  else if (op.duration != null) sourceOut = num(op.duration, 'duration', { min: MIN_DUR, max: MAX_DUR }) + sourceIn;
  else throw new ProjectError('clip needs out (or duration)');
  const speed = op.speed == null ? 1 : num(op.speed, 'speed', { min: MIN_SPEED, max: MAX_SPEED });
  if (sourceOut <= sourceIn) throw new ProjectError('out must be greater than in');
  if ((sourceOut - sourceIn) / speed < MIN_DUR) throw new ProjectError(`clip must be at least ${MIN_DUR}s long`);

  let file = op.file;
  if (file != null && file !== '') file = assetPath(file, 'clip file');
  else file = null;
  let text = op.text == null ? null : String(op.text).slice(0, MAX_TEXT);
  if ((type === 'video' || type === 'overlay' || type === 'voice' || type === 'music') && !file) {
    throw new ProjectError(`a ${type} clip needs a file`);
  }
  if (type === 'text' && text == null) throw new ProjectError('a text clip needs text');
  if (type === 'captions' && !file && text == null) throw new ProjectError('a captions clip needs a file or text');

  return {
    trackId: track.id,
    type,
    start,
    in: sourceIn,
    out: sourceOut,
    speed,
    volume: op.volume == null ? 1 : num(op.volume, 'volume', { min: 0, max: 2 }),
    effects: validateEffects(op.effects),
    transition: validateTransition(op.transition),
    file,
    text,
    ...(op.name != null ? { name: String(op.name).slice(0, 120) } : {}),
  };
}

function applyOp(project, op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) throw new ProjectError('each operation must be an object');
  const kind = String(op.op || '');
  switch (kind) {
    case 'add_clip': {
      if (project.clips.length >= MAX_CLIPS) throw new ProjectError(`a project holds at most ${MAX_CLIPS} clips`);
      const clip = normalizeClipFields(project, op);
      clip.id = uniqueClipId(project, op.id);
      project.clips.push(clip);
      return;
    }
    case 'move_clip': {
      const clip = findClip(project, op.id);
      if (op.start != null) clip.start = num(op.start, 'start', { min: 0, max: MAX_START });
      const trackId = op.trackId != null ? op.trackId : op.track;
      if (trackId != null) {
        const track = findTrack(project, trackId);
        moveCompatible(clip, track);
        clip.trackId = track.id;
        clip.type = track.type;
      }
      if (op.start == null && trackId == null) throw new ProjectError('move_clip needs start and/or trackId');
      return;
    }
    case 'trim_clip': {
      const clip = findClip(project, op.id);
      if (op.start != null) clip.start = num(op.start, 'start', { min: 0, max: MAX_START });
      if (op.in != null) clip.in = num(op.in, 'in', { min: 0, max: MAX_DUR });
      if (op.out != null) clip.out = num(op.out, 'out', { min: 0, max: MAX_DUR });
      if (op.duration != null) clip.out = clip.in + num(op.duration, 'duration', { min: MIN_DUR, max: MAX_DUR });
      if (op.in == null && op.out == null && op.duration == null && op.start == null) throw new ProjectError('trim_clip needs in, out, duration and/or start');
      if (clip.out <= clip.in) throw new ProjectError('out must be greater than in');
      if ((clip.out - clip.in) / clip.speed < MIN_DUR) throw new ProjectError(`clip must be at least ${MIN_DUR}s long`);
      return;
    }
    case 'split_clip': {
      if (project.clips.length >= MAX_CLIPS) throw new ProjectError(`a project holds at most ${MAX_CLIPS} clips`);
      const clip = findClip(project, op.id);
      const at = num(op.at, 'at', { min: MIN_DUR, max: MAX_DUR });
      const firstSource = clip.in + at * clip.speed;
      if (firstSource - clip.in < MIN_DUR || clip.out - firstSource < MIN_DUR) {
        throw new ProjectError(`split point must leave at least ${MIN_DUR}s on both sides`);
      }
      const second = { ...clone(clip), id: uniqueClipId(project), start: round(clip.start + at), in: firstSource, transition: null };
      clip.out = round(firstSource);
      project.clips.splice(project.clips.indexOf(clip) + 1, 0, second);
      return;
    }
    case 'remove_clip': {
      const clip = findClip(project, op.id);
      project.clips.splice(project.clips.indexOf(clip), 1);
      return;
    }
    case 'replace_clip': {
      const clip = findClip(project, op.id);
      if (op.file == null && op.text == null) throw new ProjectError('replace_clip needs file or text');
      const replacement = normalizeClipFields(project, { ...clip, ...op, trackId: clip.trackId, id: undefined });
      Object.assign(clip, replacement);
      return;
    }
    case 'set_clip': {
      const clip = findClip(project, op.id);
      const patch = plainObject(op.patch || op, 'patch');
      const merged = { ...clip };
      for (const key of ['start', 'in', 'out', 'duration', 'speed', 'volume', 'effects', 'transition', 'file', 'text', 'name', 'trackId', 'track']) {
        if (patch[key] !== undefined) merged[key] = clone(patch[key]);
      }
      if (patch.trackId != null || patch.track != null) {
        const track = findTrack(project, patch.trackId != null ? patch.trackId : patch.track);
        moveCompatible(clip, track);
        merged.trackId = track.id;
        merged.type = track.type;
      }
      if (patch.file != null) merged.file = patch.file === '' || patch.file === null ? null : assetPath(patch.file, 'clip file');
      if (patch.effects != null) merged.effects = validateEffects(patch.effects);
      if (patch.transition !== undefined) merged.transition = validateTransition(patch.transition);
      if (patch.text != null) merged.text = String(patch.text).slice(0, MAX_TEXT);
      if (patch.start != null) merged.start = num(patch.start, 'start', { min: 0, max: MAX_START });
      if (patch.in != null) merged.in = num(patch.in, 'in', { min: 0, max: MAX_DUR });
      if (patch.out != null) merged.out = num(patch.out, 'out', { min: 0, max: MAX_DUR });
      if (patch.duration != null) merged.out = merged.in + num(patch.duration, 'duration', { min: MIN_DUR, max: MAX_DUR });
      if (patch.speed != null) merged.speed = num(patch.speed, 'speed', { min: MIN_SPEED, max: MAX_SPEED });
      if (patch.volume != null) merged.volume = num(patch.volume, 'volume', { min: 0, max: 2 });
      if (patch.name != null) merged.name = String(patch.name).slice(0, 120);
      if (merged.out <= merged.in) throw new ProjectError('out must be greater than in');
      if ((merged.out - merged.in) / merged.speed < MIN_DUR) throw new ProjectError(`clip must be at least ${MIN_DUR}s long`);
      if (merged.type === 'text' && merged.text == null) throw new ProjectError('a text clip needs text');
      if (merged.type !== 'text' && merged.type !== 'captions' && !merged.file) throw new ProjectError(`a ${merged.type} clip needs a file`);
      Object.assign(clip, merged);
      return;
    }
    case 'add_track': {
      if (project.tracks.length >= MAX_TRACKS) throw new ProjectError(`a project holds at most ${MAX_TRACKS} tracks`);
      const track = normalizeTrack(op);
      track.id = uniqueTrackId(project, op.id);
      project.tracks.push(track);
      return;
    }
    case 'remove_track': {
      if (project.tracks.length <= 1) throw new ProjectError('a project needs at least one track');
      const track = findTrack(project, op.id);
      const clips = project.clips.filter((c) => c.trackId === track.id);
      if (clips.length && !op.cascade) throw new ProjectError(`track "${track.id}" still has ${clips.length} clip(s); pass cascade:true to remove them`, { status: 409, code: 'track_not_empty' });
      if (clips.length) project.clips = project.clips.filter((c) => c.trackId !== track.id);
      project.tracks.splice(project.tracks.indexOf(track), 1);
      return;
    }
    case 'set_track': {
      const track = findTrack(project, op.id);
      const patch = plainObject(op.patch || op, 'patch');
      if (patch.name != null) track.name = String(patch.name).slice(0, 80);
      if (patch.muted != null) track.muted = !!patch.muted;
      if (patch.hidden != null) track.hidden = !!patch.hidden;
      if (patch.locked != null) track.locked = !!patch.locked;
      if (patch.volume != null) track.volume = num(patch.volume, 'track volume', { min: 0, max: 2 });
      if (patch.type != null && trackType(patch.type) !== track.type) throw new ProjectError('a track type cannot be changed');
      return;
    }
    case 'settings': {
      const patch = plainObject(op.patch || op.settings || op, 'settings');
      let touched = false;
      for (const key of ['fps', 'width', 'height', 'resolution', 'sampleRate', 'channels', 'aspect', 'mode']) {
        if (patch[key] === undefined) continue;
        touched = true;
        if (key === 'fps') project.settings.fps = num(patch.fps, 'fps', { min: 1, max: 120 });
        else if (key === 'width' || key === 'height') project.settings[key] = Math.trunc(num(patch[key], key, { min: 16, max: 8192 }));
        else if (key === 'resolution') project.settings.resolution = Math.trunc(num(patch.resolution, 'resolution', { min: 144, max: 4320 }));
        else if (key === 'sampleRate') project.settings.sampleRate = Math.trunc(num(patch.sampleRate, 'sampleRate', { min: 8000, max: 192000 }));
        else if (key === 'channels') project.settings.channels = Math.trunc(num(patch.channels, 'channels', { min: 1, max: 8 }));
        else if (key === 'aspect') project.settings.aspect = String(patch.aspect).slice(0, 16);
        else if (key === 'mode') {
          const mode = String(patch.mode);
          if (mode !== 'direct' && mode !== 'suggest') throw new ProjectError('mode must be "direct" or "suggest"');
          project.settings.mode = mode;
        }
      }
      if (patch.name != null) { touched = true; project.name = String(patch.name).trim().slice(0, 120) || project.name; }
      if (patch.musicFile != null) {
        touched = true;
        project.settings.musicFile = patch.musicFile === '' || patch.musicFile === null ? null : assetPath(patch.musicFile, 'musicFile');
      }
      if (!touched) throw new ProjectError('settings needs at least one supported field');
      return;
    }
    default:
      throw new ProjectError(`unknown operation "${kind}" (use add_clip, move_clip, trim_clip, split_clip, remove_clip, replace_clip, set_clip, add_track, remove_track, set_track, settings)`);
  }
}

function applyOps(project, ops, { validateFile } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new ProjectError('ops must be a non-empty array');
  if (ops.length > MAX_OPS) throw new ProjectError(`at most ${MAX_OPS} operations per call`);
  const next = clone(project);
  ops.forEach((op, i) => {
    try { applyOp(next, op); } catch (e) {
      if (e instanceof ProjectError) throw new ProjectError(`operation ${i + 1} (${op && op.op}): ${e.message}`, { status: e.status, code: e.code });
      throw e;
    }
    if (typeof validateFile === 'function' && op && op.file) validateFile(op.file);
  });
  next.revision = project.revision + 1;
  return next;
}

function publicState(project) {
  const { _undo, _redo, ...state } = project;
  return state;
}

function previewFor(project, ops) {
  let after;
  try { after = applyOps(publicState(project), ops, {}); } catch { return null; }
  const beforeById = new Map(project.clips.map((clip) => [clip.id, clip]));
  const clips = [];
  for (const clip of after.clips) {
    const old = beforeById.get(clip.id);
    if (!old || old.start !== clip.start || old.trackId !== clip.trackId || old.in !== clip.in || old.out !== clip.out || old.file !== clip.file || old.text !== clip.text || old.speed !== clip.speed) {
      clips.push({ ...clip, duration: round((clip.out - clip.in) / clip.speed) });
    }
  }
  const removed = project.clips.filter((clip) => !after.clips.some((next) => next.id === clip.id)).map((clip) => clip.id);
  return { clips, removed };
}

function snapshot(project) {
  const state = clone(publicState(project));
  let end = 0;
  state.clips = state.clips.map((clip) => {
    const duration = round((clip.out - clip.in) / clip.speed);
    end = Math.max(end, clip.start + duration);
    return { ...clip, duration };
  });
  state.duration = round(end);
  state.trackTypes = Object.fromEntries(state.tracks.map((t) => [t.id, t.type]));
  state.suggestions = (Array.isArray(state.suggestions) ? state.suggestions : []).map((s) => ({ ...s, preview: previewFor(project, s.ops) }));
  return state;
}

function projectRoot(id) {
  cleanId(id, 'project id');
  let root;
  try { root = ws.safeResolve(path.join('projects', id)); } catch (e) { throw new ProjectError(`invalid project path: ${e.message}`); }
  return root;
}

function projectFiles(id) {
  const root = projectRoot(id);
  return {
    root,
    project: path.join(root, 'project.json'),
    ops: path.join(root, 'ops.jsonl'),
    chat: path.join(root, 'chat.jsonl'),
    assets: path.join(root, 'assets'),
    proxies: path.join(root, 'proxies'),
    renders: path.join(root, 'renders'),
  };
}

function ensureDirs(id) {
  const f = projectFiles(id);
  for (const dir of [f.root, f.assets, f.proxies, f.renders]) fs.mkdirSync(dir, { recursive: true });
  return f;
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function appendHistory(id, records) {
  if (!records.length) return;
  const file = projectFiles(id).ops;
  fs.appendFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
}

function readProject(id) {
  const f = projectFiles(id);
  if (!fs.existsSync(f.project)) throw new ProjectError(`no project with id "${id}"`, { status: 404, code: 'not_found' });
  let project;
  try { project = JSON.parse(fs.readFileSync(f.project, 'utf8')); } catch (e) {
    throw new ProjectError(`project "${id}" is unreadable: ${e.message}`, { status: 500, code: 'corrupt' });
  }
  if (!project || project.id !== id || !Array.isArray(project.tracks) || !Array.isArray(project.clips)) {
    throw new ProjectError(`project "${id}" is corrupt`, { status: 500, code: 'corrupt' });
  }
  project.revision = Number(project.revision) || 1;
  project.nextClip = Number(project.nextClip) || 1;
  project.nextTrack = Number(project.nextTrack) || 1;
  project.nextSuggestion = Number(project.nextSuggestion) || 1;
  project.suggestions = Array.isArray(project.suggestions) ? project.suggestions : [];
  project._undo = Array.isArray(project._undo) ? project._undo : [];
  project._redo = Array.isArray(project._redo) ? project._redo : [];
  return project;
}

function saveProject(project) {
  ensureDirs(project.id);
  writeJsonAtomic(projectFiles(project.id).project, project);
}

function emit(id, event) {
  bus.emit(`project:${id}`, event);
  bus.emit('project', event);
}

function now() { return new Date().toISOString(); }

function newProject({ id, name, settings, tracks, clips } = {}) {
  const projectId = id != null ? cleanId(id) : slug(name) || `project-${Date.now().toString(36)}`;
  const base = {
    id: projectId,
    name: String(name || 'Untitled project').trim().slice(0, 120) || 'Untitled project',
    revision: 1,
    nextClip: 1,
    nextTrack: 1,
    nextSuggestion: 1,
    createdAt: now(),
    updatedAt: now(),
    settings: {
      fps: 30,
      width: 1920,
      height: 1080,
      aspect: '16:9',
      resolution: 1080,
      sampleRate: 48000,
      channels: 2,
      mode: 'direct',
      musicFile: null,
    },
    tracks: defaultTracks(),
    clips: [],
    suggestions: [],
    _undo: [],
    _redo: [],
  };
  if (settings) Object.assign(base.settings, plainObject(settings, 'settings'));
  if (tracks !== undefined) {
    if (!Array.isArray(tracks)) throw new ProjectError('tracks must be an array');
    base.tracks = [];
    base.nextTrack = 1;
    for (const source of tracks) {
      const track = normalizeTrack(source);
      track.id = uniqueTrackId(base, track.id);
      base.tracks.push(track);
    }
    if (!base.tracks.length) base.tracks = defaultTracks();
  }
  if (clips !== undefined) {
    if (!Array.isArray(clips)) throw new ProjectError('clips must be an array');
    for (const op of clips) applyOp(base, { op: 'add_clip', ...op });
  }
  if (base.settings.musicFile) base.settings.musicFile = assetPath(base.settings.musicFile, 'musicFile');
  return base;
}

function create(options = {}) {
  const project = newProject(options);
  if (fs.existsSync(projectFiles(project.id).project)) {
    throw new ProjectError(`project "${project.id}" already exists`, { status: 409, code: 'exists' });
  }
  ensureDirs(project.id);
  saveProject(project);
  appendHistory(project.id, [{
    op: { op: 'create' }, author: author(options.author), revision: 1, timestamp: project.createdAt, snapshot: publicState(project),
  }]);
  const view = snapshot(project);
  emit(project.id, { type: 'project', action: 'create', revision: project.revision, project: view });
  return view;
}

function listProjects() {
  let root;
  try { root = ws.safeResolve('projects'); } catch { return []; }
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
    try {
      const view = snapshot(readProject(entry.name));
      out.push({
        id: view.id, name: view.name, revision: view.revision, updatedAt: view.updatedAt,
        duration: view.duration, trackCount: view.tracks.length, clipCount: view.clips.length,
      });
    } catch (e) { log.debug('project', `skipping unreadable project ${entry.name}`, e); }
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function get(id) { return snapshot(readProject(cleanId(id))); }

function openProject(id) {
  const project = readProject(cleanId(id));
  ensureDirs(project.id);
  return snapshot(project);
}

function apply(id, { baseRevision, ops, author: who = 'user' } = {}) {
  id = cleanId(id);
  const project = readProject(id);
  if (baseRevision != null && Number(baseRevision) !== project.revision) {
    throw new ProjectError(`revision conflict: project is at ${project.revision}, request based on ${baseRevision}`, {
      status: 409, code: 'conflict', project: snapshot(project),
    });
  }
  const before = publicState(project);
  const next = applyOps(before, ops, {
    validateFile: (file) => {
      if (!fs.existsSync(ws.safeResolve(file))) throw new ProjectError(`asset not found: ${file}`, { status: 404, code: 'asset_missing' });
    },
  });
  next.id = project.id;
  next.createdAt = project.createdAt;
  next.name = project.name;
  next.updatedAt = now();
  next._undo = [...project._undo, before].slice(-UNDO_LIMIT);
  next._redo = [];
  const timestamp = next.updatedAt;
  const records = ops.map((op, i) => ({
    op, author: author(who), revision: next.revision, timestamp,
    ...(i === ops.length - 1 ? { snapshot: publicState(next) } : {}),
  }));
  saveProject(next);
  appendHistory(next.id, records);
  const view = snapshot(next);
  emit(next.id, { type: 'project', action: 'ops', author: author(who), revision: view.revision, ops, project: view });
  return view;
}

function readHistory(id, { includeSnapshots = false } = {}) {
  const f = projectFiles(id);
  if (!fs.existsSync(f.ops)) return [];
  const lines = fs.readFileSync(f.ops, 'utf8').split('\n').filter(Boolean);
  const out = [];
  for (const line of lines) {
    try {
      const record = JSON.parse(line);
      if (!includeSnapshots) delete record.snapshot;
      out.push(record);
    } catch (e) { log.debug('project', `bad history line in ${id}`, e); }
  }
  return out;
}

function history(id, { limit = 200, includeSnapshots = false } = {}) {
  const all = readHistory(cleanId(id), { includeSnapshots }).filter((record) => !record.op || record.op.op !== 'create');
  const n = Math.max(1, Math.min(1000, Number(limit) || 200));
  return all.slice(-n);
}

function restore(project, state, who, op) {
  const next = clone(state);
  next.id = project.id;
  next.createdAt = project.createdAt;
  next.revision = project.revision + 1;
  next.updatedAt = now();
  next._undo = project._undo;
  next._redo = project._redo;
  saveProject(next);
  appendHistory(next.id, [{ op, author: author(who), revision: next.revision, timestamp: next.updatedAt, snapshot: publicState(next) }]);
  const view = snapshot(next);
  emit(next.id, { type: 'project', action: op.op, author: author(who), revision: view.revision, project: view });
  return view;
}

function undo(id, { author: who = 'user' } = {}) {
  id = cleanId(id);
  const project = readProject(id);
  if (!project._undo.length) throw new ProjectError('nothing to undo', { status: 409, code: 'empty_undo' });
  const current = publicState(project);
  const prev = project._undo[project._undo.length - 1];
  project._undo = project._undo.slice(0, -1);
  project._redo = [...project._redo, current].slice(-UNDO_LIMIT);
  return restore(project, prev, who, { op: 'undo' });
}

function redo(id, { author: who = 'user' } = {}) {
  id = cleanId(id);
  const project = readProject(id);
  if (!project._redo.length) throw new ProjectError('nothing to redo', { status: 409, code: 'empty_redo' });
  const current = publicState(project);
  const next = project._redo[project._redo.length - 1];
  project._redo = project._redo.slice(0, -1);
  project._undo = [...project._undo, current].slice(-UNDO_LIMIT);
  return restore(project, next, who, { op: 'redo' });
}

function revert(id, { revision, author: who = 'user' } = {}) {
  id = cleanId(id);
  const project = readProject(id);
  const target = Number(revision);
  if (!Number.isInteger(target) || target < 1) throw new ProjectError('revision must be a positive integer');
  if (target === project.revision) return snapshot(project);
  const record = readHistory(id, { includeSnapshots: true }).reverse().find((r) => r.revision === target && r.snapshot);
  if (!record) throw new ProjectError(`no snapshot for revision ${target}`, { status: 404, code: 'not_found' });
  project._undo = [...project._undo, publicState(project)].slice(-UNDO_LIMIT);
  project._redo = [];
  return restore(project, record.snapshot, who, { op: 'revert', toRevision: target });
}

function validateSuggestion(project, ops) {
  if (!Array.isArray(ops) || !ops.length) throw new ProjectError('ops must be a non-empty array');
  try {
    applyOps(publicState(project), ops, {
      validateFile: (file) => {
        if (!fs.existsSync(ws.safeResolve(file))) throw new ProjectError(`asset not found: ${file}`, { status: 404, code: 'asset_missing' });
      },
    });
  } catch (e) {
    if (e instanceof ProjectError) throw e;
    throw new ProjectError(`invalid suggestion: ${e.message}`);
  }
}

function commitSuggestionState(project, next, { who, op, action, ops }) {
  next.id = project.id;
  next.createdAt = project.createdAt;
  next.name = project.name;
  next.revision = project.revision + 1;
  next.updatedAt = now();
  next._undo = [...project._undo, publicState(project)].slice(-UNDO_LIMIT);
  next._redo = [];
  saveProject(next);
  appendHistory(next.id, [{ op, author: author(who), revision: next.revision, timestamp: next.updatedAt, snapshot: publicState(next) }]);
  const view = snapshot(next);
  emit(next.id, { type: 'project', action, author: author(who), revision: view.revision, ...(ops ? { ops } : {}), project: view });
  return view;
}

function suggest(id, { baseRevision, ops, author: who = 'agent' } = {}) {
  id = cleanId(id);
  const project = readProject(id);
  if (baseRevision != null && Number(baseRevision) !== project.revision) {
    throw new ProjectError(`revision conflict: project is at ${project.revision}, request based on ${baseRevision}`, {
      status: 409, code: 'conflict', project: snapshot(project),
    });
  }
  validateSuggestion(project, ops);
  const next = clone(project);
  next.suggestions = Array.isArray(next.suggestions) ? next.suggestions : [];
  const suggestion = {
    id: uniqueSuggestionId(next),
    ops: clone(ops),
    author: author(who),
    baseRevision: project.revision,
    createdAt: now(),
  };
  next.suggestions.push(suggestion);
  return commitSuggestionState(project, next, { who, op: { op: 'suggest', id: suggestion.id }, action: 'suggest', ops });
}

function acceptSuggestion(id, suggestionId, { author: who = 'user' } = {}) {
  id = cleanId(id);
  const sid = cleanId(suggestionId, 'suggestion id');
  const project = readProject(id);
  const suggestions = Array.isArray(project.suggestions) ? project.suggestions : [];
  const suggestion = suggestions.find((s) => s.id === sid);
  if (!suggestion) throw new ProjectError(`no suggestion "${sid}"`, { status: 404, code: 'not_found' });
  const next = applyOps(publicState(project), suggestion.ops, {
    validateFile: (file) => {
      if (!fs.existsSync(ws.safeResolve(file))) throw new ProjectError(`asset not found: ${file}`, { status: 404, code: 'asset_missing' });
    },
  });
  next.suggestions = suggestions.filter((s) => s.id !== sid);
  next.nextSuggestion = project.nextSuggestion;
  return commitSuggestionState(project, next, { who, op: { op: 'accept_suggestion', id: sid }, action: 'accept_suggestion', ops: suggestion.ops });
}

function rejectSuggestion(id, suggestionId, { author: who = 'user' } = {}) {
  id = cleanId(id);
  const sid = cleanId(suggestionId, 'suggestion id');
  const project = readProject(id);
  const suggestions = Array.isArray(project.suggestions) ? project.suggestions : [];
  if (!suggestions.some((s) => s.id === sid)) throw new ProjectError(`no suggestion "${sid}"`, { status: 404, code: 'not_found' });
  const next = clone(project);
  next.suggestions = suggestions.filter((s) => s.id !== sid);
  return commitSuggestionState(project, next, { who, op: { op: 'reject_suggestion', id: sid }, action: 'reject_suggestion' });
}

function onChange(id, listener) {
  const event = `project:${cleanId(id)}`;
  bus.on(event, listener);
  return () => bus.off(event, listener);
}

/** Publish a non-edit notice (e.g. temp footage cleaned) on the project's SSE stream without touching its revision. */
function notify(id, event) {
  emit(cleanId(id), { type: 'notice', ...event });
}

function onAnyChange(listener) {
  bus.on('project', listener);
  return () => bus.off('project', listener);
}

module.exports = {
  ProjectError,
  TRACK_TYPES,
  applyOps,
  applyOp,
  snapshot,
  create,
  listProjects,
  openProject,
  get,
  apply,
  history,
  undo,
  redo,
  revert,
  suggest,
  acceptSuggestion,
  rejectSuggestion,
  onChange,
  onAnyChange,
  notify,
  projectFiles,
};
