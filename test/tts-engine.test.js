'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setup } = require('./helpers');
setup();

const tools = require('../lib/tools');
const config = require('../lib/config');

function fakeTts() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ url: req.url, body: JSON.parse(b || '{}') });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ audio: '/tmp/x.mp3', duration: 2, segments: [{ lang: 'en', voice: 'af_heart', engine: 'kokoro', chars: 5 }], lines: [] }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, url: 'http://127.0.0.1:' + srv.address().port })));
}

test('tts_synth sends the engine (argument beats config) and the config default is auto', async () => {
  assert.equal(config.DEFAULTS ? config.DEFAULTS.ttsEngine : 'auto', 'auto');
  const { srv, seen, url } = await fakeTts();
  try {
    const t = tools.PLATFORM_TOOLS.tts_synth;
    assert.deepEqual(t.parameters.properties.engine.enum, ['auto', 'kokoro', 'edge']);
    await t.exec({ text: 'Hello there, this is plain English narration.', engine: 'kokoro', out: '/tmp/tts-engine-test.mp3' }, { cfg: { ttsWorkerUrl: url, ttsEngine: 'edge', autoStartWorkers: false } });
    await t.exec({ text: 'Hello there, this is plain English narration.', out: '/tmp/tts-engine-test2.mp3' }, { cfg: { ttsWorkerUrl: url, ttsEngine: 'edge', autoStartWorkers: false } });
    assert.equal(seen[0].body.engine, 'kokoro');
    assert.equal(seen[1].body.engine, 'edge');
  } finally { srv.close(); }
});

test('tts_dialogue forwards the engine and refuses romanized Hindi lines', async () => {
  const { srv, seen, url } = await fakeTts();
  try {
    const t = tools.PLATFORM_TOOLS.tts_dialogue;
    await t.exec({ lines: [{ speaker: 'a', text: 'Hello grandpa.' }], engine: 'auto', out: '/tmp/tts-dlg-test.mp3' }, { cfg: { ttsWorkerUrl: url, autoStartWorkers: false } });
    assert.equal(seen[0].url, '/dialogue');
    assert.equal(seen[0].body.engine, 'auto');
    await assert.rejects(() => t.exec({ lines: [{ speaker: 'a', text: 'Kya aapka Android sirf games ke liye hai? Ab nahi, apne phone ko banao Linux powerhouse, bina root.' }] },
      { cfg: { ttsWorkerUrl: url, autoStartWorkers: false } }), /romanized|tts_dialogue refused/i);
    assert.equal(seen.length, 1, 'the refused call never reached the worker');
  } finally { srv.close(); }
});
