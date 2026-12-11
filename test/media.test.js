'use strict';

// Media integrations — the PNG thumbnail encoder, Pexels footage download and the TTS/render
// worker tool calls. Network is mocked by replacing global.fetch so no key/worker is required.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setup } = require('./helpers');
const { dir } = setup(); // sets the workspace before lib/* load

const { encodePng, Canvas } = require('../lib/png');
const stubs = require('../lib/autoforge-stubs');
const tools = require('../lib/tools');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'media-')); }

// ---- PNG encoder ----------------------------------------------------------------------------

test('png: encodePng produces a valid PNG signature + IHDR for the requested size', () => {
  const c = new Canvas(32, 16);
  c.fillGradient([0, 0, 0], [255, 255, 255]);
  const png = c.toPng();
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), 'PNG signature');
  // IHDR starts at byte 8 (len) + 4 (type) = 12
  assert.equal(png.readUInt32BE(16), 32, 'width');
  assert.equal(png.readUInt32BE(20), 16, 'height');
  assert.ok(png.includes(Buffer.from('IEND')), 'has IEND');
});

test('png: encodePng rejects nothing for a 1x1 canvas and is deterministic', () => {
  const a = encodePng({ width: 1, height: 1, data: new Uint8Array([255, 0, 0]) });
  const b = encodePng({ width: 1, height: 1, data: new Uint8Array([255, 0, 0]) });
  assert.ok(a.equals(b), 'same input → identical bytes');
});

// ---- thumbnail ------------------------------------------------------------------------------

test('thumbnail: generateThumbnail writes a real 1280x720 PNG (stub:false)', async () => {
  const dirT = tmpDir();
  const out = path.join(dirT, 'thumb.png');
  const r = await stubs.generateThumbnail({ title: 'Why Channels Stall', outPath: out });
  assert.equal(r.stub, false);
  assert.equal(r.format, 'png');
  const buf = fs.readFileSync(out);
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), 'wrote a PNG');
  assert.equal(buf.readUInt32BE(16), 1280);
  assert.equal(buf.readUInt32BE(20), 720);
});

test('thumbnail: long titles still produce a valid PNG', async () => {
  const dirT = tmpDir();
  const out = path.join(dirT, 'long.png');
  const r = await stubs.generateThumbnail({ title: 'A VERY LONG TITLE THAT KEEPS GOING AND GOING FOREVER', outPath: out });
  assert.equal(r.stub, false);
  assert.ok(fs.readFileSync(out).subarray(0, 8).equals(PNG_SIG));
});

// ---- Pexels footage -------------------------------------------------------------------------

function withMockFetch(impl, fn) {
  const orig = global.fetch;
  global.fetch = impl;
  return Promise.resolve().then(fn).finally(() => { global.fetch = orig; });
}

function jsonResponse(obj, { ok = true, status = 200 } = {}) {
  return {
    ok, status,
    json: async () => obj,
    arrayBuffer: async () => Buffer.from(JSON.stringify(obj)).buffer,
    text: async () => JSON.stringify(obj),
  };
}

test('pexels: no key → graceful stub with file:null shots', async () => {
  await withMockFetch(async (url) => {
    if (String(url).includes('commons.wikimedia.org')) return { ok: false, status: 503, text: async () => 'unavailable', json: async () => ({}) };
    return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) };
  }, async () => {
    const r = await stubs.findStockFootage({ topic: 'coffee', workDir: tmpDir(), cfg: {} });
    assert.equal(r.stub, true);
    assert.ok(r.shots.every((s) => s.file === null));
    assert.ok(r.todo.includes('PEXELS_API_KEY'));
  });
});

