'use strict';

// These tests run against an in-process FAKE Wan2GP MCP server that follows the contract documented in
// Wan2GP's docs/API.md (v2.1 tools: wangp_models / wangp_generate / wangp_session / wangp_templates, and the
// older v1 tools). They prove this client's behaviour; they do not need a GPU or a real Wan2GP install.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');

const ctx = setup();
const config = require('../lib/config');
const wan = require('../lib/wan2gp');
const platform = require('../lib/platform-tools');
const llm = require('../lib/llm');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const MP4 = Buffer.from('000000186674797069736f6d0000020069736f6d', 'hex');

/**
 * opts: { v1, token, asyncAllowed, failJob, pollsBeforeDone, kindBytes, hostInUrl }
 * Records every tools/call in `calls`, every upload in `uploads`.
 */
function fake(opts = {}) {
  const calls = [];
  const uploads = [];
  let polls = 0;
  let busy = opts.busyJobId ? String(opts.busyJobId) : null;
  const asyncAllowed = opts.asyncAllowed !== false;
  const V2_TOOLS = [
    { name: 'wangp_models', inputSchema: { type: 'object', properties: { query: {}, action: {}, arguments: {} } } },
    { name: 'wangp_templates', inputSchema: { type: 'object', properties: {} } },
    { name: 'wangp_generate', inputSchema: { type: 'object', properties: { settings: {}, request_id: {}, wait: {}, timeout_s: {} } } },
    { name: 'wangp_session', inputSchema: { type: 'object', properties: { action: {}, arguments: {} } } },
  ];
  const V1_TOOLS = [
    { name: 'wangp_models', inputSchema: { type: 'object', properties: { query: {}, filters: {}, limit: {} } } },
    { name: 'wangp_generate', inputSchema: { type: 'object', properties: { source: {}, wait: {} } } },
    { name: 'wangp_get_job', inputSchema: { type: 'object', properties: { job_id: {} } } },
    { name: 'wangp_cancel_job', inputSchema: { type: 'object', properties: { job_id: {} } } },
    { name: 'wangp_create_gallery_download', inputSchema: { type: 'object', properties: { media_id: {} } } },
    { name: 'wangp_create_gallery_upload', inputSchema: { type: 'object', properties: { filename: {} } } },
  ];
  const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
  const err = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });
  const outItem = () => ({
    ...(opts.omitId ? {} : { media_id: 'm1' }),
    path: opts.localPath || '@outputs/out.bin',
    media_type: opts.mediaType || 'video',
    role: 'final',
  });
  const doneSnapshot = () => (opts.failJob
    ? { status: 'error', result: { success: false, errors: [{ message: 'CUDA out of memory' }] } }
    : { status: 'done', result: { success: true }, gallery_items: [outItem(), { media_id: 'm0', role: 'intermediate' }] });

  function handleCall(name, args) {
    calls.push({ name, args });
    if (name === 'wangp_models') return text({ models: [{ model_type: 'ltx2_22B_distilled', name: 'LTX-2', main_output: ['video'] }] });
    if (name === 'wangp_generate') {
      if (busy) return err(`WanGP session already has a generation in progress (${busy})`);
      if (args.wait === false && !asyncAllowed) return err('wait=false is disabled: launch the server with --mcp-async');
      if (args.wait === false) return text({ job_id: 'job-1', status: 'queued' });
      if (opts.v1) return text({ job_id: 'job-1', status: 'queued' });
      return text({ job_id: 'job-1', ...doneSnapshot() }); // blocking call returns the finished job
    }
    if (name === 'wangp_session') {
      const a = args.arguments || {};
      if (args.action === 'get_job') {
        polls++;
        if (opts.slowPoll) return { __delay: opts.slowPoll, body: text({ job_id: a.job_id, status: 'running' }) };
        return text(polls <= (opts.pollsBeforeDone || 1) ? { job_id: a.job_id, status: 'running', progress: { phase: 'inference', status: 'Prompt 1/1 | Denoising' } } : { job_id: a.job_id, ...doneSnapshot() });
      }
      if (args.action === 'cancel_job') {
        if (busy === a.job_id) busy = null;
        return text({ status: 'cancelling' });
      }
      if (args.action === 'create_file_download') return text({ download_url: `http://${opts.hostInUrl || 'unreachable.invalid:9'}/files/${a.source}?t=1`, filename: 'out.mp4' });
      if (args.action === 'create_gallery_upload') return text({ upload_url: `/upload/u${uploads.length + 1}` });
    }
    if (name === 'wangp_get_job') {
      polls++;
      return text(polls <= (opts.pollsBeforeDone || 1) ? { job_id: 'job-1', status: 'running' } : { job_id: 'job-1', ...doneSnapshot() });
    }
    if (name === 'wangp_cancel_job') {
      if (busy === args.job_id) busy = null;
      return text({ status: 'cancelling' });
    }
    if (name === 'wangp_create_gallery_download') return text({ url: `/files/${args.media_id}` });
    if (name === 'wangp_create_gallery_upload') return text({ url: `/upload/u${uploads.length + 1}` });
    return err(`unknown tool ${name}`);
  }

  const server = http.createServer((req, res) => {
    if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) { res.writeHead(401); return res.end('unauthorized'); }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      if (req.method === 'PUT' && url.pathname.startsWith('/upload/')) {
        uploads.push({ path: url.pathname, bytes: raw.length, type: req.headers['content-type'] });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ media_id: `up${uploads.length}` }));
      }
      if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
        if (opts.redirectDownload) { res.writeHead(302, { location: opts.redirectTo || 'http://127.0.0.1:1/leak' }); return res.end(); }
        res.writeHead(200, { 'content-type': opts.mediaType === 'image' ? 'image/png' : opts.mediaType === 'audio' ? 'audio/wav' : 'video/mp4', 'content-length': (opts.mediaType === 'image' ? PNG : MP4).length });
        return res.end(opts.mediaType === 'image' ? PNG : MP4);
      }
      if (url.pathname !== '/mcp' || req.method !== 'POST') { res.writeHead(404); return res.end('not found'); }
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.id == null) { res.writeHead(202); return res.end(); }
      const reply = (result) => { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
      if (msg.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-wan2gp', version: '0' } });
      if (msg.method === 'tools/list') return reply({ tools: opts.v1 ? V1_TOOLS : V2_TOOLS });
      if (msg.method === 'tools/call') {
        const out = handleCall(msg.params.name, msg.params.arguments || {});
        if (out && out.__delay) return setTimeout(() => reply(out.body), out.__delay);
        return reply(out);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({
      url: `http://127.0.0.1:${port}/mcp`, host: `127.0.0.1:${port}`, calls, uploads,
      cfg: (extra = {}) => ({ wan2gp: { enabled: true, url: `http://127.0.0.1:${port}/mcp`, pollSeconds: 5, pollIntervalMs: 50, ...(opts.token ? { token: opts.token } : {}), ...extra } }),
      close: () => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }),
    });
  }));
}

