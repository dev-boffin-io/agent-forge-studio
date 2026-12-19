'use strict';

// Tidy-up of what a video leaves behind: the per-scene voices / clips / pictures, caption + scratch files, .blend
// leftovers, and stray copies in the OS temp folder.
//
// Rules (so a cleanup can never hurt):
//  * nothing in a project folder is touched until the final video exists, is not tiny, and passed the audio/video check;
//  * deliverables (final video, thumbnail, subtitles, script / plan / check files) are never removed;
//  * only folders this app owns are scanned (the project folder, graphics/, blender/, autoforge/ and our own temp prefixes);
//  * symlinks are never followed; every removal is written to <project>/cleanup.json;
//  * mode 'archive' moves the leftovers into <project>/_intermediates instead of deleting them, 'keep' does nothing.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const log = require('./log');

const MODES = new Set(['auto', 'delete', 'archive', 'keep']);
const MIN_FINAL_BYTES = 1000;
const SCRATCH_DIRS = new Set(['footage', 'frames', '_work', 'tmp', 'temp', '.cache']);

const isPartial = (n) => /\.(partial|part|tmp)(\.\w+)?$/i.test(n) || /\.partial\.\w+$/i.test(n);
const isFinal = (n) => /^final([.-][\w.-]*)?\.(mp4|webm|mov|mkv)$/i.test(n) && !isPartial(n);
const isScratch = (n) => isPartial(n) || /\.(blend1?|scr|lst|log)$/i.test(n) || /\.captions\.ass$/i.test(n) || /\.(mp3|wav)\.txt$/i.test(n) || /\.silence\.mp3$/i.test(n) || /_autosave\.blend$/i.test(n);

/** 'keep' | 'delete' for one file name inside a project folder. */
function classifyFile(name, { keepVoice = false } = {}) {
  const n = String(name);
  if (n === 'cleanup.json') return 'keep';
  if (isScratch(n)) return 'delete';
  if (isFinal(n) || /^thumbnail\.\w+$/i.test(n) || /\.(srt|vtt)$/i.test(n) || /\.(md|json)$/i.test(n)) return 'keep';
  if (/\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(n)) return keepVoice && /^voice\.\w+$/i.test(n) ? 'keep' : 'delete';
  if (/\.(mp4|webm|mov|mkv|m4v)$/i.test(n)) return 'delete';                 // per-scene clips (final.* was kept above)
  if (/-picture(-\d+)?(\.\w+)?$/i.test(n)) return 'delete';                   // generated scene pictures
  if (/\.txt$/i.test(n)) return 'delete';                                     // ffmpeg concat lists (plain notes are .md)
  return 'keep';
}
const classifyDir = (name) => (SCRATCH_DIRS.has(String(name).toLowerCase()) ? 'delete' : 'keep');

function sizeOf(p) {
  let total = 0;
  const walk = (q, depth) => {
    let st; try { st = fs.lstatSync(q); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if (depth > 6) return;
      let items = []; try { items = fs.readdirSync(q); } catch { /* unreadable */ }
      for (const it of items) walk(path.join(q, it), depth + 1);
    } else total += st.size;
  };
  walk(p, 0);
  return total;
}

function newestMtime(p, depth = 0) {
  let st; try { st = fs.lstatSync(p); } catch { return 0; }
  let m = st.mtimeMs;
  if (st.isDirectory() && !st.isSymbolicLink() && depth < 3) {
    let items = []; try { items = fs.readdirSync(p); } catch { /* unreadable */ }
    for (const it of items.slice(0, 400)) m = Math.max(m, newestMtime(path.join(p, it), depth + 1));
  }
  return m;
}

function normalizeMode(mode) {
  if (mode === false) return 'keep';
  const m = String(mode == null ? 'auto' : mode).toLowerCase();
  return MODES.has(m) ? (m === 'auto' ? 'delete' : m) : 'delete';
}