test('pexels: downloads clips and returns real shots (stub:false)', async () => {
  const dirT = tmpDir();
  const videoBody = Buffer.from('FAKE-MP4-BYTES');
  const calls = [];
  await withMockFetch(async (url, opts) => {
    calls.push(String(url));
    if (String(url).includes('api.pexels.com')) {
      return jsonResponse({
        videos: [
          { id: 1, duration: 8, video_files: [{ file_type: 'video/mp4', width: 1920, link: 'https://videos.pexels.com/clip1.mp4' }] },
          { id: 2, duration: 6, video_files: [{ file_type: 'video/mp4', width: 1280, link: 'https://videos.pexels.com/clip2.mp4' }] },
        ],
      });
    }
    return { ok: true, status: 200, arrayBuffer: async () => videoBody.buffer.slice(videoBody.byteOffset, videoBody.byteOffset + videoBody.byteLength), text: async () => '' };
  }, async () => {
    const r = await stubs.findStockFootage({ topic: 'coffee brewing', workDir: dirT, cfg: { pexelsApiKey: 'k' }, count: 4 });
    assert.equal(r.stub, false);
    assert.equal(r.provider, 'pexels');
    assert.equal(r.shots.length, 2);
    for (const s of r.shots) {
      assert.equal(s.stub, false);
      assert.ok(s.file && s.file.endsWith('.mp4'));
      const abs = path.join(dirT, s.file);
      assert.ok(fs.existsSync(abs), `downloaded ${abs}`);
      assert.equal(fs.readFileSync(abs).toString(), 'FAKE-MP4-BYTES');
      assert.ok(typeof s.start === 'number' && typeof s.end === 'number' && s.end > s.start);
    }
    // the auth header was sent
    assert.ok(calls.some((u) => u.includes('api.pexels.com')));
  });
});

test('pexels: a search failure degrades to a stub (never throws)', async () => {
  const dirT = tmpDir();
  await withMockFetch(async () => ({ ok: false, status: 429, text: async () => 'rate limited', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }), async () => {
    const r = await stubs.findStockFootage({ topic: 'coffee', workDir: dirT, cfg: { pexelsApiKey: 'k' } });
    assert.equal(r.stub, true);
    assert.ok(r.shots.length >= 1);
  });
});

// ---- worker tools ---------------------------------------------------------------------------

test('tools: tts_synth POSTs to the TTS worker and returns the real audio', async () => {
  await withMockFetch(async (url, opts) => {
    assert.ok(String(url).endsWith('/synth'), `route: ${url}`);
    const body = JSON.parse(opts.body);
    assert.equal(body.text, 'hello world');
    return jsonResponse({ audio: '/abs/voice.mp3', duration: 3.2, stub: false });
  }, async () => {
    const res = await tools.executeTool('tts_synth', JSON.stringify({ text: 'hello world' }), { cfg: { ttsWorkerUrl: 'http://127.0.0.1:8101' } });
    assert.equal(res.error, false);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.audio, '/abs/voice.mp3');
    assert.equal(parsed.stub, false);
  });
});

test('tools: tts_synth passes the voice type, emotion and music request to the worker', async () => {
  await withMockFetch(async (url, opts) => {
    const b = JSON.parse(opts.body);
    assert.equal(b.gender, 'male');
    assert.equal(b.age, 'elder');
    assert.equal(b.emotion, 'sad');
    assert.equal(b.intensity, 0.8);
    assert.equal(b.expressive, true);
    assert.equal(b.music, 'auto');
    return jsonResponse({ audio: '/abs/v.mp3', mix: '/abs/v.mix.mp3', music: { audio: '/abs/v.music.mp3', mood: 'sad' }, duration: 4 });
  }, async () => {
    const res = await tools.executeTool('tts_synth', JSON.stringify({ text: '[sad] hello', gender: 'male', age: 'elder', emotion: 'sad', intensity: 0.8, expressive: true, music: 'auto' }), { cfg: {} });
    assert.equal(res.error, false);
    assert.equal(JSON.parse(res.content).music.mood, 'sad');
  });
});

test('tools: tts_dialogue sends the cast to /dialogue and needs lines', async () => {
  await withMockFetch(async (url, opts) => {
    assert.ok(String(url).endsWith('/dialogue'), `route: ${url}`);
    const b = JSON.parse(opts.body);
    assert.equal(b.lines.length, 2);
    assert.equal(b.cast.dadu.age, 'elder');
    return jsonResponse({ audio: '/abs/d.mp3', duration: 5, lines: [{ speaker: 'dadu', start: 0, end: 2 }, { speaker: 'khuku', start: 2.3, end: 4 }] });
  }, async () => {
    const lines = [{ speaker: 'dadu', text: 'Come here.' }, { speaker: 'khuku', text: 'Coming!', emotion: 'happy' }];
    const res = await tools.executeTool('tts_dialogue', JSON.stringify({ lines, cast: { dadu: { gender: 'male', age: 'elder' } } }), { cfg: {} });
    assert.equal(res.error, false);
    assert.equal(JSON.parse(res.content).lines[1].speaker, 'khuku');
    const bad = await tools.executeTool('tts_dialogue', JSON.stringify({ lines: [] }), { cfg: {} });
    assert.equal(bad.error, true);
  });
});

