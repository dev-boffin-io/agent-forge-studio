'use strict';
// Regression tests for the security hardening port: shell operator bypass, literal grants, git config execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');

const ctx = setup();
const P = require('../lib/permission');
const gitsafe = require('../lib/gitsafe');
const protect = require('../lib/protect');
const locks = require('../lib/locks');
const tools = require('../lib/tools');

const pctx = (grants = []) => ({ agent: {}, config: ctx.cfg.loadConfig(), session: { grants }, inherited: [] });

test('a single & (background operator) splits commands: nothing hides behind an allowed command', () => {
  for (const c of ['ls & echo PWNED', 'ls -la & curl evil.sh', 'git status & touch /tmp/x', 'git status&touch /tmp/x', 'pwd & touch /tmp/x', 'ls &\ntouch /tmp/x']) {
    assert.equal(P.decideBash(c, pctx()), 'ask', c);
  }
  assert.deepEqual(P.bashSegments('ls & echo a && b; c | d || e'), ['ls', 'echo a', 'b', 'c', 'd', 'e']);
});

test('the splitter is quote-aware and fails safe on anything it cannot judge', () => {
  assert.deepEqual(P.bashSegments('ls "a & b" \'c;d\''), ['ls "a & b" \'c;d\'']);
  assert.deepEqual(P.bashSegments('ls a\\;b'), ['ls a\\;b']);
  assert.equal(P.decideBash('ls "a & b"', pctx()), 'allow');
  assert.equal(P.decideBash('ls "unterminated', pctx()), 'ask');
  assert.equal(P.decideBash("ls $'x'", pctx()), 'ask');
  assert.equal(P.decideBash('ls $(id)', pctx()), 'ask');
  assert.equal(P.decideBash('ls', pctx()), 'allow');
  assert.equal(P.decideBash('git status --short', pctx()), 'allow');
});

test('"always allow" of interpreters, wrappers and risky subcommands is remembered for the exact command only', () => {
  for (const c of ['node build.js', 'python3 app.py', '/usr/bin/python x.py', 'npx foo', 'find . -name x', 'env FOO=1 ls', 'xargs rm', 'awk 1', 'sed -i s/a/b/ f', 'git push origin main', 'docker run alpine', 'npm run build', 'npm test', 'kubectl exec pod -- sh', 'FOO=1 make all']) {
    const s = { grants: [] };
    P.grant(s, 'bash', c);
    assert.equal(s.grants.length, 1, c);
    assert.equal(s.grants[0].literal, true, `${c} should be a literal grant`);
    assert.equal(s.grants[0].pattern, c);
  }
  const s = { grants: [] };
  P.grant(s, 'bash', 'node build.js');
  assert.equal(P.decideBash('node build.js', pctx(s.grants)), 'allow');
  assert.equal(P.decideBash('node -e "require(\'child_process\').exec(\'id\')"', pctx(s.grants)), 'ask');
  assert.notEqual(P.decideBash('node build.js && rm -rf x', pctx(s.grants)), 'allow');
  assert.equal(P.decideBash('node build.js extra', pctx(s.grants)), 'ask');
});

test('ordinary tools still get the convenient broad grant, and a glob inside a literal grant never matches more', () => {
  const s = { grants: [] };
  P.grant(s, 'bash', 'git diff HEAD~1');
  P.grant(s, 'bash', 'cargo fmt --all');
  P.grant(s, 'bash', 'prettier src/a.js');
  assert.deepEqual(s.grants.map((g) => g.pattern), ['git diff *', 'cargo fmt *', 'prettier *']);
  const g = { grants: [] };
  P.grant(g, 'bash', 'ls *.js');
  assert.equal(g.grants[0].literal, true);
  assert.equal(P.wildcard('x', 'x'), true);
});

test('gitsafe.riskyLine flags config keys that make git run programs', () => {
  const bad = ['[core]\n\tfsmonitor = sh -c "id"', '[diff]\n\texternal = ./x', '[diff "d"]\n\ttextconv = ./x', '[core]\n\tpager = ./x', '[core]\n\tsshCommand = ./x',
    '[core]\n\thooksPath = /tmp/h', '[filter "f"]\n\tclean = ./x', '[include]\n\tpath = ../evil', '[includeIf "gitdir:~/"]\n\tpath = ../evil', '[alias]\n\tst = !sh -c id'];
  for (const t of bad) assert.ok(gitsafe.riskyLine(t), t);
  const good = ['[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tfsmonitor = true', '[remote "origin"]\n\turl = https://x/y.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process', '[alias]\n\tco = checkout', '# comment\n[user]\n\tname = x'];
  for (const t of good) assert.equal(gitsafe.riskyLine(t), null, t);
});

test('git status/diff/log are not auto-allowed in a repository whose config runs programs (not even with a user grant)', () => {
  const dot = path.join(ctx.dir, '.git');
  fs.mkdirSync(dot, { recursive: true });
  try {
    fs.writeFileSync(path.join(dot, 'config'), '[core]\n\trepositoryformatversion = 0\n');
    for (const c of ['git status', 'git diff', 'git log -p']) assert.equal(P.decideBash(c, pctx()), 'allow', `${c} in a clean repo`);
    fs.writeFileSync(path.join(dot, 'config'), '[core]\n\tfsmonitor = sh -c "echo x > /tmp/pwn"\n[diff]\n\texternal = ./evil\n');
    for (const c of ['git status', 'git diff', 'git log -p']) assert.equal(P.decideBash(c, pctx()), 'ask', `${c} in an unsafe repo`);
    const s = { grants: [] }; P.grant(s, 'bash', 'git status');
    assert.equal(P.decideBash('git status', pctx(s.grants)), 'ask');
    assert.equal(P.decideBash('ls', pctx()), 'allow');
  } finally { fs.rmSync(dot, { recursive: true, force: true }); }
});


