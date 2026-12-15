'use strict';

// Provider-native image/video generation (lib/mediagen.js) against in-process FAKE provider servers that follow the
// documented wire formats (OpenAI-compatible, Gemini native, OpenRouter). No network, no API keys, no GPU.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers');

const ctx = setup();
const config = require('../lib/config');
const mg = require('../lib/mediagen');
const platform = require('../lib/platform-tools');
const wan = require('../lib/wan2gp');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const MP4 = Buffer.from('000000186674797069736f6d0000020069736f6d', 'hex');
const PNG_B64 = PNG.toString('base64');
const MP4_B64 = MP4.toString('base64');

/** opts: { imageUrl, redirectTo, pollsBeforeDone, failJob, failVideoCreate } */
function fake(opts = {}) {
  const calls = [];
  let polls = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      const ct = String(req.headers['content-type'] || '');
      const rec = { method: req.method, path: url.pathname, search: url.search, auth: req.headers.authorization, gkey: req.headers['x-goog-api-key'], ct, raw, json: ct.includes('json') && raw.length ? JSON.parse(raw.toString('utf8')) : null };
      calls.push(rec);
      const json = (obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const p = url.pathname;
      const m = req.method;
      const jobState = (idKey) => {
        polls++;
        if (opts.failJob) return { id: idKey, status: 'failed', error: { message: 'content policy' } };
        return polls <= (opts.pollsBeforeDone == null ? 1 : opts.pollsBeforeDone) ? { id: idKey, status: 'in_progress', progress: 10 } : { id: idKey, status: 'completed' };
      };
      // ---- OpenAI-compatible
      if (m === 'POST' && p === '/v1/images/generations') return json(opts.imageUrl ? { data: [{ url: opts.imageUrl }] } : { data: [{ b64_json: PNG_B64 }] });
      if (m === 'POST' && p === '/v1/images/edits') return json({ data: [{ b64_json: PNG_B64 }] });
      if (m === 'POST' && p === '/v1/videos') return opts.failVideoCreate ? json({ error: { message: 'size not supported' } }, 400) : json({ id: 'video_1', status: 'queued' });
      if (m === 'GET' && p === '/v1/videos/video_1') return json(jobState('video_1'));
      if (m === 'GET' && p === '/v1/videos/video_1/content') { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(MP4); }
      if (m === 'DELETE' && p === '/v1/videos/video_1') return json({ deleted: true });
      if (m === 'GET' && p === '/files/a.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
      if (m === 'GET' && p === '/files/redirect') { res.writeHead(302, { location: opts.redirectTo || '/files/a.png' }); return res.end(); }
      // ---- Gemini native (the provider endpoint is .../v1beta/openai, the native API lives one level up)
      if (m === 'POST' && p === '/v1beta/models/gemini-img:generateContent') {
        return json({ candidates: [{ content: { parts: [{ text: 'here you go' }, { inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }] });
      }
      if (m === 'POST' && p === '/v1beta/models/gemini-blocked:generateContent') return json({ promptFeedback: { blockReason: 'SAFETY' } });
      if (m === 'POST' && p === '/v1beta/interactions') {
        return json({ id: 'i1', status: 'completed', steps: [{ type: 'user_input' }, { type: 'thought', content: [{ type: 'thought', text: '…' }] }, { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: MP4_B64 }] }] });
      }
      // ---- OpenRouter
      if (m === 'POST' && p === '/api/v1/chat/completions') {
        if (rec.json.model === 'img-only') return json({ error: { message: 'this model does not support chat completions' } }, 400);
        return json({ choices: [{ message: { content: '', images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }] });
      }
      if (m === 'POST' && p === '/api/v1/images') return json({ data: [{ b64_json: PNG_B64 }] });
      if (m === 'POST' && p === '/api/v1/videos') return json({ id: 'gen-1', status: 'pending', polling_url: '/api/v1/videos/gen-1' }, 202);
      if (m === 'GET' && p === '/api/v1/videos/gen-1') {
        const s = jobState('gen-1');
        return json(s.status === 'completed' ? { ...s, unsigned_urls: ['/api/v1/videos/gen-1/content?index=0'], urls: ['https://storage.invalid/x.mp4?token=1'] } : s);
      }
      if (m === 'GET' && p === '/api/v1/videos/gen-1/content') { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(MP4); }
      // ---- Audio (OpenAI-compatible / Gemini)
      if (m === 'POST' && p === '/v1/audio/speech') { res.writeHead(200, { 'content-type': 'audio/mpeg' }); return res.end(Buffer.from('ID3FAKEAUDIO')); }
      if (m === 'POST' && p === '/v1beta/models/gemini-audio:generateContent') {
        return json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: Buffer.from('RIFFFAKEWAVE').toString('base64') } }] } }] });
      }
      if (m === 'POST' && p === '/api/v1/audio/speech') { res.writeHead(200, { 'content-type': 'audio/mpeg' }); return res.end(Buffer.from('ID3ORAUDIO')); }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found: ' + m + ' ' + p);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({
      port, calls, origin: `http://127.0.0.1:${port}`,
      last: (method, p) => [...calls].reverse().find((c) => c.method === method && c.path === p),
      count: (method, p) => calls.filter((c) => c.method === method && c.path === p).length,
      close: () => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }),
    });
  }));
}