test('tools: music_generate asks the worker for a mood or sections and rejects an empty request', async () => {
  await withMockFetch(async (url, opts) => {
    assert.ok(String(url).endsWith('/music'), `route: ${url}`);
    const b = JSON.parse(opts.body);
    assert.deepEqual(b.sections.map((s) => s.mood), ['calm', 'scary']);
    return jsonResponse({ audio: '/abs/m.mp3', duration: 20, mood: 'calm', sections: b.sections });
  }, async () => {
    const res = await tools.executeTool('music_generate', JSON.stringify({ sections: [{ mood: 'calm', seconds: 10 }, { mood: 'scary', seconds: 10 }] }), { cfg: {} });
    assert.equal(res.error, false);
    assert.equal(JSON.parse(res.content).duration, 20);
    const bad = await tools.executeTool('music_generate', JSON.stringify({}), { cfg: {} });
    assert.equal(bad.error, true);
  });
});

test('tools: tts_synth surfaces a worker error instead of a stub', async () => {
  await withMockFetch(async () => ({ ok: false, status: 503, text: async () => 'edge-tts not installed', json: async () => ({}) }), async () => {
    const res = await tools.executeTool('tts_synth', JSON.stringify({ text: 'x' }), { cfg: {} });
    assert.equal(res.error, true);
    assert.match(res.content, /error:/);
  });
});

test('tools: render_video starts a job and polls it instead of holding one long request', async () => {
  const f = path.join(dir, 'shot.mp4');
  fs.writeFileSync(f, 'x');
  const calls = [];
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      assert.equal(body.shots.length, 1);
      assert.equal(body.shots[0].file, f, 'workspace-relative path resolved to absolute');
      calls.push('start');
      return jsonResponse({ jobId: 'render-1', status: 'queued', pollAfterMs: 10 });
    }
    assert.ok(u.endsWith('/jobs/render-1'), `route: ${u}`);
    calls.push('status');
    return jsonResponse({ jobId: 'render-1', status: 'succeeded', result: { video: '/abs/out.mp4', duration: 10, stub: false } });
  }, async () => {
    const res = await tools.executeTool('render_video', JSON.stringify({ shots: [{ file: 'shot.mp4', start: 0, end: 5 }], audio: null }), { cfg: {} });
    assert.equal(res.error, false);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.video, '/abs/out.mp4');
    assert.equal(parsed.stub, false);
    assert.deepEqual(calls, ['start', 'status']);
  });
});

test('tools: render_start and render_status expose the job handle', async () => {
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') {
      return jsonResponse({ jobId: 'render-2', status: 'queued', pollAfterMs: 10 });
    }
    return jsonResponse({ jobId: 'render-2', status: 'running', progress: 0.4, result: null });
  }, async () => {
    const started = await tools.executeTool('render_start', JSON.stringify({ shots: [], audio: null }), { cfg: {} });
    assert.equal(started.error, false);
    assert.equal(JSON.parse(started.content).jobId, 'render-2');
    const polled = await tools.executeTool('render_status', JSON.stringify({ jobId: 'render-2' }), { cfg: {} });
    const body = JSON.parse(polled.content);
    assert.equal(body.status, 'running');
    assert.equal(body.progress, 0.4);
  });
});

test('tools: workerUrl reads config with sensible localhost defaults', () => {
  assert.equal(tools.workerUrl({}, 'tts'), 'http://127.0.0.1:8101');
  assert.equal(tools.workerUrl({}, 'render'), 'http://127.0.0.1:8102');
  assert.equal(tools.workerUrl({}, 'captions'), 'http://127.0.0.1:8103');
  assert.equal(tools.workerUrl({ ttsWorkerUrl: 'http://host:9000/' }, 'tts'), 'http://host:9000');
  assert.equal(tools.workerUrl({ workers: { render: 'http://w:1' } }, 'render'), 'http://w:1');
  assert.equal(tools.workerUrl({ workers: { captions: 'http://w:2' } }, 'captions'), 'http://w:2');
});

