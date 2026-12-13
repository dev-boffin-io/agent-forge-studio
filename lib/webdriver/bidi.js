'use strict';

// WebDriver BiDi back-end — Firefox (and anything else that speaks standard BiDi). Zero dependencies.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { WebSocketClient } = require('./ws');
const keys = require('./keys');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ri = (n) => Math.round(Number(n) || 0);

class BidiConnection extends EventEmitter {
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
  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('browser connection closed'));
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this._pending.delete(id); reject(new Error(`BiDi ${method} timed out after ${timeoutMs}ms`)); }, timeoutMs) : null;
      this._pending.set(id, { resolve, reject, method, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e); }
    });
  }
  _onMessage(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m.type === 'event') { this.emit('event', m); return; }
    if (m.id == null) return;
    const p = this._pending.get(m.id);
    if (!p) return;
    this._pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.type === 'error') p.reject(new Error(`BiDi ${p.method}: ${m.error}${m.message ? ' — ' + m.message : ''}`));
    else p.resolve(m.result || {});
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

const SUBSCRIBE = [
  'browsingContext.navigationCommitted', 'browsingContext.fragmentNavigated', 'browsingContext.historyUpdated',
  'browsingContext.contextDestroyed', 'browsingContext.userPromptOpened', 'browsingContext.downloadWillBegin',
  'network.responseStarted',
];

const FIREFOX_PREFS = {
  'remote.active-protocols': 1,
  'app.update.auto': false, 'app.update.enabled': false, 'app.update.checkInstallTime': false,
  'app.normandy.enabled': false, 'app.shield.optoutstudies.enabled': false,
  'browser.aboutwelcome.enabled': false, 'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage': 'about:blank', 'browser.startup.page': 0,
  'browser.startup.homepage_override.mstone': 'ignore', 'startup.homepage_welcome_url': 'about:blank',
  'startup.homepage_welcome_url.additional': '', 'browser.newtabpage.enabled': false,
  'browser.tabs.warnOnClose': false, 'browser.warnOnQuit': false, 'browser.sessionstore.resume_from_crash': false,
  'browser.tabs.crashReporting.sendReport': false, 'toolkit.startup.max_resumed_crashes': -1,
  'datareporting.healthreport.uploadEnabled': false, 'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false, 'browser.safebrowsing.malware.enabled': false,
  'browser.safebrowsing.phishing.enabled': false, 'extensions.update.enabled': false,
  'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false,
  'intl.accept_languages': 'en-US, en', 'privacy.trackingprotection.enabled': false,
  'browser.download.folderList': 2, 'browser.download.useDownloadDir': true,
  'browser.download.always_ask_before_handling_new_types': false, 'browser.download.manager.showWhenStarting': false,
  'browser.download.alwaysOpenPanel': false, 'browser.download.panel.shown': true, 'pdfjs.disabled': true,
  'browser.helperApps.neverAsk.saveToDisk': 'application/octet-stream,application/zip,application/pdf,application/x-zip-compressed,text/csv,text/plain,video/mp4,image/png,image/jpeg,application/json',
};