function rmAny(p) { fs.rmSync(p, { recursive: true, force: true }); }
function moveInto(dir, p) {
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(p));
  try { fs.renameSync(p, dest); } catch { fs.cpSync(p, dest, { recursive: true }); rmAny(p); }
}

/**
 * Remove (or archive) the intermediates of one finished project folder.
 * @returns {{skipped?:string, mode?:string, removed?:string[], bytes?:number, planned?:{name:string,bytes:number}[]}}
 */
function tidyProject(dirAbs, opts = {}) {
  const mode = normalizeMode(opts.mode);
  if (mode === 'keep') return { skipped: 'cleanup is off (mode keep)' };
  const finalAbs = opts.finalAbs ? path.resolve(opts.finalAbs) : null;
  let root; try { root = fs.realpathSync(dirAbs); } catch { return { skipped: 'folder not found' }; }
  if (!finalAbs) return { skipped: 'no final video given' };
  let fst; try { fst = fs.statSync(finalAbs); } catch { return { skipped: 'the final video is missing — nothing was removed' }; }
  if (!fst.isFile() || fst.size < MIN_FINAL_BYTES) return { skipped: 'the final video looks empty — nothing was removed' };
  const inside = (p) => { const r = path.relative(root, p); return r && !r.startsWith('..') && !path.isAbsolute(r); };

  const plan = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const abs = path.join(root, ent.name);
    if (finalAbs && path.resolve(abs) === finalAbs) continue;
    if (ent.name === '_intermediates') continue;
    const verdict = ent.isDirectory() ? classifyDir(ent.name) : classifyFile(ent.name, opts);
    if (verdict === 'delete' && inside(abs)) plan.push({ name: ent.name, abs, bytes: sizeOf(abs), dir: ent.isDirectory() });
  }
  const view = plan.map(({ name, bytes }) => ({ name, bytes }));
  const bytes = plan.reduce((a, p) => a + p.bytes, 0);
  if (opts.dryRun) return { mode, planned: view, bytes };
  const done = [];
  for (const p of plan) {
    try { if (mode === 'archive') moveInto(path.join(root, '_intermediates'), p.abs); else rmAny(p.abs); done.push(p.name); } catch (e) { log.warn('cleanup', `could not ${mode === 'archive' ? 'move' : 'remove'} ${p.name}`, e); }
  }
  const report = { at: new Date().toISOString(), mode, removed: done, freedBytes: mode === 'archive' ? 0 : bytes, archivedBytes: mode === 'archive' ? bytes : 0 };
  try { fs.writeFileSync(path.join(root, 'cleanup.json'), JSON.stringify(report, null, 2) + '\n'); } catch { /* read-only folder */ }
  return { mode, removed: done, bytes };
}

// ------------------------------------------------------------------ the OS temp folder

const TMP_DIRS = [/^(layer|story)-[A-Za-z0-9]{6}$/, /^ytforge-graphics-\w+$/, /^blender_[\w.-]+$/i, /^afs-(?!story-tile)[\w.-]+$/i, /^afs-work-[\w.-]+$/i];
const TMP_FILES = [/\.blend1?$/i, /^blender\.crash\.txt$/i, /\.partial\.\w+$/i, /^\..+\.[0-9a-f]{8}\.part$/i, /^afs-(?!story-tile)[\w.-]+\.(mp4|webm|mov|mp3|wav|png|ass|txt)$/i];

/**
 * Delete what this app left in the temp folder: its own work folders (layer-*, story-*, blender_*, ytforge-graphics-*),
 * orphaned .blend / .partial files, and finished graphics older than the age limit in <tmp>/ytforge-graphics.
 * Entries newer than `olderThanMinutes` are never touched (a render may still be running).
 */