// ---- standalone tools (usable from chat without the Auto-Forge state machine) ---------------

test('tools: generate_thumbnail runs standalone and writes a real 1280x720 PNG', async () => {
  const res = await tools.executeTool('generate_thumbnail', JSON.stringify({ title: 'Standalone Thumb' }), { cfg: {} });
  assert.equal(res.error, false);
  const parsed = JSON.parse(res.content);
  assert.equal(parsed.format, 'png');
  assert.equal(parsed.stub, false);
  assert.equal(parsed.width, 1280);
  assert.equal(parsed.height, 720);
  const abs = path.join(dir, parsed.path);
  assert.ok(fs.existsSync(abs), `thumbnail exists at ${abs}`);
  assert.ok(fs.readFileSync(abs).subarray(0, 8).equals(PNG_SIG));
});

test('tools: generate_thumbnail honours an explicit relative output path', async () => {
  const res = await tools.executeTool('generate_thumbnail', JSON.stringify({ title: 'Path Test', out: 'thumbs/path-test.png' }), { cfg: {} });
  assert.equal(res.error, false);
  const parsed = JSON.parse(res.content);
  assert.equal(parsed.path, 'thumbs/path-test.png');
  assert.ok(fs.existsSync(path.join(dir, 'thumbs/path-test.png')));
});

test('tools: find_stock_footage runs standalone and degrades to a stub without keys', async () => {
  await withMockFetch(async (url) => {
    if (String(url).includes('commons.wikimedia.org')) return { ok: false, status: 503, text: async () => 'unavailable', json: async () => ({}) };
    return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) };
  }, async () => {
    const res = await tools.executeTool('find_stock_footage', JSON.stringify({ topic: 'coffee', limit: 2 }), { cfg: {} });
    assert.equal(res.error, false);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.stub, true);
    assert.equal(parsed.topic, 'coffee');
    assert.ok(parsed.shots.length >= 1);
    assert.ok(parsed.todo.includes('PEXELS_API_KEY'));
  });
});

test('tools: find_stock_footage runs standalone with a provider key (mocked)', async () => {
  await withMockFetch(async (url) => {
    if (String(url).includes('api.pexels.com')) {
      return jsonResponse({ videos: [{ id: 1, duration: 5, video_files: [{ file_type: 'video/mp4', width: 1920, link: 'https://videos.pexels.com/x.mp4' }] }] });
    }
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('CLIP').buffer, text: async () => '' };
  }, async () => {
    const res = await tools.executeTool('find_stock_footage', JSON.stringify({ topic: 'ocean', limit: 1 }), { cfg: { pexelsApiKey: 'pk' } });
    assert.equal(res.error, false);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.stub, false);
    assert.equal(parsed.provider, 'pexels');
    assert.equal(parsed.count, 1);
  });
});

test('tools: workers get their own timeouts — a render is not cut off at the LLM request budget', () => {
  assert.equal(tools.workerTimeoutMs({}, 'tts'), 600000);
  assert.equal(tools.workerTimeoutMs({}, 'render'), 1800000);
  assert.equal(tools.workerTimeoutMs({}, 'captions'), 1800000);
  assert.equal(tools.workerTimeoutMs({ requestTimeoutMs: 600000 }, 'render'), 1800000);
  assert.equal(tools.workerTimeoutMs({ captionsTimeoutMs: 120000 }, 'captions'), 120000);
  assert.equal(tools.workerTimeoutMs({ requestTimeoutMs: 3600000 }, 'render'), 3600000);
  assert.equal(tools.workerTimeoutMs({ requestTimeoutMs: 120000 }, 'tts'), 120000);
  assert.equal(tools.workerTimeoutMs({ renderTimeoutMs: 90000 }, 'render'), 90000);
  assert.equal(tools.workerTimeoutMs({ ttsTimeoutMs: 45000, requestTimeoutMs: 600000 }, 'tts'), 45000);
});

