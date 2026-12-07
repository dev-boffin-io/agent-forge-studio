'use strict';
// Zero-dependency lint for the rules this project cares about most. Exit 1 on any finding.
//  1. Frontend: innerHTML / insertAdjacentHTML may only be built from a template whose every ${…} is escaped, a number
//     (Number(…)) or a trusted builder (escapeHtml, renderMarkdown, resultHtml). Otherwise it is an XSS risk.
//     The whole STATEMENT is checked (it may continue over several lines: `el.innerHTML =\n  '…' + `…${x}…``), and
//     nested templates (`${cond ? `…${y}…` : ''}`) are checked too.
//  2. Frontend: values interpolated into an /api/… URL must go through encodeURIComponent (or Number).
//  3. No eval() / new Function() anywhere in the shipped code.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'dist', 'workspace', 'test', 'examples', 'extras', 'scripts']);

// Anything inside the expression that proves it is escaped / numeric / produced by a trusted HTML builder.
// `dot(...)` is the status-dot builder (it escapes its argument); `cond ? 'literal' : 'literal'` can only produce fixed text.
const LITERAL_TERNARY = /^[^'"`]*\?\s*'[^'"`$<>&]*'\s*:\s*'[^'"`$<>&]*'\s*$/;
const SAFE_EXPR = new RegExp(/^\s*Number\([^()]*\)\s*$|escapeHtml\(|renderMarkdown\(|resultHtml\(|\besc\(|^\s*dot\(|^\s*\w+Html\s*$/.source + '|' + LITERAL_TERNARY.source);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** Top-level ${ … } expressions of a piece of source text (brace-balanced, so nested templates stay inside their parent). */
function interpolations(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '$' && text[i + 1] === '{') {
      let depth = 1; let j = i + 2;
      for (; j < text.length && depth; j++) { if (text[j] === '{') depth++; else if (text[j] === '}') depth--; }
      out.push(text.slice(i + 2, depth ? text.length : j - 1));
      i = j - 1;
    }
  }
  return out;
}

/** Interpolations that are neither escaped nor numeric. A parent that is safe as a whole (e.g. it calls escapeHtml) is accepted
 *  as before; otherwise its nested templates are inspected so `${c ? `<b>${raw}</b>` : ''}` is still caught. */
function unsafeInterpolations(text) {
  const bad = [];
  for (const expr of interpolations(text)) {
    if (SAFE_EXPR.test(expr)) continue;
    if (expr.includes('${')) { bad.push(...unsafeInterpolations(expr)); continue; }   // ternary / helper wrapping a template: check inside
    bad.push(expr.trim());
  }
  return bad;
}

/** Text of the statement starting at lines[i]: up to the line that ends it with ';' (max 40 lines). */
function statementAt(lines, i) {
  let text = '';
  for (let k = i; k < Math.min(lines.length, i + 40); k++) {
    text += lines[k] + '\n';
    if (/;\s*(\/\/.*)?$/.test(lines[k].trimEnd())) break;
  }
  return text;
}

/** Lint one file's text. `rel` is only used in the messages; the frontend rules apply to files under public/. */
function lintSource(rel, source) {
  const findings = [];
  const lines = source.split('\n');
  const frontend = /(^|[\\/])public[\\/]/.test(rel);
  lines.forEach((line, i) => {
    const where = `${rel}:${i + 1}`;
    const code = line.trim().startsWith('//') ? '' : line;
    if (frontend && (/\binnerHTML\s*\+?=/.test(code) || /\binsertAdjacentHTML\s*\(/.test(code))) {
      const bad = unsafeInterpolations(statementAt(lines, i));
      if (bad.length) findings.push(`${where}: innerHTML interpolates unescaped value(s): ${bad.join(', ')}`);
    }
    if (frontend) {
      for (const m of code.matchAll(/`[^`]*\/api\/[^`]*`/g)) {
        for (const expr of interpolations(m[0])) {
          if (!/encodeURIComponent\(|^\s*Number\(/.test(expr)) findings.push(`${where}: value interpolated into an /api/ URL without encodeURIComponent: ${expr.trim()}`);
        }
      }
    }
    if (/(^|[^\w.])eval\s*\(|new\s+Function\s*\(/.test(code)) findings.push(`${where}: eval / new Function is not allowed`);
  });
  return findings;
}

function main() {
  const findings = [];
  for (const file of walk(root)) findings.push(...lintSource(path.relative(root, file), fs.readFileSync(file, 'utf8')));
  if (findings.length) {
    for (const f of findings) console.error('✗ ' + f);
    console.error(`\n${findings.length} lint problem(s)`);
    process.exit(1);
  }
  console.log('lint: no problems');
}

if (require.main === module) main();
module.exports = { lintSource, interpolations, unsafeInterpolations };