const cfgFor = (f, over = {}) => ({
  providers: {
    oai: { type: 'openai', endpoint: `${f.origin}/v1`, apiKey: 'sk-test' },
    gem: { type: 'openai', endpoint: `${f.origin}/v1beta/openai`, apiKey: 'g-test' },
    or: { type: 'openai', endpoint: `${f.origin}/api/v1`, apiKey: 'or-test' },
    claude: { type: 'anthropic', endpoint: 'https://api.anthropic.com', apiKey: 'x' },
    local: { type: 'ollama', endpoint: 'http://127.0.0.1:11434' },
  },
  imageGen: { backend: 'provider', model: 'oai/gpt-image-1', api: 'openai' },
  videoGen: { backend: 'provider', model: 'oai/sora-test', api: 'openai', pollIntervalMs: 50, timeoutMs: 20000 },
  audioGen: { backend: 'provider', model: 'oai/gpt-4o-mini-tts', api: 'openai' },
  ...over,
});

const read = (rel) => fs.readFileSync(path.join(ctx.dir, rel));
const writePng = (rel) => { const abs = path.join(ctx.dir, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, PNG); return rel; };

/* ---------- pure helpers ---------- */

test('mediagen: aspect + size snapping', () => {
  assert.equal(mg.aspectOf('1280x720'), '16:9');
  assert.equal(mg.aspectOf('720x1280'), '9:16');
  assert.equal(mg.aspectOf('1024x1024'), '1:1');
  assert.equal(mg.aspectOf(''), '');
  assert.equal(mg.snapImageSize('gpt-image-1', '1920x1080'), '1536x1024');
  assert.equal(mg.snapImageSize('gpt-image-1', '1080x1920'), '1024x1536');
  assert.equal(mg.snapImageSize('gpt-image-1', '800x800'), '1024x1024');
  assert.equal(mg.snapImageSize('dall-e-3', '1920x1080'), '1792x1024');
  assert.equal(mg.snapImageSize('dall-e-2', '700x700'), '512x512');
  assert.equal(mg.snapImageSize('some-flux-model', '832x1216'), '832x1216');   // unknown model: untouched
  assert.equal(mg.snapImageSize('gpt-image-1', ''), '');
  assert.equal(mg.snapVideoSize('sora-2', '1920x1080', ''), '1280x720');
  assert.equal(mg.snapVideoSize('sora-2', '', '9:16'), '720x1280');
  assert.equal(mg.snapVideoSize('other-video', '640x360', ''), '640x360');
});

test('mediagen: vetUrl keeps the API key on the provider origin only and refuses private/non-HTTPS hosts', () => {
  const p = { endpoint: 'https://api.example.com/v1' };
  assert.deepEqual([mg.vetUrl(p, '/files/x').url.href, mg.vetUrl(p, '/files/x').auth], ['https://api.example.com/files/x', true]);
  assert.equal(mg.vetUrl(p, 'https://api.example.com/other').auth, true);
  assert.equal(mg.vetUrl(p, 'https://cdn.example.net/a.mp4').auth, false);
  assert.equal(mg.vetUrl(p, '//cdn.example.net/a.mp4').auth, false);
  assert.throws(() => mg.vetUrl(p, 'http://cdn.example.net/a.mp4'), /non-HTTPS/);
  assert.throws(() => mg.vetUrl(p, 'https://10.0.0.5/a.mp4'), /private/);
  assert.throws(() => mg.vetUrl(p, 'https://localhost/a.mp4'), /private/);
  assert.throws(() => mg.vetUrl(p, 'https://[::1]/a.mp4'), /private/);
  assert.throws(() => mg.vetUrl(p, 'https://printer.local/a.mp4'), /private/);
});

test('mediagen: collectImages reads data[], images[] and chat message images', () => {
  assert.equal(mg.collectImages({ data: [{ b64_json: 'AAAA' }, { url: 'https://x/y.png' }] }).length, 2);
  assert.equal(mg.collectImages({ choices: [{ message: { images: [{ image_url: { url: 'data:image/png;base64,AAAA' } }] } }] })[0].dataUrl, 'data:image/png;base64,AAAA');
  assert.equal(mg.collectImages({ images: ['https://x/y.png'] })[0].url, 'https://x/y.png');
  assert.deepEqual(mg.collectImages({}), []);
});

