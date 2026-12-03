'use strict';

// Asset import for the editor: copy workspace files into a project's private assets folder or the
// shared library under assets/library. The source must already be inside the workspace; destinations
// are generated inside the workspace and never overwrite silently unless the caller asks for it.

const fs = require('node:fs');
const path = require('node:path');
const ws = require('./workspace');
const project = require('./project');

const LIBRARY_DIR = 'assets/library';
const VIDEO = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v', '.ogv']);
const AUDIO = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);

class AssetError extends Error {
  constructor(message, { status = 400, code = 'invalid' } = {}) {
    super(message);
    this.name = 'AssetError';
    this.status = status;
    this.code = code;
  }
}

function kindOf(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (VIDEO.has(ext)) return 'video';
  if (AUDIO.has(ext)) return 'audio';
  if (IMAGE.has(ext)) return 'image';
  return 'file';
}

function safeName(value) {
  let name = path.basename(String(value == null ? '' : value).replace(/\\/g, '/'));
  name = name.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim();
  if (!name || name === '.' || name === '..') name = 'asset';
  return name.slice(-180);
}

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || 'asset';
  let candidate = path.join(dir, name);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${stem}-${n}${ext}`);
  return candidate;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function targetDir({ projectId } = {}) {
  if (projectId) {
    project.get(projectId);
    return ensureDir(project.projectFiles(projectId).assets);
  }
  return ensureDir(ws.safeResolve(LIBRARY_DIR));
}

function listAssets({ projectId } = {}) {
  const base = targetDir({ projectId });
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      out.push({
        file: ws.rel(full),
        name: entry.name,
        kind: kindOf(entry.name),
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        projectId: projectId || null,
        library: !projectId,
      });
    }
  };
  walk(base, 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function importAsset({ projectId, source, as, overwrite = false } = {}) {
  if (!source) throw new AssetError('source is required');
  let src;
  try { src = ws.safeResolve(String(source)); } catch (e) { throw new AssetError(`source rejected: ${e.message}`); }
  let stat;
  try { stat = fs.statSync(src); } catch { throw new AssetError(`source not found: ${source}`, { status: 404, code: 'not_found' }); }
  if (!stat.isFile()) throw new AssetError('source must be a file');

  const dir = targetDir({ projectId });
  const name = safeName(as || path.basename(src));
  let dest = path.join(dir, name);
  if (path.resolve(dest) === path.resolve(src)) {
    return { file: ws.rel(src), name, kind: kindOf(name), size: stat.size, copied: false, library: !projectId };
  }
  if (fs.existsSync(dest) && !overwrite) dest = uniquePath(dir, name);
  const part = path.join(dir, `.${path.basename(dest)}.${process.pid}.${Date.now()}.part`);
  try {
    fs.copyFileSync(src, part);
    fs.renameSync(part, dest);
  } finally {
    try { fs.unlinkSync(part); } catch { /* already renamed */ }
  }
  const final = fs.statSync(dest);
  return {
    file: ws.rel(dest),
    name: path.basename(dest),
    kind: kindOf(dest),
    size: final.size,
    copied: true,
    library: !projectId,
    projectId: projectId || null,
  };
}

module.exports = { AssetError, LIBRARY_DIR, kindOf, listAssets, importAsset, safeName };
