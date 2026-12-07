'use strict';
// CI sanity check: every JS file must parse, CommonJS modules must load, and local require/import targets must resolve.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'workspace', '.next', '.nuxt', 'coverage']);
const JS_EXTS = new Set(['.js', '.cjs', '.mjs']);
const CODE_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.mts', '.cts', '.tsx', '.jsx']);
const files = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (CODE_EXTS.has(path.extname(e.name))) files.push(full);
  }
};
walk(root);

let failed = 0;
const rel = (f) => path.relative(root, f);
const err = (msg) => { failed++; console.error(`✗ ${msg}`); };

function checkNodeSyntax(file) {
  const ext = path.extname(file);
  const args = ['--check'];
  // .mjs/.mts are ESM; plain .js is treated as CommonJS by package.json "type":"commonjs".
  if (ext === '.mjs' || ext === '.mts') args.push('--input-type=module');
  args.push(file);
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (r.status !== 0) err(`${rel(file)}\n${(r.stderr || r.stdout || '').trim()}`);
}

function resolveLocal(spec, fromFile) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base];
  if (!path.extname(base)) {
    for (const ext of ['.js', '.cjs', '.mjs', '.json', '.ts', '.mts', '.cts', '.tsx', '.jsx']) candidates.push(base + ext);
    for (const ext of ['.js', '.cjs', '.mjs', '.ts', '.mts', '.cts']) candidates.push(path.join(base, 'index' + ext));
  }
  return candidates.some((c) => fs.existsSync(c)) ? null : { spec, fromFile, tried: candidates[0] };
}

function collectSpecs(source) {
  const specs = [];
  const patterns = [
    /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bimport\s+(?:[^'"]+?\s+from\s+)?(['"])([^'"]+)\1/g,
    /\bimport\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bexport\s+[^'"]+?\s+from\s+(['"])([^'"]+)\1/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(source))) specs.push(m[2]);
  }
  return specs;
}

function checkReferences(file) {
  const ext = path.extname(file);
  if (!CODE_EXTS.has(ext)) return;
  const source = fs.readFileSync(file, 'utf8');
  const inTests = rel(file).split(path.sep).includes('test') || rel(file).startsWith('test' + path.sep);
  for (const spec of collectSpecs(source)) {
    const miss = resolveLocal(spec, file);
    if (miss) {
      // Test fixtures sometimes embed synthetic require() strings; keep hard failures for source files.
      if (inTests) console.warn(`! ${rel(file)} -> unresolved local reference in test fixture/string: ${JSON.stringify(spec)}`);
      else err(`${rel(file)} -> missing local reference ${JSON.stringify(spec)}`);
    }
  }
}

function checkTsConfig() {
  for (const f of files.filter((x) => /(^|[\/])tsconfig.*\.json$/.test(x))) {
    try { JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { err(`${rel(f)} -> invalid JSON: ${e.message}`); }
  }
}

for (const f of files) {
  if (JS_EXTS.has(path.extname(f))) checkNodeSyntax(f);
  checkReferences(f);
}
checkTsConfig();

// all lib modules must also load
for (const f of files.filter((x) => x.startsWith(path.join(root, 'lib')) && path.extname(x) === '.js')) {
  const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(f)})`], { encoding: 'utf8', env: { ...process.env, OLLAMA_STUDIO_HOME: fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'studio-')) } });
  if (r.status !== 0) err(`require ${rel(f)}\n${(r.stderr || r.stdout || '').trim()}`);
}

// server, tools, agent must load/resolve cleanly (explicit critical entry points)
for (const name of ['server.js', 'lib/tools.js', 'lib/agent.js']) {
  const f = path.join(root, name);
  if (!fs.existsSync(f)) { err(`missing critical file ${name}`); continue; }
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) err(`${name}\n${(r.stderr || r.stdout || '').trim()}`);
}

console.log(`${files.length} files checked, ${failed} problem(s)`);
process.exit(failed ? 1 : 0);
