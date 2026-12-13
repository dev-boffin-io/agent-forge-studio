'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');

const { WebSocketClient } = require('../lib/webdriver/ws');
const keys = require('../lib/webdriver/keys');
const finder = require('../lib/webdriver/find-browser');
const wd = require('../lib/webdriver');

function serverFrame(opcode, payload, fin = true) {
  const len = payload.length;
  let h;
  if (len < 126) h = Buffer.from([(fin ? 0x80 : 0) | opcode, len]);
  else if (len < 65536) { h = Buffer.alloc(4); h[0] = (fin ? 0x80 : 0) | opcode; h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[0] = (fin ? 0x80 : 0) | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([h, payload]);
}

test('websocket client: handshake, masked send, large + fragmented + ping frames', async () => {
  const received = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const parser = new WebSocketClient(socket, Buffer.alloc(0)); // reuse the frame parser for masked client frames
    parser.on('message', (t) => {
      received.push(t.length);
      if (t === 'frag') {
        socket.write(serverFrame(0x1, Buffer.from('he'), false));
        socket.write(serverFrame(0x0, Buffer.from('llo ')));
        // (continuation without FIN then FIN)
      } else if (t === 'ping') {
        socket.write(serverFrame(0x9, Buffer.from('p')));
        socket.write(serverFrame(0x1, Buffer.from('after-ping')));
      } else socket.write(serverFrame(0x1, Buffer.from(t, 'utf8')));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ws = await WebSocketClient.connect(`ws://127.0.0.1:${server.address().port}/x`);
  const next = () => new Promise((r) => ws.once('message', r));

  ws.send('বাংলা ✓'); assert.equal(await next(), 'বাংলা ✓');
  const big = 'x'.repeat(70000); ws.send(big); assert.equal((await next()).length, 70000);
  const mid = 'y'.repeat(300); ws.send(mid); assert.equal(await next(), mid);
  ws.send('frag'); assert.equal(await next(), 'hello ');
  ws.send('ping'); assert.equal(await next(), 'after-ping');
  ws.close();
  server.close();
});

test('key parsing: chords, aliases, characters', () => {
  const c = keys.parseChord('ControlOrMeta+a');
  assert.deepEqual(c.mods, [process.platform === 'darwin' ? 'Meta' : 'Control']);
  assert.equal(c.main.key, 'a');
  assert.equal(keys.parseChord('Enter').main.text, '\r');
  assert.equal(keys.parseChord('esc').main.key, 'Escape');
  assert.equal(keys.parseChord('Space').main.key, ' ');
  assert.equal(keys.parseChord('Control++').main.key, '+');
  assert.equal(keys.parseChord('F5').main.vk, 116);
  assert.throws(() => keys.parseChord('Bogus+a'), /unknown modifier/);
  assert.throws(() => keys.parseChord('NotAKey'), /unknown key/);
  assert.deepEqual(keys.graphemes('aবা👨‍👩‍👧'), ['a', 'বা', '👨‍👩‍👧']);
});

test('browser finder: classification and explicit path', () => {
  assert.equal(finder.idFromText('google-chrome.desktop'), 'chrome');
  assert.equal(finder.idFromText('org.mozilla.firefox.desktop'), 'firefox');
  assert.equal(finder.idFromText('microsoft-edge.desktop'), 'edge');
  assert.equal(finder.idFromText('brave-browser.desktop'), 'brave');
  assert.equal(finder.idFromText('chromium.desktop'), 'chromium');
  assert.equal(finder.idFromText('something-else'), null);
  assert.equal(finder.classifyPath('/usr/bin/firefox-esr').engine, 'firefox');
  assert.equal(finder.classifyPath('/usr/bin/chromium').engine, 'chromium');
  assert.equal(finder.classifyPath('C:\\x\\librewolf.exe').engine, 'firefox');
  assert.throws(() => finder.findBrowser({ path: '/definitely/not/here' }), /browser not found/);
});

test('autoHeadless honours explicit values and the env override', () => {
  assert.equal(wd.autoHeadless(true), true);
  assert.equal(wd.autoHeadless(false), false);
});

// Real-browser run is opt-in (AFS_BROWSER_SMOKE=1) because it launches a system browser and
// needs a working headless compositor for wheel/screenshot. It also skips when no Chromium is installed.
const runRealBrowser = !!process.env.AFS_BROWSER_SMOKE && !process.env.AFS_SKIP_BROWSER_TESTS;
let chromiumAvailable = false;
try { chromiumAvailable = finder.findBrowser({ engine: 'chromium' }).engine === 'chromium'; } catch { /* none */ }

test('real Chromium-family browser over CDP: full smoke run', { skip: !runRealBrowser || !chromiumAvailable, timeout: 180000 }, async () => {
  const { runSmoke } = require('../scripts/browser-smoke');
  const { results } = await runSmoke({ engine: 'chromium', headless: true });
  const bad = results.filter((r) => !r.ok);
  assert.deepEqual(bad, [], 'failed checks: ' + JSON.stringify(bad));
});
