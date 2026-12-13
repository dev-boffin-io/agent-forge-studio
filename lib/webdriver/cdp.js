'use strict';

// Chrome DevTools Protocol back-end — Chrome, Chromium, Edge, Brave, Vivaldi, Opera… (zero dependencies).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { WebSocketClient } = require('./ws');
const keys = require('./keys');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpConnection extends EventEmitter {
  constructor(ws) {
    super();
    this.ws = ws;
    this.closed = false;
    this._id = 0;
    this._pending = new Map();
    ws.on('message', (t) => this._onMessage(t));
    ws.on('close', () => this._onClose());
    ws.on('error', () => { /* surfaced through close */ });
  }
  send(method, params = {}, sessionId, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('browser connection closed'));
    const id = ++this._id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this._pending.delete(id); reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`)); }, timeoutMs) : null;
      this._pending.set(id, { resolve, reject, method, timer });
      try { this.ws.send(JSON.stringify(msg)); } catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e); }
    });
  }
  _onMessage(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m.id != null) {
      const p = this._pending.get(m.id);
      if (!p) return;
      this._pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`CDP ${p.method}: ${m.error.message}${m.error.data ? ` (${m.error.data})` : ''}`));
      else p.resolve(m.result || {});
    } else if (m.method) this.emit('event', m);
  }
  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this._pending.values()) { clearTimeout(p.timer); p.reject(new Error('browser connection closed')); }
    this._pending.clear();
    this.emit('close');
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function httpJson(port, urlPath, timeout = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function readActivePort(dir) {
  try {
    const [port, p] = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n');
    return { port: Number(port), path: (p || '').trim() };
  } catch { return null; }
}

class CdpPage extends EventEmitter {
  constructor(engine, targetId, sessionId) {
    super();
    this.engine = engine;
    this.conn = engine.conn;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this._url = 'about:blank';
    this._frameId = null;
    this._life = new Set();
    this._status = new Map();
    this._closed = false;
  }

  static async attach(engine, targetId) {
    const { sessionId } = await engine.conn.send('Target.attachToTarget', { targetId, flatten: true });
    const p = new CdpPage(engine, targetId, sessionId);
    engine._drivers.set(sessionId, p);
    await Promise.all([
      p._send('Page.enable'),
      p._send('Page.setLifecycleEventsEnabled', { enabled: true }),
    ]);
    try {
      const ft = await p._send('Page.getFrameTree');
      p._frameId = ft.frameTree.frame.id;
      p._url = ft.frameTree.frame.url || 'about:blank';
    } catch { /* ignore */ }
    for (const src of engine._initScripts) await p._send('Page.addScriptToEvaluateOnNewDocument', { source: src });
    return p;
  }

  _send(method, params, timeoutMs) { return this.conn.send(method, params || {}, this.sessionId, timeoutMs); }
  currentUrl() { return this._url; }

  _onEvent(m) {
    const p = m.params || {};
    switch (m.method) {
      case 'Page.frameNavigated':
        if (!p.frame.parentId) { this._frameId = p.frame.id; this._url = p.frame.url + (p.frame.urlFragment || ''); this.emit('url', this._url); }
        break;
      case 'Page.navigatedWithinDocument':
        if (p.frameId === this._frameId) { this._url = p.url; this.emit('url', this._url); }
        break;
      case 'Page.lifecycleEvent':
        if (p.frameId === this._frameId) {
          this._life.add(`${p.loaderId}:${p.name}`);
          if (this._life.size > 300) this._life = new Set(Array.from(this._life).slice(-100));
          this.emit('lifecycle');
        }
        break;
      case 'Network.responseReceived':
        if (p.type === 'Document' && p.frameId === this._frameId) {
          this._status.set(p.loaderId, p.response.status);
          if (this._status.size > 50) this._status.delete(this._status.keys().next().value);
        }
        break;
      case 'Page.javascriptDialogOpening':
        // never leave a page blocked on a dialog: accept "leave page?" prompts, dismiss the rest
        this._send('Page.handleJavaScriptDialog', { accept: p.type === 'beforeunload' }).catch(() => {});
        break;
      case 'Inspector.detached':
      case 'Target.targetCrashed':
        this._markClosed();
        break;
      default:
    }
  }

  _markClosed() {
    if (this._closed) return;
    this._closed = true;
    this.engine._drivers.delete(this.sessionId);
    this.emit('closed');
  }

  async evalString(expression) {
    const res = await this._send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, 120000);
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluation failed');
    }
    return res.result ? res.result.value : undefined;
  }

  async evalHandle(expression) {
    const res = await this._send('Runtime.evaluate', { expression, returnByValue: false });
    if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text);
    return res.result && res.result.subtype === 'node' ? res.result.objectId : null;
  }
  async setFiles(objectId, files) { await this._send('DOM.setFileInputFiles', { objectId, files }); }
  async releaseHandle(objectId) { await this._send('Runtime.releaseObject', { objectId }); }

  async navigate(url, { timeoutMs = 30000, waitUntil = 'load' } = {}) {
    const deadline = Date.now() + timeoutMs;
    const want = waitUntil === 'domcontentloaded' ? 'DOMContentLoaded' : waitUntil === 'commit' ? 'commit' : 'load';
    await this._send('Network.enable').catch(() => {});
    try {
      const res = await this._send('Page.navigate', { url }, Math.max(1000, timeoutMs));
      if (res.errorText) throw new Error(`${res.errorText} at ${url}`);
      if (res.loaderId && !res.isDownload && waitUntil !== 'commit') {
        const key = `${res.loaderId}:${want}`;
        while (!this._life.has(key)) {
          if (this._closed) throw new Error('page closed during navigation');
          const left = deadline - Date.now();
          if (left <= 0) throw new Error(`Timeout ${timeoutMs}ms exceeded navigating to ${url}`);
          await new Promise((resolve) => {
            const done = () => { clearTimeout(t); this.removeListener('lifecycle', done); resolve(); };
            const t = setTimeout(done, Math.min(left, 500));
            this.once('lifecycle', done);
          });
        }
      }
      return { status: res.loaderId ? (this._status.get(res.loaderId) ?? null) : null };
    } finally {
      this._send('Network.disable').catch(() => {});
    }
  }

  async mouseMove(points) {
    for (const pt of points) await this._send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 });
  }
  async mouseClick(x, y, { delay = 0 } = {}) {
    await this._send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await this._send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    if (delay) await sleep(delay);
    await this._send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  async wheel(x, y, dx, dy) {
    await this._send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
  }

  async _key(type, def, modBits, extra = {}) {
    await this._send('Input.dispatchKeyEvent', Object.assign({
      type, modifiers: modBits, key: def.key, code: def.code, windowsVirtualKeyCode: def.vk || 0, location: def.location || 0,
    }, extra));
  }
  async keyPress({ mods, main }) {
    let bits = 0;
    for (const m of mods) { bits |= keys.MODIFIERS[m].bit; await this._key('rawKeyDown', keys.MODIFIERS[m], bits); }
    const shortcut = bits & 6; // Control | Meta
    const text = shortcut ? undefined : main.text;
    const extra = { autoRepeat: false };
    if (text) { extra.text = text; extra.unmodifiedText = text; }
    if (shortcut && keys.SHORTCUT_COMMANDS[String(main.key).toLowerCase()]) extra.commands = keys.SHORTCUT_COMMANDS[String(main.key).toLowerCase()];
    if (process.platform === 'darwin') {
      if (main.key === 'Backspace') extra.commands = ['deleteBackward'];
      else if (main.key === 'Delete') extra.commands = ['deleteForward'];
    }
    await this._key(text ? 'keyDown' : 'rawKeyDown', main, bits, extra);
    await this._key('keyUp', main, bits);
    for (const m of mods.slice().reverse()) { bits &= ~keys.MODIFIERS[m].bit; await this._key('keyUp', keys.MODIFIERS[m], bits); }
  }
  async typeChar(ch) {
    if (ch === '\n' || ch === '\r') return this.keyPress(keys.parseChord('Enter'));
    if (ch === '\t') return this.keyPress(keys.parseChord('Tab'));
    if (ch.length === 1 && ch >= ' ' && ch <= '~') {
      const d = keys.charDef(ch);
      await this._key('keyDown', d, 0, { text: ch, unmodifiedText: ch, autoRepeat: false });
      await this._key('keyUp', d, 0);
    } else {
      await this._send('Input.insertText', { text: ch });
    }
  }
  async insertText(text) { await this._send('Input.insertText', { text }); }

  async screenshot({ fullPage = false } = {}) {
    const params = { format: 'png' };
    if (fullPage) {
      const m = await this._send('Page.getLayoutMetrics');
      const s = m.cssContentSize || m.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.ceil(s.width), height: Math.min(Math.ceil(s.height), 16384), scale: 1 };
    }
    const res = await this._send('Page.captureScreenshot', params, 60000);
    return Buffer.from(res.data, 'base64');
  }

  async addInitScript(source) { await this._send('Page.addScriptToEvaluateOnNewDocument', { source }); }
  async bringToFront() { await this._send('Page.bringToFront'); }
  async close() { try { await this.conn.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* ignore */ } this._markClosed(); }
}

class CdpEngine extends EventEmitter {
  constructor(conn, { child, owned, info, downloadDir }) {
    super();
    this.conn = conn;
    this.child = child || null;
    this.owned = owned;
    this.info = info;
    this.downloadDir = downloadDir;
    this.name = 'chromium';
    this._drivers = new Map();
    this._initScripts = [];
    this._dl = { waiters: [], active: new Map() };
    this._closed = false;
    this._exitHook = null;
    conn.on('event', (m) => this._onEvent(m));
    conn.on('close', () => this._markClosed());
    if (child) {
      child.once('exit', () => this._markClosed());
      this._exitHook = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
      process.once('exit', this._exitHook);
    }
  }

  static async launch({ exe, userDataDir, headless, extraArgs = [], downloadDir, info = {} }) {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });
    // an app restart can find the previous window still running: attach instead of fighting the profile lock
    const prev = readActivePort(userDataDir);
    if (prev && prev.port) {
      try {
        const v = await httpJson(prev.port, '/json/version');
        if (v.webSocketDebuggerUrl) {
          const conn = new CdpConnection(await WebSocketClient.connect(v.webSocketDebuggerUrl));
          const eng = new CdpEngine(conn, { child: null, owned: false, info, downloadDir });
          await eng._init();
          return eng;
        }
      } catch { try { fs.unlinkSync(path.join(userDataDir, 'DevToolsActivePort')); } catch { /* ignore */ } }
    }
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const args = [
      '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled',
      '--disable-session-crashed-bubble', '--hide-crash-restore-bubble', '--lang=en-US',
      '--disable-features=Translate,MediaRouter', '--disable-popup-blocking',
    ];
    if (process.platform === 'linux') args.push('--password-store=basic');
    if (headless) args.push('--headless=new', '--disable-gpu', '--disable-gpu-process-crash-limit', '--disable-dev-shm-usage', '--window-size=1440,900');
    else args.push('--start-maximized');
    if (headless || isRoot || process.env.AFS_BROWSER_NO_SANDBOX) args.push('--no-sandbox');
    args.push(...extraArgs, 'about:blank');
    const child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false });
    let stderr = '';
    let wsUrl = null;
    let exited = null;
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-8000);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (m) wsUrl = m[1];
    });
    child.once('error', (e) => { exited = { error: e }; });
    child.once('exit', (code, signal) => { exited = { code, signal }; });
    const t0 = Date.now();
    while (!wsUrl) {
      if (exited) {
        const why = exited.error ? exited.error.message : `exit code ${exited.code}${exited.signal ? ' / ' + exited.signal : ''}`;
        throw new Error(`browser exited before it was ready (${why}). If another window uses the same profile (${userDataDir}), close it. ${stderr.split('\n').filter(Boolean).slice(-2).join(' | ')}`);
      }
      const ap = readActivePort(userDataDir);
      if (ap && ap.port && ap.path) wsUrl = `ws://127.0.0.1:${ap.port}${ap.path}`;
      if (Date.now() - t0 > 30000) { try { child.kill('SIGKILL'); } catch { /* ignore */ } throw new Error('timed out waiting for the browser to open its DevTools port'); }
      if (!wsUrl) await sleep(100);
    }
    let ws;
    try { ws = await WebSocketClient.connect(wsUrl); }
    catch (e) { try { child.kill('SIGKILL'); } catch { /* ignore */ } throw e; }
    const eng = new CdpEngine(new CdpConnection(ws), { child, owned: true, info, downloadDir });
    await eng._init();
    return eng;
  }

  async _init() {
    await this.conn.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.downloadDir, eventsEnabled: true }).catch(() => {});
    await this.conn.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
  }

  isClosed() { return this._closed; }

  _markClosed() {
    if (this._closed) return;
    this._closed = true;
    if (this._exitHook) { process.removeListener('exit', this._exitHook); this._exitHook = null; }
    for (const d of Array.from(this._drivers.values())) d._markClosed();
    for (const w of this._dl.waiters) if (w.reject) w.reject(new Error('browser closed'));
    this.emit('closed');
  }

  _onEvent(m) {
    if (m.sessionId) {
      const d = this._drivers.get(m.sessionId);
      if (d) d._onEvent(m);
      return;
    }
    const p = m.params || {};
    if (m.method === 'Target.detachedFromTarget') { const d = this._drivers.get(p.sessionId); if (d) d._markClosed(); }
    else if (m.method === 'Target.targetDestroyed') { for (const d of this._drivers.values()) if (d.targetId === p.targetId) d._markClosed(); }
    else if (m.method === 'Browser.downloadWillBegin') {
      const w = this._dl.waiters.find((x) => !x.guid);
      this._dl.active.set(p.guid, { url: p.url, suggestedFilename: p.suggestedFilename });
      if (w) w.guid = p.guid;
    } else if (m.method === 'Browser.downloadProgress') {
      const w = this._dl.waiters.find((x) => x.guid === p.guid);
      if (!w) return;
      if (p.state === 'completed') { this._dl.waiters.splice(this._dl.waiters.indexOf(w), 1); w.resolve(Object.assign({ path: path.join(this.downloadDir, p.guid) }, this._dl.active.get(p.guid))); }
      else if (p.state === 'canceled') { this._dl.waiters.splice(this._dl.waiters.indexOf(w), 1); w.reject(new Error('download was canceled')); }
    }
  }

  expectDownload() {
    const w = { guid: null };
    this._dl.waiters.push(w);
    return {
      wait: (timeoutMs) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { const i = this._dl.waiters.indexOf(w); if (i >= 0) this._dl.waiters.splice(i, 1); reject(new Error(`Timeout ${timeoutMs}ms exceeded while waiting for event "download"`)); }, timeoutMs);
        w.resolve = (v) => { clearTimeout(timer); resolve(v); };
        w.reject = (e) => { clearTimeout(timer); reject(e); };
      }),
    };
  }

  async initialPageDriver() {
    const { targetInfos } = await this.conn.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page' && !/^devtools:|^chrome-extension:/.test(x.url));
    if (t) return CdpPage.attach(this, t.targetId);
    return this.newPageDriver();
  }
  async newPageDriver() {
    const { targetId } = await this.conn.send('Target.createTarget', { url: 'about:blank' });
    return CdpPage.attach(this, targetId);
  }

  async addInitScript(source) {
    this._initScripts.push(source);
    for (const d of this._drivers.values()) await d.addInitScript(source);
  }

  async getCookies() {
    let res;
    try { res = await this.conn.send('Storage.getCookies'); }
    catch { res = await this.conn.send('Network.getAllCookies', {}, this._anySession()); }
    return (res.cookies || []).map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.session ? -1 : c.expires,
      httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax',
    }));
  }
  _anySession() { const d = this._drivers.values().next().value; return d && d.sessionId; }
  async setCookies(list) {
    const cookies = list.map((c) => {
      const o = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', httpOnly: !!c.httpOnly, secure: !!c.secure };
      if (c.expires > 0) o.expires = c.expires;
      if (c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite)) o.sameSite = c.sameSite;
      return o;
    });
    if (!cookies.length) return;
    try { await this.conn.send('Storage.setCookies', { cookies }); }
    catch { await this.conn.send('Network.setCookies', { cookies }, this._anySession()); }
  }

  async close() {
    if (this._closed) return;
    try { await this.conn.send('Browser.close', {}, undefined, 5000); } catch { /* connection drops as it closes */ }
    if (this.child && this.owned) {
      const t0 = Date.now();
      while (this.child.exitCode === null && this.child.signalCode === null && Date.now() - t0 < 5000) await sleep(100);
      if (this.child.exitCode === null && this.child.signalCode === null) { try { this.child.kill('SIGKILL'); } catch { /* ignore */ } }
    }
    this.conn.close();
    this._markClosed();
  }
}

module.exports = { CdpEngine, CdpConnection };
