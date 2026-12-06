'use strict';

// tempwork — the temporary working folder of ONE video job (normal Auto-Forge run, agent-assembled
// video in chat, or an Editor project).
//
//   <workspace>/autoforge-tmp/<id>/
//       footage/   every downloaded stock clip (as many as the script needs)
//       frames/    sampled still frames used by the frame-aware matcher
//       work/      scratch (muted copies, proxies, ...)
//       meta.json  {id, kind, projectId, createdAt, state, ...}
//
// Rules:
//   * the folder lives INSIDE the workspace (so the render worker, project_search_assets and the
//     editor can reach the clips) but never outside `autoforge-tmp/`: cleanup refuses any path that
//     does not resolve to a direct child of the temp root,
//   * a job that is rendering holds a lock — cleanup/sweep skip locked folders,
//   * once the FINAL video exists (verified: present, non-empty) the folder is deleted to save disk;
//     a tiny tombstone under autoforge-tmp/.cleaned/ remembers that it happened so the agent can
//     tell the person "the temporary footage is gone, re-download to edit again",
//   * sweepStale() removes folders nobody finished (crash, closed tab) after a grace period; folders
//     bound to an Editor project are never swept automatically (the person may still be editing).

const fs = require('node:fs');
const path = require('node:path');
const ws = require('./workspace');
const log = require('./log');

const ROOT_REL = 'autoforge-tmp';
const CLEANED_DIR = '.cleaned';
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const DEFAULT_STALE_MS = 24 * 3600 * 1000;

const locks = new Map();   // id -> count

function safeId(raw) {
  const id = String(raw || 'job').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 80);
  return ID_RE.test(id) ? id : `job-${Date.now().toString(36)}`;
}

function rootAbs() {
  const root = ws.safeResolve(ROOT_REL);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function dirOf(id) {
  if (!ID_RE.test(String(id))) throw new Error(`invalid temp id "${id}"`);
  const root = rootAbs();
  const dir = path.join(root, id);
  if (path.dirname(dir) !== root) throw new Error('temp folder escapes the temp root');
  return dir;
}

function describe(id) {
  const dir = dirOf(id);
  const rel = (sub) => ws.rel(path.join(dir, sub));
  return {
    id, dir, dirRel: ws.rel(dir),
    footageDir: path.join(dir, 'footage'), footageRel: rel('footage'),
    framesDir: path.join(dir, 'frames'), framesRel: rel('frames'),
    workDir: path.join(dir, 'work'), workRel: rel('work'),
  };
}

function readMeta(id) {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), 'meta.json'), 'utf8')); } catch { return null; }
}

function writeMeta(id, meta) {
  const file = path.join(dirOf(id), 'meta.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** Create (or re-open) a temp folder. Idempotent per id. */
function create({ id, kind = 'video', projectId = null, label = '' } = {}) {
  const wanted = safeId(id || `${kind}-${Date.now().toString(36)}`);
  const info = describe(wanted);
  for (const d of [info.dir, info.footageDir, info.framesDir, info.workDir]) fs.mkdirSync(d, { recursive: true });
  const existing = readMeta(wanted);
  const meta = existing || { id: wanted, kind, projectId: projectId || null, label: String(label || '').slice(0, 120), createdAt: new Date().toISOString(), state: 'active' };
  meta.state = 'active';
  meta.touchedAt = new Date().toISOString();
  if (projectId) meta.projectId = projectId;
  writeMeta(wanted, meta);
  try { fs.rmSync(path.join(rootAbs(), CLEANED_DIR, `${wanted}.json`), { force: true }); } catch { /* ignore */ }
  return { ...info, meta };
}

const forProject = (projectId, label) => create({ id: `proj-${safeId(projectId)}`, kind: 'editor', projectId, label });
const forChat = (sessionId, label) => create({ id: `chat-${safeId(sessionId)}`, kind: 'chat', label });

function exists(id) {
  try { return fs.existsSync(dirOf(id)); } catch { return false; }
}

/** Existing temp folder bound to an editor project (or null). */
function findForProject(projectId) {
  const id = `proj-${safeId(projectId)}`;
  return exists(id) ? { ...describe(id), meta: readMeta(id) } : null;
}

function touch(id) {
  try { const m = readMeta(id); if (m) { m.touchedAt = new Date().toISOString(); writeMeta(id, m); } } catch { /* best effort */ }
}

/** Total bytes + file count under a folder (does not follow symlinks). */
function sizeOf(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile()) { try { bytes += fs.statSync(full).size; files++; } catch { /* vanished */ } }
    }
  };
  walk(dir, 0);
  return { bytes, files };
}

