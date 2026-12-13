'use strict';

// Minimal RFC 6455 WebSocket *client* (text frames only) — zero dependencies, any Node >= 18.
// Enough for CDP and WebDriver BiDi: connect, send(text), onmessage(text), close.

const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WebSocketClient extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.closed = false;
    this._buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this._frag = null; // {opcode, chunks}
    socket.on('data', (d) => { this._buf = Buffer.concat([this._buf, d]); this._drain(); });
    socket.on('close', () => this._finish());
    socket.on('error', (e) => { this.emit('error', e); this._finish(); });
    if (this._buf.length) setImmediate(() => this._drain());
  }

  static connect(url, { timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(url); } catch (e) { return reject(e); }
      const key = crypto.randomBytes(16).toString('base64');
      const req = http.request({
        host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'GET',
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13', Host: u.host,
        },
        timeout: timeoutMs,
      });
      req.on('timeout', () => { req.destroy(new Error('websocket connect timeout')); });
      req.on('error', reject);
      req.on('response', (res) => reject(new Error(`websocket upgrade refused: HTTP ${res.statusCode}`)));
      req.on('upgrade', (res, socket, head) => {
        const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
        if (res.headers['sec-websocket-accept'] !== accept) {
          socket.destroy();
          return reject(new Error('websocket handshake: bad Sec-WebSocket-Accept'));
        }
        socket.setNoDelay(true);
        socket.setTimeout(0);
        resolve(new WebSocketClient(socket, head));
      });
      req.end();
    });
  }

  send(text) {
    if (this.closed) throw new Error('websocket is closed');
    this._writeFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  close() {
    if (this.closed) return;
    try { this._writeFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    setTimeout(() => { try { this.socket.destroy(); } catch { /* ignore */ } }, 500).unref();
  }

  _writeFrame(opcode, payload) {
    const len = payload.length;
    let head;
    if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([head, mask, masked]));
  }

  _drain() {
    for (;;) {
      const b = this._buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      let mask = null;
      if (masked) { if (b.length < off + 4) return; mask = b.subarray(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      let payload = Buffer.from(b.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this._buf = b.subarray(off + len);
      this._onFrame(fin, opcode, payload);
    }
  }

  _onFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      if (!this.closed) { try { this._writeFrame(0x8, payload.subarray(0, 2)); } catch { /* ignore */ } }
      this.closed = true;
      try { this.socket.end(); } catch { /* ignore */ }
      return;
    }
    if (opcode === 0x9) { try { this._writeFrame(0xA, payload); } catch { /* ignore */ } return; } // ping → pong
    if (opcode === 0xA) return; // pong
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) return this.emit('message', payload.toString('utf8'));
      this._frag = { chunks: [payload] };
      return;
    }
    if (opcode === 0x0 && this._frag) { // continuation
      this._frag.chunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._frag.chunks);
        this._frag = null;
        this.emit('message', full.toString('utf8'));
      }
    }
  }

  _finish() {
    if (this._ended) return;
    this._ended = true;
    this.closed = true;
    this.emit('close');
  }
}

module.exports = { WebSocketClient };
