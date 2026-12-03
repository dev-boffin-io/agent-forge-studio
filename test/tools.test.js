'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const os = require("node:os");

const ctx = setup();
const tools = require('../lib/tools');
const P = require('../lib/permission');
const agents = require('../lib/agents');

const names = (defs) => defs.map((d) => d.function.name);
const fs = require('node:fs');
const path = require('node:path');
const ws = require('../lib/workspace');
const mkCtx = (messages = [], extra = {}) => ({ agent: { name: 'build' }, config: ctx.cfg.loadConfig(), session: { id: 'loop', messages, journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '', ...extra });
const callMsg = (id, name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id, function: { name, arguments: args } }] });
const errMsg = (id, name) => ({ role: 'tool', tool_name: name, tool_call_id: id, content: JSON.stringify({ error: 'boom' }) });

test('toolDefsFor: the build agent sees the core toolset', () => {
  const defs = names(tools.toolDefsFor(agents.getAgent('build'), ctx.cfg.loadConfig(), { isChild: false }));
  for (const t of ['list_files', 'glob', 'grep', 'read_file', 'write_file', 'edit_file', 'delete_file', 'bash', 'todo_write', 'task', 'webfetch', 'websearch', 'http_request', 'question']) {
    assert.ok(defs.includes(t), `build should see ${t}`);
  }
});