const read = (rel) => fs.readFileSync(path.join(ctx.dir, rel));
const genCall = (f) => f.calls.find((c) => c.name === 'wangp_generate');

test.after(() => wan.close());

/* ---------- pure helpers ---------- */

test('wan2gp: findDeep takes the shallowest value and skips empty ones', () => {
  assert.equal(wan.findDeep({ a: { job_id: 'deep' }, job_id: 'top' }, ['job_id']), 'top');
  assert.equal(wan.findDeep({ x: [{ gallery_items: [1] }] }, ['gallery_items']).length, 1);
  assert.equal(wan.findDeep({ job_id: '' , n: { job_id: 'j' } }, ['job_id']), 'j');
  assert.equal(wan.findDeep({}, ['nope']), undefined);
});

test('wan2gp: jobState understands queued/running/done/error snapshots', () => {
  assert.equal(wan.jobState({ status: 'running' }).done, false);
  assert.equal(wan.jobState({ status: 'timeout', job_id: 'j' }).done, false);
  assert.deepEqual(wan.jobState({ status: 'done', result: { success: true } }).ok, true);
  const bad = wan.jobState({ status: 'error', errors: [{ message: 'boom' }] });
  assert.equal(bad.done, true); assert.equal(bad.ok, false); assert.deepEqual(bad.errors, ['boom']);
  assert.equal(wan.jobState({ result: { success: false, errors: ['x'] } }).ok, false);
  assert.equal(wan.jobState({ status: 'done', result: { success: false } }).ok, false);
});

