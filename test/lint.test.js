'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { lintSource, interpolations, unsafeInterpolations } = require('../scripts/lint');

const lint = (src, rel = 'public/x.js') => lintSource(rel, src);

test('interpolations: top-level only, nested templates stay inside their parent', () => {
  assert.deepEqual(interpolations('a ${x} b ${ c ? `<i>${d}</i>` : "" } e'), ['x', ' c ? `<i>${d}</i>` : "" ']);
  assert.deepEqual(unsafeInterpolations('${c ? `<i>${d}</i>` : ""}'), ['d']);
  assert.deepEqual(unsafeInterpolations('${escapeHtml(a)} ${Number(b)} ${n ? \'on\' : \'\'}'), []);
});

test('innerHTML on one line: raw value is flagged, escaped / numeric values pass', () => {
  assert.equal(lint('el.innerHTML = `<b>${name}</b>`;').length, 1);
  assert.equal(lint('el.innerHTML = `<b>${escapeHtml(name)}</b> ${Number(n)}`;').length, 0);
});

test('innerHTML continued over several lines is checked too (this used to slip through)', () => {
  const src = "el.innerHTML =\n  '<h4>x</h4>' +\n  items.map((s) => `<div>${s.title}</div>`).join('');\nafter();";
  const f = lint(src);
  assert.equal(f.length, 1);
  assert.match(f[0], /public\/x\.js:1: .*s\.title/);
  assert.equal(lint("el.innerHTML =\n  items.map((s) => `<div>${escapeHtml(s.title)}</div>`).join('');").length, 0);
});

test('nested template: a raw value hidden inside a ternary is flagged', () => {
  assert.equal(lint('el.innerHTML = `<p>${ok ? `<b>${raw}</b>` : \'\'}</p>`;').length, 1);
  assert.equal(lint('el.innerHTML = `<p>${ok ? `<b>${escapeHtml(raw)}</b>` : \'\'}</p>`;').length, 0);
});

test('insertAdjacentHTML is covered like innerHTML', () => {
  assert.equal(lint("box.insertAdjacentHTML('beforeend', `<i>${raw}</i>`);").length, 1);
});

test('truncate() alone is NOT a sanitiser', () => {
  assert.equal(lint('el.innerHTML = `<i>${truncate(raw, 20)}</i>`;').length, 1);
});

test('values interpolated into /api/ URLs need encodeURIComponent', () => {
  assert.equal(lint('api(`/api/sessions/${id}`);').length, 1);
  assert.equal(lint('api(`/api/sessions/${encodeURIComponent(id)}`);').length, 0);
  assert.equal(lint('api(`/api/x/${Number(i)}`);').length, 0);
});

test('eval / new Function are refused everywhere, comments are ignored; frontend rules do not apply outside public/', () => {
  assert.equal(lint('eval("1")', 'lib/a.js').length, 1);
  assert.equal(lint('const f = new Function("return 1");', 'lib/a.js').length, 1);
  assert.equal(lint('// eval("1")', 'lib/a.js').length, 0);
  assert.equal(lint('el.innerHTML = `${raw}`;', 'lib/a.js').length, 0);
});

test('the shipped code is clean', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const all = [];
  for (const dir of ['public', 'lib']) for (const f of fs.readdirSync(path.join(root, dir))) if (f.endsWith('.js')) all.push(...lint(`${dir}/${f}`, fs.readFileSync(path.join(root, dir, f), 'utf8')));
  assert.deepEqual(all, []);
});