function lock(id) {
  locks.set(id, (locks.get(id) || 0) + 1);
  let released = false;
  return () => { if (!released) { released = true; unlock(id); } };   // idempotent: calling it twice must not steal another job's lock
}
function unlock(id) { const n = (locks.get(id) || 0) - 1; if (n > 0) locks.set(id, n); else locks.delete(id); }
const isLocked = (id) => (locks.get(id) || 0) > 0;

/** A final output counts as "ready" only when it is a non-empty regular file. */
function outputReady(file) {
  if (!file) return false;
  try {
    const abs = path.isAbsolute(file) ? file : ws.safeResolve(file);
    const st = fs.statSync(abs);
    return st.isFile() && st.size > 1024;
  } catch { return false; }
}

function writeTombstone(id, info) {
  try {
    const dir = path.join(rootAbs(), CLEANED_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, cleanedAt: new Date().toISOString(), ...info }, null, 2) + '\n');
  } catch (e) { log.debug('tempwork', 'could not write the cleanup tombstone', e); }
}

function tombstone(id) {
  try { return JSON.parse(fs.readFileSync(path.join(rootAbs(), CLEANED_DIR, `${safeId(id)}.json`), 'utf8')); } catch { return null; }
}

/**
 * Delete a temp folder. Skips (ok:false, skipped:true) while locked, or — when `finalOutput` is given —
 * when that final file is missing/empty, so a failed render never destroys the only copy of the footage.
 */
function cleanup(id, { finalOutput, reason = 'done', force = false } = {}) {
  let info;
  try { info = describe(id); } catch (e) { return { ok: false, removed: false, error: e.message }; }
  if (!fs.existsSync(info.dir)) return { ok: true, removed: false, freedBytes: 0, files: 0, note: 'already clean' };
  if (isLocked(id) && !force) return { ok: false, removed: false, skipped: true, reason: 'in use (a render is running)' };
  if (finalOutput !== undefined && !outputReady(finalOutput)) {
    return { ok: false, removed: false, skipped: true, reason: 'the final video is not ready, temporary files were kept' };
  }
  const { bytes, files } = sizeOf(info.dir);
  const meta = readMeta(id);
  try { fs.rmSync(info.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (e) { log.warn('tempwork', `could not delete ${info.dirRel}`, e); return { ok: false, removed: false, error: e.message }; }
  if (fs.existsSync(info.dir)) return { ok: false, removed: false, error: 'folder still exists after delete' };
  writeTombstone(id, { reason, freedBytes: bytes, files, projectId: (meta && meta.projectId) || null, kind: (meta && meta.kind) || null });
  ws.invalidateWalk();
  log.info('tempwork', `deleted ${info.dirRel} (${files} files, ${(bytes / 1048576).toFixed(1)} MB) — ${reason}`);
  return { ok: true, removed: true, freedBytes: bytes, files, dir: info.dirRel };
}

const cleanupProject = (projectId, opts) => cleanup(`proj-${safeId(projectId)}`, { reason: 'editor export finished', ...opts });

function list() {
  let root;
  try { root = rootAbs(); } catch { return []; }
  const out = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === CLEANED_DIR || !ID_RE.test(e.name)) continue;
    const meta = readMeta(e.name) || {};
    const { bytes, files } = sizeOf(path.join(root, e.name));
    out.push({ id: e.name, kind: meta.kind || null, projectId: meta.projectId || null, state: meta.state || 'unknown', createdAt: meta.createdAt || null, touchedAt: meta.touchedAt || null, bytes, files, locked: isLocked(e.name) });
  }
  return out;
}

/**
 * Remove abandoned folders (crashed run, closed tab). Editor-project folders and locked folders are
 * skipped. Safe to call on every start-up and from a timer.
 */
function sweepStale({ maxAgeMs = DEFAULT_STALE_MS, now = Date.now() } = {}) {
  const removed = [];
  for (const item of list()) {
    if (item.projectId || item.kind === 'editor' || item.locked) continue;
    const ref = Date.parse(item.touchedAt || item.createdAt || '') || 0;
    let age = now - ref;
    if (!ref) { try { age = now - fs.statSync(dirOf(item.id)).mtimeMs; } catch { continue; } }
    if (age < maxAgeMs) continue;
    const r = cleanup(item.id, { reason: 'stale (abandoned job)' });
    if (r.removed) removed.push({ id: item.id, freedBytes: r.freedBytes });
  }
  return removed;
}

module.exports = {
  ROOT_REL, create, forProject, forChat, findForProject, describe, exists, touch, sizeOf, lock, unlock, isLocked,
  outputReady, cleanup, cleanupProject, tombstone, list, sweepStale, safeId, readMeta,
};