test('wan2gp: collectOutputs prefers final gallery items, falls back to generated_files', () => {
  const a = wan.collectOutputs({ gallery_items: [{ media_id: 'a', role: 'final' }, { media_id: 'b', role: 'intermediate' }, { media_id: 'a' }] });
  assert.deepEqual(a.map((x) => x.id), ['a']);
  const b = wan.collectOutputs({ result: { generated_files: ['/w/outputs/clip.mp4'] } });
  assert.deepEqual(b.map((x) => x.path), ['/w/outputs/clip.mp4']);
  assert.deepEqual(wan.collectOutputs({ status: 'done' }), []);
});

test('wan2gp: onServer keeps only path+query, so a server-supplied host is never followed', () => {
  const w = { url: 'http://10.0.0.5:8000/mcp' };
  assert.equal(wan.onServer(w, 'http://evil.example/files/t?x=1').href, 'http://10.0.0.5:8000/files/t?x=1');
  assert.equal(wan.onServer(w, '/files/t').href, 'http://10.0.0.5:8000/files/t');
  assert.equal(wan.onServer(w, '//evil.example/files/t').href, 'http://10.0.0.5:8000/files/t');
  assert.equal(wan.onServer(w, 'http://evil.example//evil.example/files/t').href, 'http://10.0.0.5:8000//evil.example/files/t');
});

test('wan2gp: isLoopback / resolveConfig / env override', () => {
  assert.equal(wan.isLoopback('http://127.0.0.1:8000/mcp'), true);
  assert.equal(wan.isLoopback('http://localhost:7866/mcp'), true);
  assert.equal(wan.isLoopback('http://192.168.1.5:8000/mcp'), false);
  assert.equal(wan.resolveConfig({}).enabled, false);
  assert.equal(wan.resolveConfig({ wan2gp: { enabled: true, token: 't' } }).headers.Authorization, 'Bearer t');
  process.env.WAN2GP_MCP_URL = 'http://gpu-box:7866/mcp';
  try {
    const r = wan.resolveConfig({});
    assert.equal(config.DEFAULT_CONFIG.wan2gp.enabled, undefined);
    assert.equal(wan.resolveConfig({ wan2gp: { ...config.DEFAULT_CONFIG.wan2gp } }).enabled, true);
    assert.equal(r.enabled, true); assert.equal(r.url, 'http://gpu-box:7866/mcp'); assert.equal(r.local, false);
    assert.equal(wan.resolveConfig({ wan2gp: { enabled: false } }).enabled, false);
  } finally { delete process.env.WAN2GP_MCP_URL; }
});

/* ---------- against the fake server ---------- */

test('wan2gp: not enabled -> clear error', async () => {
  await assert.rejects(() => wan.generate({}, 'image', { prompt: 'x' }), /not enabled/);
});

test('wan2gp: status reports API version and tools', async () => {
  const f = await fake();
  try {
    const s = await wan.status(f.cfg());
    assert.equal(s.ok, true); assert.equal(s.apiVersion, '2.1'); assert.equal(s.local, true);
    assert.ok(s.tools.includes('wangp_generate')); assert.equal(s.modelsReachable, true);
  } finally { await f.close(); }
});

test('wan2gp: status explains an unreachable server', async () => {
  const f = await fake();
  const cfg = f.cfg();
  await f.close();
  const s = await wan.status(cfg);
  assert.equal(s.ok, false);
  assert.match(s.error, /cannot reach the Wan2GP MCP server/);
});

test('wan2gp: image_generate end to end (async job, local copy not possible -> HTTP download)', async () => {
  const f = await fake({ mediaType: 'image', hostInUrl: 'unreachable.invalid:9' });
  try {
    const r = await wan.generate(f.cfg(), 'image', { prompt: 'A red kite over a beach', seed: 7, resolution: '1024x1024', model_type: 'flux2_klein' });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'image');
    assert.match(r.image, /^generated[\\/]image[\\/]a-red-kite-over-a-beach-.+\.png$/);
    assert.deepEqual(read(r.image), PNG);
    const sent = genCall(f).args.settings;
    assert.equal(sent.model_type, 'flux2_klein');
    assert.equal(sent.prompt, 'A red kite over a beach');
    assert.equal(sent.seed, 7);
    assert.equal(sent.resolution, '1024x1024');
    assert.equal(sent.image_mode, 1);
    assert.equal(genCall(f).args.wait, false);          // async first
    assert.ok(genCall(f).args.request_id);               // safe retries
    assert.ok(f.calls.some((c) => c.name === 'wangp_session' && c.args.action === 'get_job'));
    // the server-supplied download host ("unreachable.invalid") was NOT contacted: path+query went to the configured server
    assert.ok(f.calls.some((c) => c.args.action === 'create_file_download' && c.args.arguments.source === 'm1'));
  } finally { await f.close(); }
});