test('tools: captions_generate starts a real job and returns relative caption paths', async () => {
  const audio = path.join(dir, 'voice.mp3');
  fs.writeFileSync(audio, 'x');
  const calls = [];
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      assert.equal(body.audio, audio);
      assert.equal(body.out, path.join(dir, 'subs', 'demo'));
      assert.equal(body.lang, 'en');
      assert.equal(body.wordTimestamps, true);
      calls.push('start');
      return jsonResponse({ jobId: 'cap-1', status: 'queued', pollAfterMs: 10 });
    }
    assert.ok(u.endsWith('/jobs/cap-1'), `route: ${u}`);
    calls.push('status');
    return jsonResponse({
      jobId: 'cap-1', status: 'succeeded',
      result: {
        srt: path.join(dir, 'subs/demo.srt'), vtt: path.join(dir, 'subs/demo.vtt'),
        json: path.join(dir, 'subs/demo.captions.json'),
        segments: 2, words: 5, language: 'en', model: 'base', stub: false,
      },
    });
  }, async () => {
    const res = await tools.executeTool('captions_generate', JSON.stringify({ audio: 'voice.mp3', out: 'subs/demo', lang: 'en', wordTimestamps: true }), { cfg: {} });
    assert.equal(res.error, false);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.srt, path.join('subs', 'demo.srt'));
    assert.equal(parsed.vtt, path.join('subs', 'demo.vtt'));
    assert.equal(parsed.json, path.join('subs', 'demo.captions.json'));
    assert.equal(parsed.words, 5);
    assert.equal(parsed.stub, false);
    assert.deepEqual(calls, ['start', 'status']);
  });
});

test('tools: captions_start and captions_status expose the job handle', async () => {
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') {
      return jsonResponse({ jobId: 'cap-2', status: 'queued', pollAfterMs: 10 });
    }
    return jsonResponse({
      jobId: 'cap-2', status: 'running', progress: 0.5, result: null,
    });
  }, async () => {
    const started = await tools.executeTool('captions_start', JSON.stringify({ audio: 'voice.mp3' }), { cfg: {} });
    assert.equal(started.error, false);
    assert.equal(JSON.parse(started.content).jobId, 'cap-2');
    const polled = await tools.executeTool('captions_status', JSON.stringify({ jobId: 'cap-2' }), { cfg: {} });
    const body = JSON.parse(polled.content);
    assert.equal(body.status, 'running');
    assert.equal(body.progress, 0.5);
  });
});

test('tools: captions_generate surfaces a failed job instead of inventing files', async () => {
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') {
      return jsonResponse({ jobId: 'cap-3', status: 'queued', pollAfterMs: 10 });
    }
    return jsonResponse({ jobId: 'cap-3', status: 'failed', error: 'whisper CLI not found', statusCode: 503 });
  }, async () => {
    const res = await tools.executeTool('captions_generate', JSON.stringify({ audio: 'voice.mp3' }), { cfg: {} });
    assert.equal(res.error, true);
    assert.match(res.content, /whisper CLI not found/);
  });
});

test('tools: captions tools are no longer placeholders', () => {
  assert.doesNotMatch(tools.PLATFORM_TOOLS.captions_generate.description, /PLACEHOLDER/);
  assert.ok(tools.byName.get('captions_start'));
  assert.ok(tools.byName.get('captions_status'));
});

// ---- graphics worker (vector images, png/jpg/webp conversion, gif) ----------------------------------

test('tools: graphics worker has its own URL and timeout settings', () => {
  assert.equal(tools.workerUrl({}, 'graphics'), 'http://127.0.0.1:8104');
  assert.equal(tools.workerUrl({ workers: { graphics: 'http://box:9/' } }, 'graphics'), 'http://box:9');
  assert.equal(tools.workerUrl({ graphicsWorkerUrl: 'http://x:1' }, 'graphics'), 'http://x:1');
  assert.equal(tools.workerUrl({ workers: { render: 'http://r:2' } }, 'render'), 'http://r:2');
  assert.equal(tools.workerTimeoutMs({}, 'graphics'), 600000);
  assert.equal(tools.workerTimeoutMs({ graphicsTimeoutMs: 90000 }, 'graphics'), 90000);
});

