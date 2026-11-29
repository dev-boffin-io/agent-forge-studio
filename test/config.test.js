'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');

const ctx = setup();
const cfg = ctx.cfg;
const os = require('node:os');

test('projectKey: stable, sanitised, unique per directory', () => {
  const a = cfg.projectKey('/tmp/My Project!');
  const b = cfg.projectKey('/tmp/My Project!');
  const c = cfg.projectKey('/tmp/other');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^My-Project-[0-9a-f]{8}$/);
  assert.match(cfg.projectKey('/'), /^project-[0-9a-f]{8}$/);
});

test('setWorkDir / getWorkDir: rejects non-directories, stores the realpath', () => {
  const file = path.join(ctx.dir, 'a-file.txt');
  fs.writeFileSync(file, 'x');
  assert.throws(() => cfg.setWorkDir(file), /not a directory/);
  assert.throws(() => cfg.setWorkDir(path.join(ctx.dir, 'missing')), /not a directory/);
  const before = cfg.getWorkDir();
  const back = cfg.setWorkDir(ctx.dir);
  assert.equal(back, before);
  assert.equal(cfg.getWorkDir(), fs.realpathSync(ctx.dir));
  assert.ok(fs.existsSync(path.join(ctx.studioDir, 'project.json')));
});

test('setWorkDir: launching from the app root falls back to ./workspace', () => {
  const real = cfg.setWorkDir(cfg.APP_ROOT);
  assert.equal(real, fs.realpathSync(path.join(cfg.APP_ROOT, 'workspace')));
  assert.notEqual(real, cfg.APP_ROOT);
  cfg.setWorkDir(ctx.dir); // restore for the rest of the file
});

test('loadConfig: defaults, global and local layers', () => {
  assert.equal(cfg.VIRTUAL_PREFIX, '.studio');
  const defaults = cfg.loadConfig();
  assert.equal(typeof defaults.endpoint, 'string');
  assert.ok(defaults.endpoint.length > 0);
  assert.equal(defaults.autoCtxMax, 131072);
  assert.ok(Number.isInteger(defaults.maxIterations) && defaults.maxIterations > 0);
  assert.equal(defaults.permission.edit, 'allow');
  assert.deepEqual(defaults.providers, {});
  assert.deepEqual(defaults.mcp, {});
  assert.ok(typeof defaults.systemPrompt === 'string' && defaults.systemPrompt.length > 0);

  // per-project config wins over the global one
  const local = { model: 'local-model', temperature: 0.9, permission: { bash: { 'npm test*': 'allow' } }, providers: { lp: { type: 'openai', endpoint: 'https://lp.example/v1' } } };
  fs.writeFileSync(path.join(ctx.studioDir, 'config.json'), JSON.stringify(local), 'utf8');
  const merged = cfg.loadConfig();
  assert.equal(merged.model, 'local-model');
  assert.equal(merged.temperature, 0.9);
  assert.deepEqual(merged.permission.bash, { 'npm test*': 'allow' });
  assert.equal(merged.permission.edit, 'allow');        // untouched keys keep their defaults
  assert.ok(merged.providers.lp);

  // without a local file the global config.json applies (and is absent in a fresh checkout — it is gitignored)
  fs.rmSync(path.join(ctx.studioDir, 'config.json'));
  const global = fs.existsSync(cfg.CONFIG_PATH) ? JSON.parse(fs.readFileSync(cfg.CONFIG_PATH, 'utf8')) : {};
  const after = cfg.loadConfig();
  assert.equal(after.model, global.model !== undefined ? global.model : cfg.DEFAULT_CONFIG.model);
  assert.deepEqual(after.providers, {});
});


test('loadConfig: music, stock, http and worker defaults merge with partial overrides', () => {
  fs.writeFileSync(path.join(ctx.studioDir, 'config.json'), JSON.stringify({ music: { volume: 0.2 }, stockFootage: { maxClipSeconds: 12 }, http: { allowEnv: ['TOKEN'] }, workers: { captions: 'http://w:3' } }), 'utf8');
  const merged = cfg.loadConfig();
  assert.equal(merged.music.volume, 0.2);
  assert.equal(merged.music.dir, 'music');
  assert.equal(merged.music.duck, true);
  assert.equal(merged.stockFootage.maxClipSeconds, 12);
  assert.equal(merged.stockFootage.maxClipMB, 60);
  assert.deepEqual(merged.http.allowEnv, ['TOKEN']);
  assert.equal(merged.http.maxBytes, 2 * 1024 * 1024);
  assert.equal(merged.workers.captions, 'http://w:3');
  assert.equal(merged.workers.render, 'http://127.0.0.1:8102');
  assert.equal(merged.voiceRate, '-4%');
  fs.rmSync(path.join(ctx.studioDir, 'config.json'));
});

test('saveConfig: stock provider keys are trimmed, masked, preserved and cleared', () => {
  const llm = require('../lib/llm');
  cfg.saveConfig({ pexelsApiKey: '  pexels-secret-5678  ', pixabayApiKey: 'pixabay-secret-9012' });
  let c = cfg.loadConfig();
  assert.equal(c.pexelsApiKey, 'pexels-secret-5678');
  assert.equal(c.pixabayApiKey, 'pixabay-secret-9012');

  const masked = llm.maskConfig(c);
  assert.equal(masked.pexelsApiKey, '••••5678');
  assert.equal(masked.pixabayApiKey, '••••9012');

  // the settings dialog sends the mask back when the field was not edited: keep the stored key
  cfg.saveConfig({ pexelsApiKey: masked.pexelsApiKey, pixabayApiKey: masked.pixabayApiKey });
  c = cfg.loadConfig();
  assert.equal(c.pexelsApiKey, 'pexels-secret-5678');
  assert.equal(c.pixabayApiKey, 'pixabay-secret-9012');

  cfg.saveConfig({ pexelsApiKey: '', pixabayApiKey: '' });
  const raw = JSON.parse(fs.readFileSync(cfg.CONFIG_PATH, 'utf8'));
  assert.equal(raw.pexelsApiKey, undefined);
  assert.equal(raw.pixabayApiKey, undefined);
});
