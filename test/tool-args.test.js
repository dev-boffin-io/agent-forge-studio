'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseToolArguments, validateToolArguments, repairJsonText } = require('../lib/tool-args.js');

test('repairs code fences, trailing commas and misspelled literals', () => {
  const raw = '```json\n{"ok": ture, "missing": folse, "none": None, "list": [1, 2,],}\n```';
  assert.deepEqual(parseToolArguments(raw), { ok: true, missing: false, none: null, list: [1, 2] });
});

test('repairs a provider _raw wrapper', () => {
  assert.deepEqual(parseToolArguments({ _raw: '{"count": 2, "enabled": folse}' }), { count: 2, enabled: false });
});

test('does not rewrite words inside strings', () => {
  const value = { note: 'say folse and None here', ok: true };
  const text = JSON.stringify(value).replace('true', 'ture');
  assert.deepEqual(parseToolArguments(text), value);
});

test('extracts the first JSON value from surrounding text', () => {
  assert.deepEqual(parseToolArguments('here you go: {"a": 1} thanks'), { a: 1 });
});

test('invalid JSON gets an actionable error', () => {
  assert.throws(() => parseToolArguments('{broken'), /sceneFile|small\/valid JSON object/);
});

test('validates required fields and primitive types', () => {
  const schema = { type: 'object', required: ['scene'], properties: { scene: { type: 'object' }, width: { type: 'number' }, detail: { type: 'string' } } };
  assert.match(validateToolArguments(schema, {}), /missing required field: scene/);
  assert.match(validateToolArguments(schema, { scene: {} , width: 'wide' }), /width.*number/);
  assert.equal(validateToolArguments(schema, { scene: {}, width: 1280, detail: 'high' }), '');
});

test('repairJsonText leaves ordinary JSON untouched', () => {
  const text = '{"a":1,"b":"x"}';
  assert.equal(repairJsonText(text), text);
});