test('wan2gp: without model_type a v2.1 server gets the gen_video template; seconds/fps map to WanGP settings', async () => {
  const f = await fake({ mediaType: 'video' });
  try {
    const r = await wan.generate(f.cfg(), 'video', { prompt: 'neon train', seconds: 4, fps: 24, out: 'clips/train' });
    assert.equal(r.video, path.join('clips', 'train.mp4'));
    assert.deepEqual(read(r.video), MP4);
    const sent = genCall(f).args.settings;
    assert.equal(sent.template, 'gen_video');
    assert.equal(sent.model_type, undefined);
    assert.equal(sent.video_length, '4s');
    assert.equal(sent.force_fps, 24);
  } finally { await f.close(); }
});

test('wan2gp: config defaults < settings passthrough < explicit arguments', async () => {
  const f = await fake({ mediaType: 'video' });
  try {
    const cfg = f.cfg({ defaults: { video: { model_type: 'ltx2_22B_distilled', resolution: '832x480', guidance_scale: 3 } } });
    await wan.generate(cfg, 'video', { prompt: 'x', resolution: '1280x720', settings: { guidance_scale: 5, num_inference_steps: 8 } });
    const sent = genCall(f).args.settings;
    assert.equal(sent.model_type, 'ltx2_22B_distilled');
    assert.equal(sent.resolution, '1280x720');
    assert.equal(sent.guidance_scale, 5);
    assert.equal(sent.num_inference_steps, 8);
    assert.equal(sent.template, undefined);
  } finally { await f.close(); }
});

test('wan2gp: servers without --mcp-async fall back to a blocking call', async () => {
  const f = await fake({ asyncAllowed: false, mediaType: 'video' });
  try {
    const r = await wan.generate(f.cfg(), 'video', { prompt: 'x' });
    assert.ok(r.video);
    const gens = f.calls.filter((c) => c.name === 'wangp_generate');
    assert.equal(gens.length, 2);
    assert.equal(gens[0].args.wait, false);
    assert.equal(gens[1].args.wait, true);
    assert.ok(gens[1].args.timeout_s >= 30);
  } finally { await f.close(); }
});

test('wan2gp: timeout cancels the server-side job instead of leaving the session busy', async () => {
  const f = await fake({ pollsBeforeDone: 100000, mediaType: 'video' });
  try {
    await assert.rejects(() => wan.generate(f.cfg({ timeoutMs: 150 }), 'video', { prompt: 'x' }), /timed out.*cancelled it on the server/);
    assert.ok(f.calls.some((c) => c.name === 'wangp_session' && c.args.action === 'cancel_job' && c.args.arguments.job_id === 'job-1'));
  } finally { await f.close(); }
});

test('wan2gp: video start_image is uploaded to the server gallery and referenced by media id', async () => {
  const f = await fake({ mediaType: 'video' });
  try {
    fs.mkdirSync(path.join(ctx.dir, 'in'), { recursive: true });
    fs.writeFileSync(path.join(ctx.dir, 'in', 'frame.png'), PNG);
    await wan.generate(f.cfg(), 'video', { prompt: 'animate it', start_image: 'in/frame.png' });
    assert.equal(f.uploads.length, 1);
    assert.equal(f.uploads[0].bytes, PNG.length);
    assert.equal(f.uploads[0].type, 'image/png');
    assert.deepEqual(genCall(f).args.settings.image_start, ['up1']);
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x', start_image: 'in/missing.png' }), /not found in the workspace/);
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x', start_image: '../../etc/passwd' }), /./);
  } finally { await f.close(); }
});

test('wan2gp: a failed job surfaces the server error', async () => {
  const f = await fake({ failJob: true });
  try {
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x' }), /generation failed.*CUDA out of memory/);
  } finally { await f.close(); }
});