function writeUserJs(profileDir, downloadDir) {
  const prefs = { ...FIREFOX_PREFS, 'browser.download.dir': downloadDir };
  const lines = Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`);
  fs.writeFileSync(path.join(profileDir, 'user.js'), lines.join('\n') + '\n');
}

class BidiPage extends EventEmitter {
  constructor(engine, contextId, url) {
    super();
    this.engine = engine;
    this.contextId = contextId;
    this._url = url || 'about:blank';
    this._status = new Map();
    this._closed = false;
  }
  _send(method, params, timeoutMs) { return this.engine.conn.send(method, params || {}, timeoutMs); }
  currentUrl() { return this._url; }

  _onEvent(method, p) {
    switch (method) {
      case 'browsingContext.navigationCommitted':
      case 'browsingContext.fragmentNavigated':
      case 'browsingContext.historyUpdated':
        if (p.url) { this._url = p.url; this.emit('url', p.url); }
        break;
      case 'network.responseStarted':
        if (p.navigation && p.response) {
          this._status.set(p.navigation, p.response.status);
          if (this._status.size > 50) this._status.delete(this._status.keys().next().value);
        }
        break;
      case 'browsingContext.userPromptOpened':
        this._send('browsingContext.handleUserPrompt', { context: this.contextId, accept: p.type === 'beforeunload' }).catch(() => {});
        break;
      case 'browsingContext.contextDestroyed':
        this._markClosed();
        break;
      default:
    }
  }
  _markClosed() {
    if (this._closed) return;
    this._closed = true;
    this.engine._drivers.delete(this.contextId);
    this.emit('closed');
  }

  _target() { return { context: this.contextId }; }

  async evalString(expression) {
    const res = await this._send('script.evaluate', { expression, target: this._target(), awaitPromise: true, resultOwnership: 'none' }, 120000);
    if (res.type === 'exception') {
      const d = res.exceptionDetails || {};
      throw new Error(d.text || 'evaluation failed');
    }
    return res.result && res.result.type === 'string' ? res.result.value : undefined;
  }
  async evalHandle(expression) {
    const res = await this._send('script.evaluate', { expression, target: this._target(), awaitPromise: false, resultOwnership: 'root' });
    if (res.type === 'exception') throw new Error((res.exceptionDetails && res.exceptionDetails.text) || 'evaluation failed');
    return res.result && res.result.type === 'node' && res.result.sharedId ? { sharedId: res.result.sharedId } : null;
  }
  async setFiles(handle, files) { await this._send('input.setFiles', { context: this.contextId, element: handle, files }); }
  async releaseHandle() { /* shared ids are weak references — nothing to release */ }

  async navigate(url, { timeoutMs = 30000, waitUntil = 'load' } = {}) {
    const wait = waitUntil === 'domcontentloaded' ? 'interactive' : waitUntil === 'commit' ? 'none' : 'complete';
    const res = await this._send('browsingContext.navigate', { context: this.contextId, url, wait }, timeoutMs);
    if (res.url) this._url = res.url;
    return { status: res.navigation ? (this._status.get(res.navigation) ?? null) : null };
  }

  async _actions(sources) { await this._send('input.performActions', { context: this.contextId, actions: sources }); }
  _mouse(actions) { return { type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }; }
  _kbd(actions) { return { type: 'key', id: 'kbd', actions }; }

  async mouseMove(points) {
    await this._actions([this._mouse(points.map((p) => ({ type: 'pointerMove', x: ri(p.x), y: ri(p.y), duration: 0 })))]);
  }
  async mouseClick(x, y, { delay = 0 } = {}) {
    const a = [{ type: 'pointerMove', x: ri(x), y: ri(y), duration: 0 }, { type: 'pointerDown', button: 0 }];
    if (delay > 0) a.push({ type: 'pause', duration: ri(delay) });
    a.push({ type: 'pointerUp', button: 0 });
    await this._actions([this._mouse(a)]);
  }
  async wheel(x, y, dx, dy) {
    await this._actions([{ type: 'wheel', id: 'wheel', actions: [{ type: 'scroll', x: ri(x), y: ri(y), deltaX: ri(dx), deltaY: ri(dy), duration: 0 }] }]);
  }
  async keyPress({ mods, main }) {
    const a = [];
    for (const m of mods) a.push({ type: 'keyDown', value: keys.MODIFIERS[m].wd });
    const v = main.wd != null ? main.wd : main.key;
    a.push({ type: 'keyDown', value: v }, { type: 'keyUp', value: v });
    for (const m of mods.slice().reverse()) a.push({ type: 'keyUp', value: keys.MODIFIERS[m].wd });
    await this._actions([this._kbd(a)]);
  }
  async typeChar(ch) {
    if (ch === '\n' || ch === '\r') return this.keyPress(keys.parseChord('Enter'));
    if (ch === '\t') return this.keyPress(keys.parseChord('Tab'));
    await this._actions([this._kbd([{ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch }])]);
  }
  async insertText(text) {
    const a = [];
    for (const ch of keys.graphemes(text)) { const v = ch === '\n' ? '\uE007' : ch; a.push({ type: 'keyDown', value: v }, { type: 'keyUp', value: v }); }
    if (a.length) await this._actions([this._kbd(a)]);
  }

  async screenshot({ fullPage = false } = {}) {
    const res = await this._send('browsingContext.captureScreenshot', { context: this.contextId, origin: fullPage ? 'document' : 'viewport' }, 60000);
    return Buffer.from(res.data, 'base64');
  }
  async bringToFront() { await this._send('browsingContext.activate', { context: this.contextId }).catch(() => {}); }
  async close() { try { await this._send('browsingContext.close', { context: this.contextId }); } catch { /* ignore */ } this._markClosed(); }
}

const SAMESITE_OUT = { none: 'None', lax: 'Lax', strict: 'Strict', default: 'Lax' };

class BidiEngine extends EventEmitter {
  constructor(conn, { child, owned, info, downloadDir }) {
    super();
    this.conn = conn;
    this.child = child || null;
    this.owned = owned;
    this.info = info;
    this.downloadDir = downloadDir;
    this.name = 'firefox';
    this._drivers = new Map();
    this._closed = false;
    this._lastDownload = null;
    this._exitHook = null;
    conn.on('event', (m) => this._onEvent(m));
    conn.on('close', () => this._markClosed());
    if (child) {
      child.once('exit', () => this._markClosed());
      this._exitHook = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
      process.once('exit', this._exitHook);
    }
  }

  /** Start Firefox with a persistent profile and open a BiDi session on it. */
  static async launch({ exe, userDataDir, headless, extraArgs = [], downloadDir, info = {} }) {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });
    writeUserJs(userDataDir, downloadDir);
    const args = ['--remote-debugging-port=0', '--profile', userDataDir, '--no-remote', '--new-instance', '--width=1440', '--height=900'];
    if (headless) args.push('--headless');
    args.push(...extraArgs, 'about:blank');
    const env = { ...process.env, MOZ_CRASHREPORTER_DISABLE: '1', MOZ_CRASHREPORTER_NO_REPORT: '1' };
    const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: false });
    let log = '';
    let wsUrl = null;
    let exited = null;
    const onData = (d) => {
      log = (log + d).slice(-8000);
      const m = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(log);
      if (m) wsUrl = m[1];
    };
    child.stderr.on('data', onData);
    child.stdout.on('data', onData);
    child.once('error', (e) => { exited = { error: e }; });
    child.once('exit', (code, signal) => { exited = { code, signal }; });
    const t0 = Date.now();
    while (!wsUrl) {
      if (exited) {
        const why = exited.error ? exited.error.message : `exit code ${exited.code}${exited.signal ? ' / ' + exited.signal : ''}`;
        throw new Error(`Firefox exited before it was ready (${why}). Is another Firefox using the profile ${userDataDir}? ${log.split('\n').filter(Boolean).slice(-2).join(' | ')}`);
      }
      if (Date.now() - t0 > 40000) { try { child.kill('SIGKILL'); } catch { /* ignore */ } throw new Error('timed out waiting for Firefox to open its WebDriver BiDi port'); }
      await sleep(100);
    }
    child.stdout.removeListener('data', onData);
    child.stderr.removeListener('data', onData);
    child.stdout.resume();
    child.stderr.resume();
    let ws;
    try { ws = await WebSocketClient.connect(wsUrl.replace(/\/+$/, '') + '/session'); }
    catch (e) { try { child.kill('SIGKILL'); } catch { /* ignore */ } throw e; }
    const eng = new BidiEngine(new BidiConnection(ws), { child, owned: true, info, downloadDir });
    try { await eng._init(); } catch (e) { try { child.kill('SIGKILL'); } catch { /* ignore */ } throw e; }
    return eng;
  }

  /** Attach to an already-running BiDi endpoint (used by tests and remote setups). */
  static async connect(url, { downloadDir, info = {} } = {}) {
    const ws = await WebSocketClient.connect(url);
    const eng = new BidiEngine(new BidiConnection(ws), { child: null, owned: false, info, downloadDir: downloadDir || require('node:os').tmpdir() });
    await eng._init();
    return eng;
  }

  async _init() {
    await this.conn.send('session.new', { capabilities: { alwaysMatch: {} } });
    for (const ev of SUBSCRIBE) { try { await this.conn.send('session.subscribe', { events: [ev] }); } catch { /* not supported by this build */ } }
  }

  isClosed() { return this._closed; }
  _markClosed() {
    if (this._closed) return;
    this._closed = true;
    if (this._exitHook) { process.removeListener('exit', this._exitHook); this._exitHook = null; }
    for (const d of Array.from(this._drivers.values())) d._markClosed();
    this.emit('closed');
  }

  _onEvent(m) {
    const p = m.params || {};
    if (m.method === 'browsingContext.downloadWillBegin') { this._lastDownload = { url: p.url, suggestedFilename: p.suggestedFilename }; return; }
    const d = p.context ? this._drivers.get(p.context) : null;
    if (d) d._onEvent(m.method, p);
  }

  async _top() {
    const { contexts } = await this.conn.send('browsingContext.getTree', {});
    return contexts;
  }
  async initialPageDriver() {
    const contexts = await this._top();
    if (contexts.length) { const c = contexts[0]; const d = new BidiPage(this, c.context, c.url); this._drivers.set(c.context, d); return d; }
    return this.newPageDriver();
  }
  async newPageDriver() {
    const { context } = await this.conn.send('browsingContext.create', { type: 'tab' });
    const d = new BidiPage(this, context, 'about:blank');
    this._drivers.set(context, d);
    return d;
  }

  async addInitScript(source) {
    await this.conn.send('script.addPreloadScript', { functionDeclaration: `() => { ${source}\n}` });
  }

  async getCookies() {
    const res = await this.conn.send('storage.getCookies', {});
    return (res.cookies || []).map((c) => ({
      name: c.name,
      value: c.value && c.value.type === 'base64' ? Buffer.from(c.value.value, 'base64').toString('utf8') : (c.value && c.value.value) || '',
      domain: c.domain, path: c.path, expires: c.expiry != null ? c.expiry : -1,
      httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: SAMESITE_OUT[c.sameSite] || 'Lax',
    }));
  }
  async setCookies(list) {
    for (const c of list) {
      const cookie = { name: c.name, value: { type: 'string', value: String(c.value) }, domain: c.domain, path: c.path || '/', httpOnly: !!c.httpOnly, secure: !!c.secure };
      if (c.sameSite) cookie.sameSite = String(c.sameSite).toLowerCase();
      if (c.expires > 0) cookie.expiry = Math.floor(c.expires);
      try { await this.conn.send('storage.setCookie', { cookie }); } catch { /* skip cookies the browser rejects */ }
    }
  }

  /** Firefox saves into the per-run download dir (prefs); watch it for the next finished file. */
  expectDownload() {
    const dir = this.downloadDir;
    const before = new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    this._lastDownload = null;
    return {
      wait: (timeoutMs) => new Promise((resolve, reject) => {
        const t0 = Date.now();
        let candidate = null;
        const tick = () => {
          if (this._closed) return reject(new Error('browser closed'));
          if (Date.now() - t0 > timeoutMs) return reject(new Error(`Timeout ${timeoutMs}ms exceeded while waiting for event "download"`));
          let names = [];
          try { names = fs.readdirSync(dir); } catch { /* dir vanished */ }
          const fresh = names.filter((n) => !before.has(n) && !/\.(part|crdownload|tmp)$/i.test(n) && !n.startsWith('.'));
          if (fresh.length) {
            const f = path.join(dir, fresh[0]);
            let size = -1;
            try { size = fs.statSync(f).size; } catch { /* racing a rename */ }
            if (candidate && candidate.file === f && candidate.size === size && size >= 0) {
              const dl = this._lastDownload || {};
              return resolve({ path: f, suggestedFilename: dl.suggestedFilename || fresh[0], url: dl.url || '' });
            }
            candidate = { file: f, size };
          }
          setTimeout(tick, 250);
        };
        tick();
      }),
    };
  }

  async close() {
    if (this._closed) return;
    try { await this.conn.send('browser.close', {}, 5000); } catch { /* connection drops as it closes */ }
    if (this.child && this.owned) {
      const t0 = Date.now();
      while (this.child.exitCode === null && this.child.signalCode === null && Date.now() - t0 < 6000) await sleep(100);
      if (this.child.exitCode === null && this.child.signalCode === null) { try { this.child.kill('SIGKILL'); } catch { /* ignore */ } }
    }
    this.conn.close();
    this._markClosed();
  }
}

module.exports = { BidiEngine, BidiConnection };