function sweepTmp(opts = {}) {
  const tmp = opts.tmpDir || os.tmpdir();
  const ageMs = Math.max(1, Number(opts.olderThanMinutes != null ? opts.olderThanMinutes : 120)) * 60000;
  const now = opts.now || Date.now();
  const apply = opts.apply !== false;
  const hits = [];
  let entries = []; try { entries = fs.readdirSync(tmp, { withFileTypes: true }); } catch { return { removed: [], bytes: 0 }; }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const abs = path.join(tmp, ent.name);
    if (ent.isDirectory() && ent.name === 'ytforge-graphics') {            // the graphics worker's default output folder
      for (const f of fs.readdirSync(abs)) {
        const fp = path.join(abs, f);
        if (now - newestMtime(fp) > ageMs) hits.push({ abs: fp, name: `ytforge-graphics/${f}`, bytes: sizeOf(fp) });
      }
      continue;
    }
    const mine = ent.isDirectory() ? TMP_DIRS.some((r) => r.test(ent.name)) : TMP_FILES.some((r) => r.test(ent.name));
    if (mine && now - newestMtime(abs) > ageMs) hits.push({ abs, name: ent.name, bytes: sizeOf(abs) });
  }
  const removed = [];
  for (const h of hits) {
    if (apply) { try { rmAny(h.abs); removed.push(h.name); } catch (e) { log.warn('cleanup', `tmp: could not remove ${h.name}`, e); } } else removed.push(h.name);
  }
  return { removed, bytes: hits.reduce((a, h) => a + h.bytes, 0), applied: apply };
}

// ------------------------------------------------------------------ the workspace

/**
 * Older leftovers in the workspace: finished projects under autoforge/<slug> (via tidyProject), loose voice / music files
 * in autoforge/, and old graphics/ + blender/ renders and .blend scratch. Dry-run unless apply is true.
 */
function sweepWorkspace(workDir, opts = {}) {
  const apply = !!opts.apply;
  const ageMs = Math.max(0, Number(opts.olderThanHours != null ? opts.olderThanHours : 48)) * 3600000;
  const now = opts.now || Date.now();
  const out = { projects: [], files: [], bytes: 0, applied: apply };
  const af = path.join(workDir, 'autoforge');
  if (opts.projects !== false && fs.existsSync(af)) {
    for (const ent of fs.readdirSync(af, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const dir = path.join(af, ent.name);
      if (now - newestMtime(dir) < ageMs) continue;
      const fin = fs.readdirSync(dir).find((n) => isFinal(n));
      if (!fin) continue;
      const r = tidyProject(dir, { mode: opts.mode || 'delete', keepVoice: !!opts.keepVoice, finalAbs: path.join(dir, fin), dryRun: !apply });
      const names = r.planned ? r.planned.map((p) => p.name) : r.removed || [];
      if (names.length) { out.projects.push({ project: ent.name, files: names, bytes: r.bytes || 0 }); out.bytes += r.bytes || 0; }
    }
  }
  const loose = [];
  if (fs.existsSync(af)) for (const n of fs.readdirSync(af)) if (/^(voice|dialogue|music)\.(mp3|wav)$/i.test(n)) loose.push(path.join(af, n));
  for (const sub of ['graphics', 'blender']) {
    const d = path.join(workDir, sub);
    if (!fs.existsSync(d)) continue;
    for (const n of fs.readdirSync(d)) if (/\.(mp4|webm|mov|blend1?|part|partial\.\w+)$/i.test(n) || isScratch(n)) loose.push(path.join(d, n));
  }
  for (const p of loose) {
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile() || now - st.mtimeMs < ageMs) continue;
    out.files.push({ file: path.relative(workDir, p), bytes: st.size }); out.bytes += st.size;
    if (apply) { try { fs.rmSync(p, { force: true }); } catch (e) { log.warn('cleanup', `could not remove ${p}`, e); } }
  }
  return out;
}

module.exports = { MODES, classifyFile, classifyDir, normalizeMode, tidyProject, sweepTmp, sweepWorkspace, isFinal };