test('wan2gp: audio has no default model and says what to do', async () => {
  const f = await fake({ mediaType: 'audio' });
  try {
    await assert.rejects(() => wan.generate(f.cfg(), 'audio', { prompt: 'calm piano' }), /wan2gp_models/);
    const r = await wan.generate(f.cfg(), 'audio', { prompt: 'calm piano', model_type: 'some_audio_model', seconds: 12 });
    assert.match(r.audio, /\.wav$/);
    assert.equal(genCall(f).args.settings.duration_seconds, 12);
    assert.equal(genCall(f).args.settings.image_mode, undefined);
  } finally { await f.close(); }
});

test('wan2gp: argument validation', async () => {
  const f = await fake();
  try {
    const bad = (a, re) => assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x', ...a }), re);
    await bad({ resolution: 'big' }, /resolution must look like/);
    await bad({ seed: 1.5 }, /seed must be an integer/);
    await bad({ seconds: 9999 }, /seconds must be between/);
    await bad({ fps: 0 }, /fps must be between/);
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: '  ' }), /prompt is required/);
    assert.equal(f.calls.filter((c) => c.name === 'wangp_generate').length, 0); // nothing was submitted
  } finally { await f.close(); }
});

test('wan2gp: Bearer token is sent; a wrong/missing one gives an actionable 401 message', async () => {
  const f = await fake({ token: 's3cret', mediaType: 'image' });
  try {
    const ok = await wan.generate(f.cfg(), 'image', { prompt: 'x', model_type: 'm' });
    assert.ok(ok.image);
    wan.close();
    const noTok = await wan.status({ wan2gp: { enabled: true, url: f.url } });
    assert.equal(noTok.ok, false);
    assert.match(noTok.error, /401/);
    assert.match(noTok.error, /OAuth/);
  } finally { await f.close(); }
});

test('wan2gp: older v1 servers (wangp_get_job / wangp_create_gallery_download) work too', async () => {
  const f = await fake({ v1: true, mediaType: 'video' });
  try {
    const s = await wan.status(f.cfg());
    assert.equal(s.apiVersion, '1');
    const r = await wan.generate(f.cfg(), 'video', { prompt: 'x', model_type: 'wan_t2v' });
    assert.deepEqual(read(r.video), MP4);
    assert.deepEqual(genCall(f).args.source.model_type, 'wan_t2v');
    assert.ok(f.calls.some((c) => c.name === 'wangp_get_job'));
    // v1 has no templates: a model is mandatory
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x' }), /no video model chosen/);
  } finally { await f.close(); }
});

test('wan2gp: listModels uses the v2 search form when filtering by kind', async () => {
  const f = await fake();
  try {
    const r = await wan.listModels(f.cfg(), { kind: 'video', query: 'ltx' });
    assert.equal(r.models.models[0].model_type, 'ltx2_22B_distilled');
    const c = f.calls.find((x) => x.name === 'wangp_models');
    assert.deepEqual(c.args, { action: 'search', arguments: { query: 'ltx', filters: { main_output: 'video' }, limit: 15 } });
    await assert.rejects(() => wan.listModels(f.cfg(), { kind: 'music' }), /kind must be one of/);
  } finally { await f.close(); }
});