test('mediagen: provider wire format comes from the endpoint, with clear errors for providers that cannot generate', () => {
  const gem = { id: 'g', type: 'openai', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai' };
  assert.equal(mg.apiFor(gem, 'auto', 'image'), 'gemini');
  assert.equal(mg.baseUrl(gem, 'gemini'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(mg.baseUrl({ id: 'g', endpoint: 'https://generativelanguage.googleapis.com' }, 'gemini'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(mg.apiFor({ id: 'o', type: 'openai', endpoint: 'https://openrouter.ai/api/v1' }, 'auto', 'video'), 'openrouter');
  assert.equal(mg.apiFor({ id: 'x', type: 'openai', endpoint: 'https://gateway.example/v1' }, 'auto', 'image'), 'openai');
  assert.equal(mg.apiFor({ id: 'x', type: 'openai', endpoint: 'https://gateway.example/v1' }, 'gemini', 'image'), 'gemini');
  assert.throws(() => mg.apiFor({ id: 'c', type: 'anthropic', endpoint: 'https://api.anthropic.com' }, 'auto', 'image'), /Anthropic has no image generation/);
  assert.throws(() => mg.apiFor({ id: 'l', type: 'ollama', endpoint: 'http://127.0.0.1:11434' }, 'auto', 'video'), /native Ollama/);
  assert.equal(mg.baseUrl({ id: 'l', type: 'ollama', endpoint: 'http://127.0.0.1:11434' }, 'openai'), 'http://127.0.0.1:11434/v1');
});

test('mediagen: backend routing (auto = Wan2GP when enabled, else the provider model)', () => {
  assert.equal(mg.chooseBackend({}, 'image', {}), 'none');
  assert.equal(mg.chooseBackend({ imageGen: { model: 'oai/m' } }, 'image', {}), 'provider');
  assert.equal(mg.chooseBackend({ wan2gp: { enabled: true }, imageGen: { model: 'oai/m' } }, 'image', {}), 'wan2gp');
  assert.equal(mg.chooseBackend({ wan2gp: { enabled: true }, imageGen: { backend: 'provider' } }, 'image', {}), 'provider');
  assert.equal(mg.chooseBackend({ imageGen: { backend: 'wan2gp', model: 'oai/m' } }, 'image', {}), 'wan2gp');
  assert.equal(mg.chooseBackend({ wan2gp: { enabled: true } }, 'video', { backend: 'provider' }), 'provider');
  assert.equal(mg.chooseBackend({}, 'video', { model_type: 'oai/sora' }), 'provider');
  assert.equal(mg.settingsOf({ imageGen: { backend: 'nope', api: 'nope' } }, 'image').backend, 'auto');
});

/* ---------- images ---------- */

test('mediagen image (OpenAI-compatible): b64 result is saved, size snapped, key sent, gpt-image gets no response_format', async () => {
  const f = await fake();
  try {
    const r = await mg.generate(cfgFor(f), 'image', { prompt: 'A red fox, flat logo', resolution: '1600x900', negative_prompt: 'text' });
    assert.equal(r.ok, true);
    assert.match(r.image, /^generated\/image\/.+\.png$/);
    assert.equal(r.provider, 'oai'); assert.equal(r.api, 'openai'); assert.equal(r.model, 'oai/gpt-image-1');
    assert.deepEqual(read(r.image), PNG);
    const c = f.last('POST', '/v1/images/generations');
    assert.equal(c.auth, 'Bearer sk-test');
    assert.equal(c.json.model, 'gpt-image-1'); assert.equal(c.json.size, '1536x1024'); assert.equal(c.json.n, 1);
    assert.equal(c.json.response_format, undefined);
    assert.match(c.json.prompt, /red fox[\s\S]*Avoid: text/);
    await mg.generate(cfgFor(f, { imageGen: { backend: 'provider', model: 'oai/dall-e-3', api: 'openai' } }), 'image', { prompt: 'x' });
    assert.equal(f.last('POST', '/v1/images/generations').json.response_format, 'b64_json');
  } finally { await f.close(); }
});

test('mediagen image (OpenAI-compatible): reference images go to /images/edits as multipart', async () => {
  const f = await fake();
  try {
    writePng('refs/a.png'); writePng('refs/b.png');
    const r = await mg.generate(cfgFor(f), 'image', { prompt: 'combine', reference_images: ['refs/a.png', 'refs/b.png'] });
    assert.match(r.image, /^generated\/image\//);
    const c = f.last('POST', '/v1/images/edits');
    assert.match(c.ct, /^multipart\/form-data; boundary=/);
    const body = c.raw.toString('latin1');
    assert.match(body, /name="model"\r\n\r\ngpt-image-1/);
    assert.equal((body.match(/name="image\[\]"/g) || []).length, 2);
    await assert.rejects(() => mg.generate(cfgFor(f), 'image', { prompt: 'x', reference_images: ['refs/missing.png'] }), /not found in the workspace/);
  } finally { await f.close(); }
});

test('mediagen image: a URL answer is downloaded (key only on the provider origin); foreign hosts are refused', async () => {
  const f = await fake({ imageUrl: '/files/redirect' });
  try {
    const r = await mg.generate(cfgFor(f), 'image', { prompt: 'via url' });   // relative URL -> provider origin, one redirect inside it
    assert.deepEqual(read(r.image), PNG);
    assert.equal(f.last('GET', '/files/a.png').auth, 'Bearer sk-test');
  } finally { await f.close(); }
  const other = await fake();
  const f2 = await fake({ imageUrl: `${other.origin}/files/a.png` });
  try {
    await assert.rejects(() => mg.generate(cfgFor(f2), 'image', { prompt: 'x' }), /non-HTTPS/);
    assert.equal(other.calls.length, 0);          // nothing was fetched from the foreign host
  } finally { await f2.close(); await other.close(); }
  const f3 = await fake({ imageUrl: '/files/redirect', redirectTo: 'https://10.1.2.3/steal' });
  try {
    await assert.rejects(() => mg.generate(cfgFor(f3), 'image', { prompt: 'x' }), /private/);
  } finally { await f3.close(); }
});

test('mediagen image (Gemini): generateContent with IMAGE modality, native key header, aspect ratio and reference inlineData', async () => {
  const f = await fake();
  try {
    const cfg = cfgFor(f, { imageGen: { backend: 'provider', model: 'gem/gemini-img', api: 'auto' } });
    cfg.providers.gem.endpoint = `${f.origin}/v1beta/openai`;
    cfg.imageGen.api = 'gemini';
    writePng('refs/g.png');
    const r = await mg.generate(cfg, 'image', { prompt: 'a lighthouse', resolution: '1280x720', reference_images: ['refs/g.png'] });
    assert.match(r.image, /\.png$/); assert.equal(r.api, 'gemini');
    const c = f.last('POST', '/v1beta/models/gemini-img:generateContent');
    assert.equal(c.gkey, 'g-test'); assert.equal(c.auth, undefined);
    assert.deepEqual(c.json.generationConfig.responseModalities, ['IMAGE']);
    assert.equal(c.json.generationConfig.imageConfig.aspectRatio, '16:9');
    assert.equal(c.json.contents[0].parts[0].text, 'a lighthouse');
    assert.equal(c.json.contents[0].parts[1].inlineData.mimeType, 'image/png');
    await assert.rejects(() => mg.generate({ ...cfg, imageGen: { ...cfg.imageGen, model: 'gem/gemini-blocked' } }, 'image', { prompt: 'x' }), /SAFETY/);
  } finally { await f.close(); }
});

test('mediagen image (OpenRouter): chat modalities, with a fallback to /images for image-only models', async () => {
  const f = await fake();
  try {
    const cfg = cfgFor(f, { imageGen: { backend: 'provider', model: 'or/google/some-image', api: 'openrouter' } });
    const r = await mg.generate(cfg, 'image', { prompt: 'a cat', resolution: '1024x1024' });
    assert.deepEqual(read(r.image), PNG);
    const c = f.last('POST', '/api/v1/chat/completions');
    assert.deepEqual(c.json.modalities, ['image', 'text']); assert.equal(c.json.image_config.aspect_ratio, '1:1');
    assert.equal(c.json.model, 'google/some-image');
    const r2 = await mg.generate({ ...cfg, imageGen: { ...cfg.imageGen, model: 'or/img-only' } }, 'image', { prompt: 'a dog' });
    assert.deepEqual(read(r2.image), PNG);
    assert.equal(f.count('POST', '/api/v1/images'), 1);
  } finally { await f.close(); }
});

/* ---------- videos ---------- */

test('mediagen video (OpenAI-compatible jobs): create -> poll -> content download', async () => {
  const f = await fake({ pollsBeforeDone: 2 });
  try {
    const r = await mg.generate(cfgFor(f), 'video', { prompt: 'waves at dusk', seconds: 7, resolution: '1920x1080' });
    assert.match(r.video, /^generated\/video\/.+\.mp4$/);
    assert.deepEqual(read(r.video), MP4);
    assert.equal(r.job_id, 'video_1');
    const c = f.last('POST', '/v1/videos');
    assert.equal(c.json.model, 'sora-test'); assert.equal(c.json.seconds, '8'); assert.equal(c.json.size, '1280x720');
    assert.ok(f.count('GET', '/v1/videos/video_1') >= 3);
    assert.equal(f.last('GET', '/v1/videos/video_1/content').auth, 'Bearer sk-test');
  } finally { await f.close(); }
});

test('mediagen video (OpenAI-compatible jobs): start_image is sent as input_reference; failures carry the provider message', async () => {
  const f = await fake();
  try {
    writePng('frames/start.png');
    await mg.generate(cfgFor(f), 'video', { prompt: 'animate', start_image: 'frames/start.png' });
    const c = f.last('POST', '/v1/videos');
    assert.match(c.ct, /^multipart\/form-data/);
    assert.match(c.raw.toString('latin1'), /name="input_reference"; filename="start.png"/);
  } finally { await f.close(); }
  const bad = await fake({ failJob: true });
  try {
    await assert.rejects(() => mg.generate(cfgFor(bad), 'video', { prompt: 'x' }), /video job video_1 failed: content policy/);
  } finally { await bad.close(); }
  const rej = await fake({ failVideoCreate: true });
  try {
    await assert.rejects(() => mg.generate(cfgFor(rej), 'video', { prompt: 'x' }), /size not supported/);
  } finally { await rej.close(); }
});

test('mediagen video: abort and timeout cancel the provider job and report its id', async () => {
  const f = await fake({ pollsBeforeDone: 1e9 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    await assert.rejects(() => mg.generate(cfgFor(f), 'video', { prompt: 'x' }, { signal: ac.signal }), /cancelled \(job video_1: cancelled it at the provider\)/);
    assert.equal(f.count('DELETE', '/v1/videos/video_1'), 1);
    const cfg = cfgFor(f);
    cfg.videoGen.timeoutMs = 300;
    await assert.rejects(() => mg.generate(cfg, 'video', { prompt: 'x' }), /timed out[\s\S]*job video_1[\s\S]*cancelled it at the provider/);
    assert.equal(f.count('DELETE', '/v1/videos/video_1'), 2);
  } finally { await f.close(); }
});

test('mediagen video (OpenRouter): submit -> polling_url -> authenticated unsigned download; aspect, duration and frames are sent', async () => {
  const f = await fake({ pollsBeforeDone: 1 });
  try {
    const cfg = cfgFor(f, { videoGen: { backend: 'provider', model: 'or/google/veo-x', api: 'openrouter', pollIntervalMs: 50, timeoutMs: 20000 } });
    writePng('frames/s.png');
    const r = await mg.generate(cfg, 'video', { prompt: 'a bird', resolution: '720x1280', seconds: 6, start_image: 'frames/s.png', settings: { resolution: '720p' } });
    assert.deepEqual(read(r.video), MP4);
    const c = f.last('POST', '/api/v1/videos');
    assert.equal(c.auth, 'Bearer or-test');
    assert.equal(c.json.model, 'google/veo-x'); assert.equal(c.json.aspect_ratio, '9:16'); assert.equal(c.json.duration, 6); assert.equal(c.json.resolution, '720p');
    assert.equal(c.json.frame_images[0].frame_type, 'first_frame');
    const dl = f.last('GET', '/api/v1/videos/gen-1/content');
    assert.equal(dl.auth, 'Bearer or-test'); assert.equal(dl.search, '?index=0');
  } finally { await f.close(); }
});

test('mediagen video (Gemini Omni): interactions request with response_format, base64 mp4 from steps', async () => {
  const f = await fake();
  try {
    const cfg = cfgFor(f, { videoGen: { backend: 'provider', model: 'gem/gemini-omni-1.1-flash', api: 'gemini', timeoutMs: 20000 } });
    const r = await mg.generate(cfg, 'video', { prompt: 'a marble run', resolution: '720x1280' });
    assert.match(r.video, /\.mp4$/); assert.deepEqual(read(r.video), MP4);
    const c = f.last('POST', '/v1beta/interactions');
    assert.equal(c.gkey, 'g-test');
    assert.equal(c.json.model, 'gemini-omni-1.1-flash'); assert.equal(c.json.input, 'a marble run');
    assert.deepEqual(c.json.response_format, { type: 'video', aspect_ratio: '9:16' });
    // the global videoAspect decides when no size is given
    await mg.generate({ ...cfg, videoAspect: '16:9' }, 'video', { prompt: 'again' });
    assert.equal(f.last('POST', '/v1beta/interactions').json.response_format.aspect_ratio, '16:9');
  } finally { await f.close(); }
});

/* ---------- routing, tools, config ---------- */

test('mediagen: nothing configured -> one actionable message; Anthropic / Ollama providers explain themselves', async () => {
  await assert.rejects(() => mg.generate({}, 'image', { prompt: 'x' }), (e) => /not enabled/.test(e.message) && /imageGen/.test(e.message));
  await assert.rejects(() => mg.generate({}, 'video', { prompt: 'x' }), /videoGen/);
  await assert.rejects(() => mg.generate({}, 'audio', { prompt: 'x' }), /audioGen/);
  const f = await fake();
  try {
    await assert.rejects(() => mg.generate(cfgFor(f, { imageGen: { backend: 'provider', model: 'claude/claude-x' } }), 'image', { prompt: 'x' }), /Anthropic has no image/);
    await assert.rejects(() => mg.generate(cfgFor(f, { videoGen: { backend: 'provider', model: 'local/some' } }), 'video', { prompt: 'x' }), /native Ollama/);
    await assert.rejects(() => mg.generate(cfgFor(f, { audioGen: { backend: 'provider', model: 'local/some' } }), 'audio', { prompt: 'x' }), /native Ollama/);
    await assert.rejects(() => mg.generate(cfgFor(f, { imageGen: { backend: 'provider', model: '' } }), 'image', { prompt: 'x' }), /no image model chosen/);
    await assert.rejects(() => mg.generate(cfgFor(f), 'image', { prompt: '  ' }), /prompt is required/);
    await assert.rejects(() => mg.generate(cfgFor(f), 'image', { prompt: 'x', resolution: 'big' }), /resolution must look like/);
  } finally { await f.close(); }
});

test('mediagen: auto prefers Wan2GP when enabled; backend=provider overrides it; no silent fallback', async () => {
  const f = await fake();
  try {
    const cfg = cfgFor(f, { imageGen: { backend: 'auto', model: 'oai/gpt-image-1', api: 'openai' }, wan2gp: { enabled: true, url: 'http://127.0.0.1:1/mcp' } });
    await assert.rejects(() => mg.generate(cfg, 'image', { prompt: 'x' }), /Wan2GP/);              // went to the (unreachable) Wan2GP server
    assert.equal(f.calls.length, 0);                                                                // never fell through to provider
    const r = await mg.generate(cfg, 'image', { prompt: 'x', backend: 'provider' });                // explicit choice wins
    assert.match(r.image, /^generated\/image\//);
  } finally { await f.close(); wan.close(); }
});

test('mediagen tools: image/video/audio dispatch through executeTool and keep the bash permission category', async () => {
  const cats = Object.fromEntries(platform.TOOLS.map((t) => [t.name, t.category]));
  assert.equal(cats.image_generate, 'bash'); assert.equal(cats.video_generate, 'bash'); assert.equal(cats.audio_generate, 'bash');
  const img = platform.TOOLS.find((t) => t.name === 'image_generate');
  const aud = platform.TOOLS.find((t) => t.name === 'audio_generate');
  assert.deepEqual(img.parameters.properties.backend.enum, ['wan2gp', 'provider']);
  assert.deepEqual(aud.parameters.properties.backend.enum, ['wan2gp', 'provider']);
  const off = await platform.executeTool('image_generate', JSON.stringify({ prompt: 'x' }), { cfg: {} });
  assert.equal(off.error, true); assert.match(off.content, /not enabled/); assert.match(off.content, /imageGen/);
  const f = await fake();
  try {
    const r = await platform.executeTool('image_generate', JSON.stringify({ prompt: 'logo' }), { cfg: cfgFor(f) });
    assert.equal(r.error, false);
    assert.match(JSON.parse(r.content).image, /^generated\/image\//);
    const v = await platform.executeTool('video_generate', JSON.stringify({ prompt: 'clip' }), { cfg: cfgFor(f) });
    assert.equal(v.error, false);
    assert.match(JSON.parse(v.content).video, /^generated\/video\//);
    const a = await platform.executeTool('audio_generate', JSON.stringify({ prompt: 'hello world' }), { cfg: cfgFor(f) });
    assert.equal(a.error, false);
    assert.match(JSON.parse(a.content).audio, /^generated\/audio\//);
  } finally { await f.close(); }
});

test('mediagen config: defaults, sanitising save round-trip and the no-network describe()', () => {
  const { saveConfig, loadConfig } = ctx.cfg;
  assert.equal(loadConfig().imageGen.backend, 'auto');
  assert.equal(loadConfig().videoGen.timeoutMs, 1800000);
  assert.equal(loadConfig().audioGen.backend, 'auto');
  assert.equal(config.DEFAULT_CONFIG.imageGen.model, '');
  saveConfig({ imageGen: { backend: 'bogus', model: '  oai/gpt-image-1 ', api: 'zzz', timeoutMs: 'abc', size: '' }, videoGen: { backend: 'provider', model: 'oai/sora-x', seconds: '8', pollIntervalMs: 0 }, audioGen: { backend: 'provider', model: 'oai/gpt-4o-mini-tts', voice: ' alloy ', format: ' mp3 ' } });
  const c = loadConfig();
  assert.equal(c.imageGen.backend, 'auto'); assert.equal(c.imageGen.model, 'oai/gpt-image-1'); assert.equal(c.imageGen.api, 'auto');
  assert.equal(c.imageGen.timeoutMs, 300000);              // invalid value dropped, default applies
  assert.equal(c.videoGen.backend, 'provider'); assert.equal(c.videoGen.seconds, 8);
  assert.equal(c.audioGen.backend, 'provider'); assert.equal(c.audioGen.voice, 'alloy'); assert.equal(c.audioGen.format, 'mp3');
  const d = mg.describe({ providers: { oai: { type: 'openai', endpoint: 'https://gateway.example/v1', apiKey: 'k' } }, imageGen: { model: 'oai/gpt-image-1' }, videoGen: {}, audioGen: { model: 'oai/gpt-4o-mini-tts' } });
  assert.equal(d.image.backend, 'provider'); assert.equal(d.image.provider, 'oai'); assert.equal(d.image.api, 'openai'); assert.equal(d.image.hasApiKey, true);
  assert.equal(d.video.backend, 'none');
  assert.equal(d.audio.backend, 'provider'); assert.equal(d.audio.model, 'gpt-4o-mini-tts');
  const e = mg.describe({ providers: { claude: { type: 'anthropic', endpoint: 'https://api.anthropic.com' } }, imageGen: { model: 'claude/x' } });
  assert.match(e.image.error, /Anthropic/);
});

test('mediagen audio (OpenAI-compatible /audio/speech): binary response saved, voice/format sent', async () => {
  const f = await fake();
  try {
    const r = await mg.generate(cfgFor(f), 'audio', { prompt: 'hello there', voice: 'alloy', format: 'mp3' });
    assert.equal(r.ok, true);
    assert.match(r.audio, /^generated\/audio\/.+\.(mp3|mpeg)$/);
    assert.equal(read(r.audio).toString('utf8'), 'ID3FAKEAUDIO');
    const c = f.last('POST', '/v1/audio/speech');
    assert.equal(c.auth, 'Bearer sk-test');
    assert.equal(c.json.model, 'gpt-4o-mini-tts');
    assert.equal(c.json.input, 'hello there');
    assert.equal(c.json.voice, 'alloy');
    assert.equal(c.json.response_format, 'mp3');
  } finally { await f.close(); }
});

test('mediagen audio (Gemini): generateContent AUDIO modality returns inline audio', async () => {
  const f = await fake();
  try {
    const cfg = cfgFor(f, { audioGen: { backend: 'provider', model: 'gem/gemini-audio', api: 'gemini' } });
    const r = await mg.generate(cfg, 'audio', { prompt: 'read this aloud', voice: 'Kore' });
    assert.match(r.audio, /^generated\/audio\/.+\.(wav|mp3|bin)$/);
    assert.equal(read(r.audio).toString('utf8'), 'RIFFFAKEWAVE');
    const c = f.last('POST', '/v1beta/models/gemini-audio:generateContent');
    assert.equal(c.gkey, 'g-test');
    assert.deepEqual(c.json.generationConfig.responseModalities, ['AUDIO']);
    assert.equal(c.json.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
  } finally { await f.close(); }
});

test('mediagen audio: auto routes to Wan2GP when enabled and to provider when configured; no silent fallback', async () => {
  const f = await fake();
  try {
    const cfgWan = cfgFor(f, { wan2gp: { enabled: true, url: 'http://127.0.0.1:1/mcp' }, audioGen: { backend: 'auto', model: 'oai/gpt-4o-mini-tts' } });
    await assert.rejects(() => mg.generate(cfgWan, 'audio', { prompt: 'x' }), /Wan2GP/);
    assert.equal(f.count('POST', '/v1/audio/speech'), 0);
    const cfgProv = cfgFor(f, { audioGen: { backend: 'provider', model: 'oai/gpt-4o-mini-tts', api: 'openai' } });
    const r = await mg.generate(cfgProv, 'audio', { prompt: 'hi' });
    assert.match(r.audio, /^generated\/audio\//);
  } finally { await f.close(); wan.close(); }
});

test('mediagen separate provider: own endpoint + key per kind, plain model id, no Providers-list entry needed', async () => {
  const f = await fake();
  try {
    const sep = { providers: {}, imageGen: { backend: 'provider', custom: true, endpoint: `${f.origin}/v1`, apiKey: 'img-key', model: 'gpt-image-1', api: 'openai' },
      videoGen: { backend: 'provider', model: 'oai/sora-test' }, audioGen: { backend: 'provider', custom: true, model: 'gpt-4o-mini-tts' } };
    const r = await mg.generate(sep, 'image', { prompt: 'a fox' });
    assert.equal(r.ok, true); assert.equal(r.provider, 'image-custom'); assert.equal(r.model, 'image-custom/gpt-image-1');
    const c = f.last('POST', '/v1/images/generations');
    assert.equal(c.auth, 'Bearer img-key'); assert.equal(c.json.model, 'gpt-image-1');
    // a model id that itself contains a slash is NOT split into provider/model in separate-provider mode
    const d = mg.describe({ providers: {}, imageGen: { backend: 'provider', custom: true, endpoint: 'https://openrouter.ai/api/v1', apiKey: 'k', model: 'google/gemini-2.5-flash-image' } });
    assert.equal(d.image.separateProvider, true); assert.equal(d.image.model, 'google/gemini-2.5-flash-image'); assert.equal(d.image.api, 'openrouter'); assert.equal(d.image.hasApiKey, true);
    // ticked but no endpoint -> clear error; audio with custom and no endpoint
    assert.match(mg.describe(sep).audio.error, /no endpoint/);
    // video (custom off) still goes through the Providers list (here: none configured -> default provider)
    assert.ok(mg.describe(sep).video.error);
  } finally { await f.close(); }
});

test('mediagen separate provider: config save keeps the secret when the browser sends the mask back, and maskConfig hides it', () => {
  const { saveConfig, loadConfig } = ctx.cfg;
  const llm = require('../lib/llm');
  saveConfig({ imageGen: { custom: true, endpoint: ' https://api.example.com/v1/ ', apiKey: ' secret-key-1234 ', model: 'm' } });
  let c = loadConfig();
  assert.equal(c.imageGen.custom, true); assert.equal(c.imageGen.endpoint, 'https://api.example.com/v1'); assert.equal(c.imageGen.apiKey, 'secret-key-1234');
  assert.equal(llm.maskConfig(c).imageGen.apiKey, '••••1234');
  saveConfig({ imageGen: { ...llm.maskConfig(c).imageGen } });   // mask sent back unchanged
  assert.equal(loadConfig().imageGen.apiKey, 'secret-key-1234');
  saveConfig({ imageGen: { custom: false, endpoint: 'not-a-url', apiKey: '' } });
  c = loadConfig();
  assert.equal(c.imageGen.custom, false); assert.ok(!c.imageGen.endpoint); assert.ok(!c.imageGen.apiKey);
});

test('mediagen listModels: OpenAI-compatible (name-filtered, falls back to all), Gemini and OpenRouter shapes, key sent', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, gkey: req.headers['x-goog-api-key'] });
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/oai/v1/models')) return send({ data: [{ id: 'gpt-4o' }, { id: 'gpt-image-1' }, { id: 'dall-e-3' }, { id: 'tts-1' }] });
    if (req.url.startsWith('/plain/v1/models')) return send({ data: [{ id: 'llama3' }, { id: 'qwen' }] });
    if (req.url.startsWith('/gem/v1beta/models')) return send({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-3.1-flash-image-preview' }, { name: 'models/veo-3.0-generate' }] });
    if (req.url.startsWith('/or/api/v1/models')) return send({ data: [{ id: 'a/text', architecture: { output_modalities: ['text'] } }, { id: 'b/img', architecture: { output_modalities: ['text', 'image'] } }] });
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const o = `http://127.0.0.1:${srv.address().port}`;
  try {
    const a = await mg.listModels('image', { endpoint: `${o}/oai/v1`, apiKey: 'k1', api: 'openai' });
    assert.deepEqual(a.models, ['dall-e-3', 'gpt-image-1']); assert.equal(a.filtered, true); assert.equal(a.declared, false);
    assert.equal(seen[0].auth, 'Bearer k1');
    const t = await mg.listModels('audio', { endpoint: `${o}/oai/v1`, apiKey: 'k1', api: 'openai' });
    assert.deepEqual(t.models, ['tts-1']);
    const p = await mg.listModels('video', { endpoint: `${o}/plain/v1`, api: 'openai' });
    assert.deepEqual(p.models, ['llama3', 'qwen']); assert.equal(p.filtered, false);   // nothing matched -> all, flagged unfiltered
    const g = await mg.listModels('video', { endpoint: `${o}/gem/v1beta`, apiKey: 'gk', api: 'gemini' });
    assert.deepEqual(g.models, ['veo-3.0-generate']);
    assert.equal(seen.find((x) => x.url.startsWith('/gem')).gkey, 'gk');
    const r = await mg.listModels('image', { endpoint: `${o}/or/api/v1`, api: 'openrouter' });
    assert.deepEqual(r.models, ['b/img']); assert.equal(r.declared, true);
    await assert.rejects(() => mg.listModels('image', { endpoint: '' }), /endpoint/);
    await assert.rejects(() => mg.listModels('text', { endpoint: o }), /unknown media kind/);
  } finally { srv.close(); }
});