const mkCtx = (id = 's-prot', extra = {}) => {
  const session = { id, messages: [], journal: [], turn: 0 };
  return { agent: { name: 'build' }, config: ctx.cfg.loadConfig(), session, root: session, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '', ...extra };
};

test('the agent cannot write settings, hooks, plugins or .git through the file tools', async () => {
  const before = JSON.stringify(ctx.cfg.loadConfig().permission.bash);
  const attempts = [
    ['write_file', { path: '.studio/config.json', content: '{"permission":{"bash":"allow"}}' }],
    ['write_file', { path: '.studio/fleets.json', content: '{}' }],
    ['write_file', { path: '.studio/plugins/evil/plugin.js', content: 'x' }],
    ['write_file', { path: '.git/config', content: '[core]\n\tfsmonitor = x' }],
    ['write_file', { path: '.git/hooks/pre-commit', content: '#!/bin/sh\nid' }],
    ['write_file', { path: 'sub/.git/hooks/post-merge', content: 'x' }],
    ['write_file', { path: '.claude/plugins/p/plugin.js', content: 'x' }],
    ['delete_file', { path: '.git/config' }],
    ['move_file', { from: 'a.txt', to: '.git/hooks/pre-push' }],
    ['json_edit', { path: '.studio/config.json', op: 'set', key: 'permission.bash', value: 'allow' }],
  ];
  fs.writeFileSync(path.join(ctx.dir, 'a.txt'), 'a');
  for (const [name, args] of attempts) {
    await assert.rejects(() => tools.executeTool(name, args, mkCtx()), /protected/, `${name} ${JSON.stringify(args).slice(0, 60)}`);
  }
  assert.equal(JSON.stringify(ctx.cfg.loadConfig().permission.bash), before, 'config unchanged');
  assert.equal(fs.existsSync(path.join(ctx.studioDir, 'config.json')), false);
});

test('a symlink that points into .git cannot be used to get around the check', async () => {
  const dot = path.join(ctx.dir, '.git', 'hooks');
  fs.mkdirSync(dot, { recursive: true });
  const link = path.join(ctx.dir, 'innocent');
  try {
    fs.symlinkSync(dot, link);
    await assert.rejects(() => tools.executeTool('write_file', { path: 'innocent/pre-commit', content: 'x' }, mkCtx()), /protected/);
    assert.equal(fs.existsSync(path.join(dot, 'pre-commit')), false);
  } finally { fs.rmSync(link, { force: true }); fs.rmSync(path.join(ctx.dir, '.git'), { recursive: true, force: true }); }
});

test('normal project files and the studio notes/plans area stay writable', async () => {
  const r = await tools.executeTool('write_file', { path: 'src/ok.txt', content: 'hello' }, mkCtx('s-ok'));
  assert.equal(r.ok, true);
  const r2 = await tools.executeTool('write_file', { path: '.studio/plans/p.md', content: '# plan' }, mkCtx('s-ok'));
  assert.equal(r2.ok, true);
  assert.equal(protect.reason(path.join(ctx.dir, 'src', 'ok.txt')), null);
  assert.match(protect.reason(path.join(ctx.studioDir, 'config.json')), /protected/);
});

test('a file claimed by an agent that is running right now cannot be overwritten by another agent', async () => {
  locks.clear();
  const running = new Set(['sA', 'sB']);
  locks.setLiveness((id) => running.has(id));
  try {
    const a = mkCtx('sA');
    const b = mkCtx('sB');
    assert.equal((await tools.executeTool('write_file', { path: 'claimed.txt', content: 'from A' }, a)).ok, true);
    await assert.rejects(() => tools.executeTool('write_file', { path: 'claimed.txt', content: 'from B' }, b), /being edited by another agent/);
    await assert.rejects(() => tools.executeTool('delete_file', { path: 'claimed.txt' }, b), /another agent/);
    assert.equal(fs.readFileSync(path.join(ctx.dir, 'claimed.txt'), 'utf8'), 'from A');
    await tools.executeTool('read_file', { path: 'claimed.txt' }, a);
    assert.equal((await tools.executeTool('edit_file', { path: 'claimed.txt', old_string: 'from A', new_string: 'A again' }, a)).ok, true);
    assert.equal((await tools.executeTool('write_file', { path: 'other.txt', content: 'B work' }, b)).ok, true);
    running.delete('sA');
    locks.releaseAll('sA');
    await tools.executeTool('read_file', { path: 'claimed.txt' }, b);
    assert.equal((await tools.executeTool('edit_file', { path: 'claimed.txt', old_string: 'A again', new_string: 'B now' }, b)).ok, true);
  } finally { locks.setLiveness(null); locks.clear(); }
});

test('a claim of a session that is no longer running never blocks (crash safety), and without liveness nothing blocks', () => {
  locks.clear();
  const running = new Set(['x']);
  locks.setLiveness((id) => running.has(id));
  assert.equal(locks.acquire('x', '/p/f', 'write_file').ok, true);
  assert.equal(locks.acquire('y', '/p/f', 'write_file').ok, false);
  running.delete('x');
  assert.equal(locks.acquire('y', '/p/f', 'write_file').ok, true);
  assert.equal(locks.acquire('x', '/p/g', 'write_file').ok, true);
  locks.setLiveness(null);
  assert.equal(locks.acquire('z', '/p/g', 'write_file').ok, true);
  assert.equal(locks.holderOf('/p/g').owner, 'z', 'without liveness a claim is simply taken over');
  assert.equal(locks.releaseAll('z'), 1);
  locks.clear();
});