test('toolDefsFor: denied tools are hidden from the model', () => {
  const custom = { name: 'locked', permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', websearch: 'deny', http_request: 'deny' } };
  const defs = names(tools.toolDefsFor(custom, ctx.cfg.loadConfig(), { isChild: false }));
  for (const t of ['write_file', 'edit_file', 'delete_file', 'bash', 'webfetch', 'websearch', 'http_request']) {
    assert.ok(!defs.includes(t), `locked should not see ${t}`);
  }
  assert.ok(defs.includes('read_file'));
});

test('toolDefsFor: subagents lose primary-only / self-delegation tools', () => {
  const defs = names(tools.toolDefsFor(agents.getAgent('explore'), ctx.cfg.loadConfig(), { isChild: true }));
  assert.ok(!defs.includes('question'));
  assert.ok(!defs.includes('task'));
  assert.ok(!defs.includes('plan_exit'));
  assert.ok(!defs.includes('write_file'));  // explore denies edits
  assert.ok(defs.includes('read_file'));
});

test('plan_exit is only offered to the plan agent', () => {
  const build = names(tools.toolDefsFor(agents.getAgent('build'), ctx.cfg.loadConfig(), { isChild: false }));
  const plan = names(tools.toolDefsFor(agents.getAgent('plan'), ctx.cfg.loadConfig(), { isChild: false }));
  assert.ok(!build.includes('plan_exit'));
  assert.ok(plan.includes('plan_exit'));
});

test('plan agent permissions: read-only except the plans folder', () => {
  const plan = agents.getAgent('plan');
  const into = (permission, pattern, config = ctx.cfg.loadConfig()) =>
    P.decide(permission, pattern, { agent: plan, config, session: { grants: {} }, inherited: [] });

  assert.equal(into('edit', 'src/index.js'), 'deny');
  assert.equal(into('edit', '.studio/plans/design.md'), 'allow');
  assert.equal(into('bash', 'ls -la'), 'allow');
  assert.equal(into('bash', 'git status'), 'allow');
  assert.equal(into('bash', 'rm -rf build'), 'deny');
  assert.equal(into('bash', 'npm install'), 'deny');
  assert.equal(into('task', 'general'), 'deny');
});

test('every tool definition is well-formed', () => {
  for (const [name, d] of Object.entries(tools.TOOLS)) {
    assert.equal(d.type, 'function');
    assert.equal(d.function.name, name);
    assert.equal(d.function.parameters.type, 'object');
    assert.ok(typeof d.function.description === 'string' && d.function.description.length > 0);
    for (const req of d.function.parameters.required || []) {
      assert.ok(d.function.parameters.properties[req], `${name}: required "${req}" missing from properties`);
    }
  }
});

test('move_file: rename/move with journal and overwrite guard', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const journal = require('../lib/journal');
  const tools = require('../lib/tools');
  const cfg = ctx.cfg;
  const wd = cfg.getWorkDir();
  fs.writeFileSync(path.join(wd, 'a.txt'), 'hello');
  const session = { id: 's1', messages: [{ role: 'user', content: 'x', turn: 1 }], journal: [], turn: 1 };
  const root = session;
  await tools.executeTool('move_file', { from: 'a.txt', to: 'sub/b.txt' }, { agent: { name: 'build' }, config: cfg.loadConfig(), session, root, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  assert.equal(fs.existsSync(path.join(wd, 'a.txt')), false);
  assert.equal(fs.readFileSync(path.join(wd, 'sub/b.txt'), 'utf8'), 'hello');
  fs.writeFileSync(path.join(wd, 'sub/c.txt'), 'x');
  await assert.rejects(() => tools.executeTool('move_file', { from: 'sub/b.txt', to: 'sub/c.txt' }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's2', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' }), /overwrite/);
});

test('read_file paths array and one failure does not hide others', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tools = require('../lib/tools');
  const cfg = ctx.cfg;
  const wd = cfg.getWorkDir();
  fs.writeFileSync(path.join(wd, 'x.txt'), 'hi');
  const res = await tools.executeTool('read_file', { paths: ['x.txt', 'missing.txt'] }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  assert.ok(Array.isArray(res.files));
  assert.equal(res.files[0].path, 'x.txt');
  assert.ok(res.files[1].error);
});

test('multi_edit all-or-nothing and journaled', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tools = require('../lib/tools');
  const cfg = ctx.cfg;
  const wd = cfg.getWorkDir();
  fs.writeFileSync(path.join(wd, 'm.txt'), 'a\nb\nc\n');
  const session = { id: 's1', messages: [{ role: 'user', content: 'x', turn: 1 }], journal: [], turn: 1 };
  await tools.executeTool('multi_edit', { path: 'm.txt', edits: [{ old_string: 'a', new_string: 'A' }, { old_string: 'c', new_string: 'C' }] }, { agent: { name: 'build' }, config: cfg.loadConfig(), session, root: session, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  assert.equal(fs.readFileSync(path.join(wd, 'm.txt'), 'utf8'), 'A\nb\nC\n');
  const journal = require('../lib/journal');
  const r = await journal.undo(session);
  assert.equal(fs.readFileSync(path.join(wd, 'm.txt'), 'utf8'), 'a\nb\nc\n');
  await journal.redo(session);
  assert.equal(fs.readFileSync(path.join(wd, 'm.txt'), 'utf8'), 'A\nb\nC\n');
});

test('multi_edit fails mid-sequence and file unchanged', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tools = require('../lib/tools');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofs-m2-' + Date.now()));
  const prev = process.env.OLLAMA_STUDIO_HOME;
  process.env.OLLAMA_STUDIO_HOME = tmp;
  const cfg = require('../lib/config');
  cfg._cache = null;
  try {
    const wd = cfg.getWorkDir();
    fs.writeFileSync(path.join(wd, 'm2.txt'), 'x\ny\n');
    await assert.rejects(() => tools.executeTool('multi_edit', { path: 'm2.txt', edits: [{ old_string: 'x', new_string: 'X' }, { old_string: 'MISSING', new_string: 'z' }] }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' }), /multi_edit failed/);
    assert.equal(fs.readFileSync(path.join(wd, 'm2.txt'), 'utf8'), 'x\ny\n');
  } finally {
    process.env.OLLAMA_STUDIO_HOME = prev;
    cfg._cache = null;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('edit_file dry_run does not change file and reports match', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tools = require('../lib/tools');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofs-d-' + Date.now()));
  const prev = process.env.OLLAMA_STUDIO_HOME;
  process.env.OLLAMA_STUDIO_HOME = tmp;
  const cfg = require('../lib/config');
  cfg._cache = null;
  try {
    const wd = cfg.getWorkDir();
    fs.writeFileSync(path.join(wd, 'd.txt'), 'hello world\n');
    const res = await tools.executeTool('edit_file', { path: 'd.txt', old_string: 'world', new_string: 'there', dry_run: true }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
    assert.equal(res.dry_run, true);
    assert.equal(fs.readFileSync(path.join(wd, 'd.txt'), 'utf8'), 'hello world\n');
  } finally {
    process.env.OLLAMA_STUDIO_HOME = prev;
    cfg._cache = null;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('json_edit get/set/delete with indentation and arrays', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const tools = require('../lib/tools');
  const cfg = ctx.cfg;
  const wd = cfg.getWorkDir();
  fs.writeFileSync(path.join(wd, 'c.json'), '{\n  "a": 1,\n  "arr": [0]\n}\n');
  const g = await tools.executeTool('json_edit', { path: 'c.json', op: 'get', key: 'a' }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  assert.equal(g.value, 1);
  await tools.executeTool('json_edit', { path: 'c.json', op: 'set', key: 'providers.0.apiKeyEnv', value: '"X"' }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 1 }, root: { journal: [], turn: 1 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  const j = JSON.parse(fs.readFileSync(path.join(wd, 'c.json'), 'utf8'));
  assert.equal(j.providers[0].apiKeyEnv, 'X');
  await tools.executeTool('json_edit', { path: 'c.json', op: 'delete', key: 'arr' }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 1 }, root: { journal: [], turn: 1 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(wd, 'c.json'), 'utf8')).arr, undefined);
  await assert.rejects(() => tools.executeTool('json_edit', { path: 'c.json', op: 'get', key: 'missing' }, { agent: { name: 'build' }, config: cfg.loadConfig(), session: { id: 's1', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' }), /does not exist/);
});

test('doom loop: identical input 5x in a row is refused even if the user granted everything', async () => {
  const args = { command: 'echo hi' };
  const msgs = [];
  for (let i = 1; i <= 5; i++) { msgs.push(callMsg('c' + i, 'bash', args)); if (i < 5) msgs.push(errMsg('c' + i, 'bash')); }
  await assert.rejects(() => tools.executeTool('bash', args, mkCtx(msgs, { askPermission: async () => 'always' })), /LOOP DETECTED/);
});

test('doom loop: same tool failing 3x with DIFFERENT inputs is refused with recovery steps', async () => {
  const msgs = [];
  for (let i = 1; i <= 3; i++) { msgs.push(callMsg('e' + i, 'edit_file', { path: 'x.js', old_string: 'v' + i, new_string: 'n' })); msgs.push(errMsg('e' + i, 'edit_file')); }
  msgs.push(callMsg('e4', 'edit_file', { path: 'x.js', old_string: 'v4', new_string: 'n' }));
  await assert.rejects(() => tools.executeTool('edit_file', { path: 'x.js', old_string: 'v4', new_string: 'n' }, mkCtx(msgs)), /has failed 3 times[\s\S]*read_file[\s\S]*start_line/);
});

test('doom loop: an intervening read_file resets the failure streak', async () => {
  const msgs = [];
  for (let i = 1; i <= 3; i++) { msgs.push(callMsg('e' + i, 'edit_file', { path: 'nope.js', old_string: 'v' + i, new_string: 'n' })); msgs.push(errMsg('e' + i, 'edit_file')); }
  msgs.push(callMsg('r1', 'read_file', { path: 'nope.js' }));
  msgs.push({ role: 'tool', tool_name: 'read_file', tool_call_id: 'r1', content: JSON.stringify({ path: 'nope.js' }) });
  msgs.push(callMsg('e4', 'edit_file', { path: 'nope.js', old_string: 'v4', new_string: 'n' }));
  await assert.rejects(() => tools.executeTool('edit_file', { path: 'nope.js', old_string: 'v4', new_string: 'n' }, mkCtx(msgs)), (e) => !/LOOP DETECTED/.test(e.message));
});

test('permission: a rejected action is remembered and not asked again', async () => {
  let asked = 0;
  const c = mkCtx([], { askPermission: async () => { asked++; return 'reject'; } });
  const args = { command: 'echo hi' };
  await assert.rejects(() => tools.executeTool('bash', args, c), /permission rejected by the user. Do NOT retry/);
  await assert.rejects(() => tools.executeTool('bash', args, c), /already rejected/);
  assert.equal(asked, 1);
});

test('edit_file: start_line/end_line range edit works and repeated failures escalate', async () => {
  fs.writeFileSync(ws.safeResolve('range-edit.txt'), 'a\nb\nc\n');
  const c = mkCtx();
  const ok = await tools.executeTool('edit_file', { path: 'range-edit.txt', start_line: 2, end_line: 2, expect_first_line: 'b', new_string: 'B' }, c);
  assert.equal(ok.ok, true);
  assert.equal(fs.readFileSync(ws.safeResolve('range-edit.txt'), 'utf8'), 'a\nB\nc\n');
  await assert.rejects(() => tools.executeTool('edit_file', { path: 'range-edit.txt', old_string: 'zzz-1', new_string: 'x' }, c), /Could not find/);
  await assert.rejects(() => tools.executeTool('edit_file', { path: 'range-edit.txt', old_string: 'zzz-2', new_string: 'x' }, c), /failed 2 times in a row[\s\S]*start_line/);
});

test('edit_file: refused when the file is not in live context, allowed after a live read_file', async () => {
  fs.writeFileSync(ws.safeResolve('rbe.txt'), 'x\ny\n');
  const other = [callMsg('o1', 'read_file', { path: 'other.txt' }), { role: 'tool', tool_name: 'read_file', tool_call_id: 'o1', content: '{}' }];
  await assert.rejects(() => tools.executeTool('edit_file', { path: 'rbe.txt', old_string: 'x', new_string: 'X' }, mkCtx(other.slice())), /Read the file first/);
  const pruned = [callMsg('r1', 'read_file', { path: 'rbe.txt' }), { role: 'tool', tool_name: 'read_file', tool_call_id: 'r1', content: '{"note":"pruned"}', pruned: true }];
  await assert.rejects(() => tools.executeTool('edit_file', { path: './rbe.txt', old_string: 'x', new_string: 'X' }, mkCtx(pruned.slice())), /Read the file first/);
  const live = [callMsg('r2', 'read_file', { path: 'rbe.txt' }), { role: 'tool', tool_name: 'read_file', tool_call_id: 'r2', content: '{"content":"1: x"}' }];
  const ok = await tools.executeTool('edit_file', { path: 'rbe.txt', old_string: 'x', new_string: 'X' }, mkCtx(live));
  assert.equal(ok.ok, true);
});

test('pruneToolOutputs keeps the latest unchanged read_file per file, prunes stale/changed ones', () => {
  const { pruneToolOutputs } = require('../lib/agent');
  const big = (t) => JSON.stringify({ content: t.repeat(800) });
  const m = [
    callMsg('a', 'read_file', { path: 'keep.js' }), { role: 'tool', tool_call_id: 'a', content: big('k') },
    callMsg('b', 'read_file', { path: 'changed.js' }), { role: 'tool', tool_call_id: 'b', content: big('c') },
    callMsg('c', 'edit_file', { path: 'changed.js' }), { role: 'tool', tool_call_id: 'c', content: big('d') },
    callMsg('d', 'bash', { command: 'ls' }), { role: 'tool', tool_call_id: 'd', content: big('z') },
    { role: 'user', content: 'x'.repeat(4000) },
  ];
  pruneToolOutputs(m, 100);
  assert.equal(!!m[1].pruned, false);
  assert.equal(!!m[3].pruned, true);
  assert.equal(!!m[7].pruned, true);
});

test('pruneToolOutputs drops kept reads after a bash command that writes files', () => {
  const { pruneToolOutputs } = require('../lib/agent');
  const big = (t) => JSON.stringify({ content: t.repeat(800) });
  const m = [
    callMsg('a', 'read_file', { path: 'keep.js' }), { role: 'tool', tool_call_id: 'a', content: big('k') },
    callMsg('b', 'bash', { command: 'echo x > keep.js' }), { role: 'tool', tool_call_id: 'b', content: big('z') },
    { role: 'user', content: 'x'.repeat(4000) },
  ];
  pruneToolOutputs(m, 100);
  assert.equal(!!m[1].pruned, true);
});

test('write_file / edit_file / delete_file return git-style diffs; ui_diff exists for the UI', async () => {
  const wd = ctx.cfg.getWorkDir();
  const c = () => ({ agent: { name: 'build' }, config: ctx.cfg.loadConfig(), session: { id: 's-diff-' + Math.random(), messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  const made = await tools.executeTool('write_file', { path: 'src/new.js', content: 'a\nb\nc\n' }, c());
  assert.equal(made.created, true);
  assert.equal(made.diff, '@@ -0,0 +1,3 @@\n+a\n+b\n+c');
  assert.equal(made.additions, 3);
  assert.ok(made.ui_diff.includes('+b'));
  const over = await tools.executeTool('write_file', { path: 'src/new.js', content: 'a\nB\nc\nd\n' }, c());
  assert.equal(over.created, false);
  assert.deepEqual([over.additions, over.deletions], [2, 1]);
  assert.ok(over.diff.includes('-b') && over.diff.includes('+B') && over.diff.includes('+d'));
  const same = await tools.executeTool('write_file', { path: 'src/new.js', content: 'a\nB\nc\nd\n' }, c());
  assert.equal(same.unchanged, true);
  assert.equal(same.diff, undefined);
  const ed = await tools.executeTool('edit_file', { path: 'src/new.js', old_string: 'c', new_string: 'C' }, c());
  assert.deepEqual([ed.additions, ed.deletions], [1, 1]);
  assert.ok(ed.diff.includes('-c\n+C'));
  assert.equal(fs.readFileSync(path.join(wd, 'src/new.js'), 'utf8'), 'a\nB\nC\nd\n');
  const me = await tools.executeTool('multi_edit', { path: 'src/new.js', edits: [{ old_string: 'a', new_string: 'A' }, { old_string: 'd', new_string: 'D' }] }, c());
  assert.deepEqual([me.additions, me.deletions], [2, 2]);
  const persist = c();
  await tools.executeTool('write_file', { path: 'src/guard.js', content: 'a\nb\n' }, persist);
  fs.writeFileSync(path.join(wd, 'src/guard.js'), 'a\nB\n');
  await assert.rejects(() => tools.executeTool('edit_file', { path: 'src/guard.js', old_string: 'a', new_string: 'A' }, persist), /changed on disk since you last read it/);
  await assert.rejects(() => tools.executeTool('write_file', { path: 'src/guard.js', content: 'x\n' }, persist), /changed on disk/);
  const long = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n') + '\n';
  await tools.executeTool('write_file', { path: 'src/long.js', content: long }, persist);
  await assert.rejects(() => tools.executeTool('write_file', { path: 'src/long.js', content: 'short\n' }, persist), /Refusing to overwrite.*truncated output/);
  const forced = await tools.executeTool('write_file', { path: 'src/long.js', content: 'short\n', confirm_overwrite: true }, persist);
  assert.equal(forced.ok, true);
  const del = await tools.executeTool('delete_file', { path: 'src/new.js' }, c());
  assert.equal(del.deleted, true);
  assert.equal(del.deletions, 4);
  assert.ok(!fs.existsSync(path.join(wd, 'src/new.js')));
});

test('edit_file rejects a whole file squashed into one line with literal \\n escapes', async () => {
  const file = path.join(ctx.dir, 'c.json');
  const mk = () => ({ agent: { name: 'build' }, config: ctx.cfg.loadConfig(), session: { id: 's2', messages: [], journal: [], turn: 0 }, root: { journal: [], turn: 0 }, inherited: [], emit: () => {}, askPermission: async () => 'once', askUser: async () => '' });
  try {
    fs.writeFileSync(file, '{"a":1}\n');
    const blob = '{\\n  \\"providers\\": [\\n    {\\n      \\"name\\": \\"x\\",\\n      \\"keys\\": [\\n        {\\"id\\": \\"k1\\"}\\n      ]\\n    }\\n  ]\\n}'.repeat(2);
    await assert.rejects(() => tools.executeTool('edit_file', { path: 'c.json', old_string: '{"a":1}', new_string: blob }, mk()), /squashed into one line/);
    await assert.rejects(() => tools.executeTool('multi_edit', { path: 'c.json', edits: [{ old_string: 'a', new_string: blob }] }, mk()), /squashed into one line/);
    const ok = await tools.executeTool('edit_file', { path: 'c.json', old_string: '"a":1', new_string: '"a":2' }, mk());
    assert.equal(ok.ok, true);
    const ok2 = await tools.executeTool('edit_file', { path: 'c.json', old_string: '"a":2', new_string: JSON.stringify(blob), allow_escapes: true }, mk());
    assert.equal(ok2.ok, true);
  } finally {
    fs.rmSync(file, { force: true });
  }
});


test('toolDefsFor: project tools are only visible with an editor project', () => {
  const cfg = ctx.cfg.loadConfig();
  const without = names(tools.toolDefsFor(agents.getAgent('build'), cfg, { isChild: false }));
  for (const t of ['project_get', 'project_edit', 'project_suggest', 'project_search_assets']) assert.ok(!without.includes(t), `no project should hide ${t}`);
  assert.ok(without.includes('timeline_get'));

  const withProject = names(tools.toolDefsFor(agents.getAgent('build'), cfg, { isChild: false, projectId: 'demo' }));
  for (const t of ['project_get', 'project_edit', 'project_suggest', 'project_search_assets']) assert.ok(withProject.includes(t), `project chat should see ${t}`);
  for (const t of ['timeline_get', 'timeline_edit', 'render_video', 'render_start', 'render_plan']) assert.ok(!withProject.includes(t), `project chat should hide ${t}`);
});

test('project tools: get, search, direct edit and stale-revision conflicts', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const project = require('../lib/project');
  const dir = ctx.dir;
  fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'clips', 'tool.mp4'), 'video');
  fs.rmSync(path.join(dir, 'projects', 'tools-demo'), { recursive: true, force: true });
  project.create({ id: 'tools-demo', name: 'Tools demo' });
  const ctxFor = (projectId = 'tools-demo') => ({ session: { id: 's', projectId }, config: ctx.cfg.loadConfig() });

  const got = await tools.PLATFORM_TOOLS.project_get.exec({}, ctxFor());
  assert.equal(got.project.id, 'tools-demo');
  const search = await tools.PLATFORM_TOOLS.project_search_assets.exec({ query: 'tool.mp4', kind: 'video' }, ctxFor());
  assert.ok(search.assets.some((a) => a.file === 'clips/tool.mp4'));

  const edited = await tools.PLATFORM_TOOLS.project_edit.exec({ baseRevision: 1, ops: [{ op: 'add_clip', trackId: 'video', file: 'clips/tool.mp4', in: 0, out: 3 }] }, ctxFor());
  assert.equal(edited.ok, true);
  assert.equal(edited.mode, 'direct');
  assert.equal(edited.project.clips.length, 1);

  const conflict = await tools.PLATFORM_TOOLS.project_edit.exec({ baseRevision: 1, ops: [{ op: 'trim_clip', id: 'c1', out: 1 }] }, ctxFor());
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.project.revision, 2);

  const suggested = await tools.PLATFORM_TOOLS.project_suggest.exec({ baseRevision: 2, ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] }, ctxFor());
  assert.equal(suggested.mode, 'suggest');
  assert.equal(suggested.project.clips[0].out, 3);
  assert.equal(suggested.project.suggestions.length, 1);

  project.apply('tools-demo', { baseRevision: 3, ops: [{ op: 'settings', patch: { mode: 'suggest' } }] });
  const modeEdit = await tools.PLATFORM_TOOLS.project_edit.exec({ baseRevision: 4, ops: [{ op: 'trim_clip', id: 'c1', out: 2 }] }, ctxFor());
  assert.equal(modeEdit.mode, 'suggest');
  assert.equal(modeEdit.project.clips[0].out, 3);

  await assert.rejects(() => tools.PLATFORM_TOOLS.project_get.exec({}, ctxFor(null)), /not attached to an editor project/);
});