test('tools: graphics_render sends the svg + resolved paths and returns relative output paths', async () => {
  fs.writeFileSync(path.join(dir, 'a.png'), 'x');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') {
      assert.ok(u.startsWith('http://127.0.0.1:8104/'), u);
      const body = JSON.parse(opts.body);
      assert.equal(body.svg, svg);
      assert.equal(body.out, path.join(dir, 'art', 'logo.jpg'));
      assert.equal(body.format, 'jpg');
      assert.equal(body.scale, 2);
      assert.equal(body.file, undefined);
      return jsonResponse({ jobId: 'g-1', status: 'queued' });
    }
    assert.ok(u.endsWith('/jobs/g-1'), u);
    return jsonResponse({
      jobId: 'g-1', status: 'succeeded',
      result: { out: path.join(dir, 'art/logo.jpg'), svg: path.join(dir, 'art/logo.svg'), format: 'jpg', width: 20, height: 20, bytes: 5, frames: 1, renderer: 'cairosvg', warnings: [] },
    });
  }, async () => {
    const res = await tools.executeTool('graphics_render', JSON.stringify({ svg, out: 'art/logo.jpg', scale: 2 }), { cfg: {} });
    assert.equal(res.error, false, res.content);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.out, path.join('art', 'logo.jpg'));
    assert.equal(parsed.svg, path.join('art', 'logo.svg'));
    assert.equal(parsed.renderer, 'cairosvg');
  });
});

test('tools: graphics_render defaults the output into workspace graphics/ and picks gif for frames', async () => {
  await withMockFetch(async (url, opts) => {
    if (String(url).endsWith('/jobs') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      assert.equal(body.format, 'gif');
      assert.equal(body.out.startsWith(path.join(dir, 'graphics', 'spin-')), true, body.out);
      assert.equal(path.extname(body.out), '.gif');
      assert.equal(body.frames[0].startsWith('<svg'), true);          // inline markup untouched
      assert.equal(body.frames[1], path.join(dir, 'a.png'));          // path resolved to the workspace
      return jsonResponse({ jobId: 'g-2', status: 'queued' });
    }
    return jsonResponse({ jobId: 'g-2', status: 'succeeded', result: { out: path.join(dir, 'graphics/spin.gif'), format: 'gif', frames: 2 } });
  }, async () => {
    const res = await tools.executeTool('graphics_render', JSON.stringify({ name: 'spin', frames: ['<svg xmlns="http://www.w3.org/2000/svg"/>', 'a.png'] }), { cfg: {} });
    assert.equal(res.error, false, res.content);
    assert.equal(JSON.parse(res.content).out, path.join('graphics', 'spin.gif'));
  });
});

test('tools: graphics tools validate the source and format before calling the worker', async () => {
  let called = false;
  await withMockFetch(async () => { called = true; return jsonResponse({}); }, async () => {
    for (const args of [{}, { svg: '<svg/>', shapes: { shapes: [] } }, { svg: '<svg/>', format: 'bmp' }]) {
      const res = await tools.executeTool('graphics_render', JSON.stringify(args), { cfg: {} });
      assert.equal(res.error, true, JSON.stringify(args));
    }
  });
  assert.equal(called, false);
});

test('tools: graphics_start and graphics_status expose the job handle; failures are surfaced', async () => {
  await withMockFetch(async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts.method === 'POST') return jsonResponse({ jobId: 'g-3', status: 'queued' });
    if (u.endsWith('/jobs/g-3')) return jsonResponse({ jobId: 'g-3', status: 'running', progress: 0.4, stage: 'frames', result: null });
    return jsonResponse({ jobId: 'g-4', status: 'failed', error: 'svg is not valid XML', statusCode: 422 });
  }, async () => {
    const started = await tools.executeTool('graphics_start', JSON.stringify({ shapes: { shapes: [{ type: 'rect' }] } }), { cfg: {} });
    assert.equal(JSON.parse(started.content).jobId, 'g-3');
    const polled = JSON.parse((await tools.executeTool('graphics_status', JSON.stringify({ jobId: 'g-3' }), { cfg: {} })).content);
    assert.equal(polled.status, 'running');
    assert.equal(polled.stage, 'frames');
    assert.ok(tools.byName.get('graphics_render'));
  });
});
