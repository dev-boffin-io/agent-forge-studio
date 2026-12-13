'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const editor = fs.readFileSync(path.join(root, 'public', 'editor.js'), 'utf8');

test('editor UI: every static element id is unique', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  const dupes = new Set();
  for (const id of ids) {
    if (seen.has(id)) dupes.add(id);
    seen.add(id);
  }
  assert.deepEqual([...dupes], []);
});

test('editor UI: editor.js only looks up ids that exist in the page', () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const wanted = new Set([...editor.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]));
  const missing = [...wanted].filter((id) => !ids.has(id));
  assert.deepEqual(missing, []);
  assert.match(html, /<script src="\/editor\.js"><\/script>/);
});

test('editor UI: editor chat and ghost suggestions are wired', () => {
  assert.match(html, /id="edChatForm"/);
  assert.match(html, /id="edChatInput"[^>]*placeholder="Ask the editor agent/);
  assert.doesNotMatch(html, /id="edChatInput"[^>]*disabled/);
  assert.match(editor, /\/api\/sessions\?projectId=/);
  assert.match(editor, /\/suggestions\/.*\/'\s*\+\s*\(accepting/);
  assert.match(editor, /data-suggest-accept/);
  assert.match(editor, /\/api\/permission/);
});

test('editor UI: render/export controls and progress are wired', () => {
  assert.match(html, /id="edRenderBtn"/);
  assert.match(html, /id="edRenderStart"/);
  assert.match(html, /id="edRenderRes"/);
  assert.match(html, /data-edtab="renders"/);
  assert.match(html, /id="edExportList"/);
  assert.match(editor, /\/api\/projects\/.*\/render/);
  assert.match(editor, /\/renders/);
  assert.match(editor, /data-render-cancel/);
  assert.match(editor, /function startRender/);
  assert.match(editor, /function pollRender/);
});

test('editor UI: text clips expose the kinetic animation styles', () => {
  assert.match(editor, /const TEXT_ANIMATIONS = \[/);
  assert.match(editor, /const TEXT_ANIMATIONS = \[[^\]]*'caption'[^\]]*\]/);
  assert.match(editor, /data-fx="animation"/);
  assert.match(editor, /fx\.animation/);
  assert.match(editor, /anim === 'caption'/);
});

test('editor UI: Workers tab, badge and manager script are wired', () => {
  const workers = fs.readFileSync(path.join(root, 'public', 'workers.js'), 'utf8');
  assert.match(html, /id="viewWorkersTab"[^>]*data-view="workers"/);
  assert.match(html, /id="workersView"/);
  assert.match(html, /id="workersBadge"/);
  assert.match(html, /<script src="\/workers\.js"><\/script>/);
  assert.match(editor, /showView\('workers'\)/);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const wanted = new Set([...workers.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]));
  assert.deepEqual([...wanted].filter((id) => !ids.has(id)), []);
});

test('editor UI: top-level views hide correctly and mobile tabs stay visible', () => {
  const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.layout\[hidden\][^{]*\{[^}]*display:\s*none/);
  assert.match(css, /@media \(max-width: 900px\)[\s\S]*?\.viewtabs\s*\{[^}]*grid-template-columns/);
});

test('editor page: chat header opens the Editor (no Auto-Forge button), dock + Auto tab exist', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="openEditorBtn"[^>]*>🎬 Editor</);
  assert.ok(!html.includes('autoForgeBtn'), 'old Auto-Forge button is gone');
  for (const id of ['edBack', 'edDock', 'edAuto', 'edAutoRun', 'edAutoIdea', 'edSplit', 'edDelete', 'edAsk', 'edAgentLive', 'autoforgePanel']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  // the pipeline progress lives inside the Editor page now
  assert.ok(html.indexOf('id="autoforgePanel"') > html.indexOf('id="editorView"'));
});
