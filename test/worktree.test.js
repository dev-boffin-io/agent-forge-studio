'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setup } = require('./helpers');

const ctx = setup();
const cfg = require('../lib/config');
const worktree = require('../lib/worktree');

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return String(r.stdout || '').trim();
}

test('worktree: creates and removes detached worktree for git repo', async () => {
  const repo = path.join(ctx.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(['init'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git(['add', 'a.txt'], repo);
  git(['commit', '-m', 'init'], repo);

  cfg.setWorkDir(repo);
  const wt = await worktree.ensureWorktree('ses_testworktree1');
  assert.equal(wt.ok, true);
  assert.ok(fs.existsSync(wt.path));
  assert.equal(fs.readFileSync(path.join(wt.path, 'a.txt'), 'utf8'), 'hello\n');

  const listed = await worktree.listWorktrees({ baseDir: repo });
  assert.ok(listed.some((x) => path.resolve(x.path) === path.resolve(wt.path)));

  const rm = await worktree.removeWorktree('ses_testworktree1', { baseDir: repo });
  assert.equal(rm.ok, true);
  assert.equal(fs.existsSync(wt.path), false);
});

test('worktree: non-git dir returns clean error', async () => {
  const dir = path.join(ctx.dir, 'plain');
  fs.mkdirSync(dir, { recursive: true });
  cfg.setWorkDir(dir);
  const wt = await worktree.ensureWorktree('ses_plain1');
  assert.equal(wt.ok, false);
  assert.match(String(wt.reason), /not a git repository/i);
});
