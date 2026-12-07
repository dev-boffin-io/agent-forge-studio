'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);

const { getWorkDir, getBaseWorkDir, studioDir } = require('./config');
const log = require('./log');

const safe = (s) => String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'agent';

async function git(args, cwd) {
  try {
    const { stdout } = await execFileP('git', args, { cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return { ok: true, stdout: String(stdout || '').trim() };
  } catch (e) {
    return { ok: false, error: String(e && e.stderr ? e.stderr : e && e.message ? e.message : e).trim() };
  }
}

async function isGitRepo(dir) {
  const r = await git(['rev-parse', '--is-inside-work-tree'], dir);
  return r.ok && r.stdout === 'true';
}

function worktreesRoot() { return path.join(studioDir(), 'worktrees'); }
function worktreePathFor(sessionId) { return path.join(worktreesRoot(), safe(sessionId)); }

async function ensureWorktree(sessionId, { baseDir = (getBaseWorkDir ? getBaseWorkDir() : getWorkDir()) } = {}) {
  if (!await isGitRepo(baseDir)) return { ok: false, reason: 'not a git repository' };
  const dir = worktreePathFor(sessionId);
  await fsp.mkdir(worktreesRoot(), { recursive: true });
  if (fs.existsSync(dir)) {
    const probe = await git(['rev-parse', '--is-inside-work-tree'], dir);
    if (probe.ok) return { ok: true, path: dir, reused: true };
  }
  // Create detached worktree at current HEAD to isolate agent edits without touching main checkout.
  const head = await git(['rev-parse', 'HEAD'], baseDir);
  if (!head.ok) return { ok: false, reason: head.error || 'cannot resolve HEAD' };
  // If path exists but is broken, remove it best-effort.
  if (fs.existsSync(dir)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  const add = await git(['worktree', 'add', '--detach', dir, head.stdout], baseDir);
  if (!add.ok) return { ok: false, reason: add.error || 'git worktree add failed' };
  return { ok: true, path: dir, created: true };
}

async function removeWorktree(sessionId, { baseDir = (getBaseWorkDir ? getBaseWorkDir() : getWorkDir()) } = {}) {
  const dir = worktreePathFor(sessionId);
  if (!fs.existsSync(dir)) return { ok: true, removed: false };
  const rm = await git(['worktree', 'remove', '--force', dir], baseDir);
  if (!rm.ok) {
    // fallback: manual cleanup then prune
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await git(['worktree', 'prune'], baseDir);
  } else {
    await git(['worktree', 'prune'], baseDir);
  }
  return { ok: true, removed: true };
}

async function listWorktrees({ baseDir = (getBaseWorkDir ? getBaseWorkDir() : getWorkDir()) } = {}) {
  const r = await git(['worktree', 'list', '--porcelain'], baseDir);
  if (!r.ok) return [];
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) { if (cur) out.push(cur); cur = { path: line.slice(9).trim() }; }
    else if (line.startsWith('branch ') && cur) cur.branch = line.slice(7).trim();
    else if (line === 'detached' && cur) cur.detached = true;
  }
  if (cur) out.push(cur);
  return out;
}

module.exports = { ensureWorktree, removeWorktree, listWorktrees, worktreePathFor, isGitRepo };