test('wan2gp: aborting the agent turn interrupts a running long-poll and cancels the job on the server', async () => {
  const f = await fake({ slowPoll: 5000 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x' }, { signal: ac.signal }), /cancelled/);
    assert.ok(Date.now() - t0 < 3000, 'must not wait for the 5 s poll to finish');
    assert.ok(f.calls.some((c) => c.name === 'wangp_session' && c.args.action === 'cancel_job' && c.args.arguments.job_id === 'job-1'));
  } finally { await f.close(); }
});

test('wan2gp: aborting during a v1 poll sleep also cancels the job', async () => {
  const f = await fake({ v1: true, pollsBeforeDone: 1000 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(() => wan.generate(f.cfg({ pollIntervalMs: 2000 }), 'video', { prompt: 'x', model_type: 'm' }, { signal: ac.signal }), /cancelled/);
    assert.ok(f.calls.some((c) => c.name === 'wangp_cancel_job' && c.args.job_id === 'job-1'));
  } finally { await f.close(); }
});

test('wan2gp: download refuses redirects so the Bearer token is not forwarded off-server', async () => {
  const f = await fake({ token: 's3cret', redirectDownload: true, mediaType: 'video' });
  try {
    await assert.rejects(() => wan.generate(f.cfg(), 'video', { prompt: 'x' }), /refused redirect/);
  } finally { await f.close(); }
});

test('wan2gp: server-reported absolute paths are never copied from the local disk', async () => {
  const secret = path.join(ctx.dir, 'secret.txt');
  fs.writeFileSync(secret, 'local-secret');
  const f = await fake({ omitId: true, localPath: secret, mediaType: 'video' });
  try {
    const r = await wan.generate(f.cfg(), 'video', { prompt: 'x' });
    assert.deepEqual(read(r.video), MP4);
    assert.notEqual(read(r.video).toString(), 'local-secret');
    assert.ok(f.calls.some((c) => c.args.action === 'create_file_download' && c.args.arguments.source === secret));
  } finally { await f.close(); }
});

test('wan2gp: a stuck session can be inspected and cancelled with recovery tools', async () => {
  const f = await fake({ busyJobId: 'stuck-1', mediaType: 'video' });
  try {
    const cfg = f.cfg();
    await assert.rejects(() => wan.generate(cfg, 'video', { prompt: 'x' }), /already has a generation in progress/);
    const s = await platform.executeTool('wan2gp_job_status', JSON.stringify({ job_id: 'stuck-1' }), { cfg });
    assert.equal(s.error, false);
    assert.match(s.content, /stuck-1/);
    const c = await platform.executeTool('wan2gp_cancel', JSON.stringify({ job_id: 'stuck-1' }), { cfg });
    assert.equal(c.error, false);
    const r = await wan.generate(cfg, 'video', { prompt: 'x', model_type: 'm' });
    assert.ok(r.video);
  } finally { await f.close(); }
});

/* ---------- tool wiring, permissions, config ---------- */

test('wan2gp tools: registered with the right permission categories and reachable through executeTool', async () => {
  const names = Object.fromEntries(platform.TOOLS.map((t) => [t.name, t.category]));
  assert.equal(names.image_generate, 'bash');
  assert.equal(names.video_generate, 'bash');
  assert.equal(names.audio_generate, 'bash');
  assert.equal(names.wan2gp_models, 'read');
  assert.equal(names.wan2gp_job_status, 'read');
  assert.equal(names.wan2gp_cancel, 'bash');
  const off = await platform.executeTool('image_generate', JSON.stringify({ prompt: 'x' }), { cfg: {} });
  assert.equal(off.error, true);
  assert.match(off.content, /not enabled/);
  const f = await fake({ mediaType: 'image' });
  try {
    const r = await platform.executeTool('image_generate', JSON.stringify({ prompt: 'logo', model_type: 'm' }), { cfg: f.cfg() });
    assert.equal(r.error, false);
    assert.match(JSON.parse(r.content).image, /^generated/);
    const m = await platform.executeTool('wan2gp_models', JSON.stringify({ kind: 'video' }), { cfg: f.cfg() });
    assert.equal(m.error, false);
    assert.match(m.content, /ltx2_22B_distilled/);
  } finally { await f.close(); }
});

test('wan2gp config: token and header secrets are masked for the browser and survive a save round-trip', () => {
  const { saveConfig, loadConfig } = ctx.cfg;
  saveConfig({ wan2gp: { enabled: true, url: 'http://gpu:7866/mcp', token: 'abcd-1234-secret', headers: { 'X-Key': 'hunter2' } } });
  const masked = llm.maskConfig(loadConfig());
  assert.equal(masked.wan2gp.token, '••••cret');
  assert.equal(masked.wan2gp.headers['X-Key'], '••••');
  assert.ok(!JSON.stringify(masked).includes('abcd-1234-secret'));
  assert.ok(!JSON.stringify(masked).includes('hunter2'));
  // the UI sends the masked values back: the stored secrets must be kept
  saveConfig({ wan2gp: { token: masked.wan2gp.token, headers: masked.wan2gp.headers, defaults: { image: { model_type: 'flux' } } } });
  const after = loadConfig().wan2gp;
  assert.equal(after.token, 'abcd-1234-secret');
  assert.equal(after.headers['X-Key'], 'hunter2');
  assert.equal(after.url, 'http://gpu:7866/mcp');
  assert.equal(after.defaults.image.model_type, 'flux');
  assert.equal(after.enabled, true);
});
