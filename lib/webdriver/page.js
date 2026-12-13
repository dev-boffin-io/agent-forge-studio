'use strict';

// Playwright-shaped Page / Locator / Context / Browser built on a small "driver" interface that the
// CDP (Chromium) and BiDi (Firefox) back-ends implement. Only the subset the studio uses is here.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const keys = require('./keys');
const { INSTALL_SNIPPET } = require('./inpage');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRANSIENT = /context.*(destroyed|not found|was removed)|no such (frame|window|execution context)|cannot find context|execution context|inspected target navigated|detached|navigat/i;

class TimeoutError extends Error { constructor(m) { super(m); this.name = 'TimeoutError'; } }

/** Wrap an expression so it runs with the in-page helper present and always returns a JSON string. */
function wrap(expr) {
  return `(async()=>{${INSTALL_SNIPPET}const __r=await(${expr});return __r===undefined?'':JSON.stringify(__r);})()`;
}

function cleanError(e) {
  const msg = String((e && e.message) || e);
  return msg.split('\n')[0].replace(/^Uncaught\s+/, '').replace(/^Error:\s*/, '');
}

class Download {
  constructor(info) { this._i = info; }
  async path() { return this._i.path; }
  suggestedFilename() { return this._i.suggestedFilename || ''; }
  url() { return this._i.url || ''; }
}

class Locator {
  constructor(page, selector, index = 'first') {
    this._page = page;
    this._selector = String(selector);
    this._index = index;
  }
  page() { return this._page; }
  first() { return new Locator(this._page, this._selector, 'first'); }
  last() { return new Locator(this._page, this._selector, -1); }
  nth(i) { return new Locator(this._page, this._selector, Number(i)); }
  toString() { return `locator(${this._selector})`; }

  _pick() { return `__afs.pick(${JSON.stringify(this._selector)},${JSON.stringify(this._index)})`; }
  _timeout(opts) { return (opts && opts.timeout != null ? Number(opts.timeout) : this._page._timeout); }

  async _info() {
    return this._page._evalJson(`__afs.info(${JSON.stringify(this._selector)},${JSON.stringify(this._index)})`);
  }

  async count() {
    const r = await this._page._evalJson(`__afs.queryAll(${JSON.stringify(this._selector)}).length`);
    return r || 0;
  }

  async _waitAttached(timeout) {
    const t0 = Date.now();
    for (;;) {
      const i = await this._info();
      if (i && i.found) return i;
      if (Date.now() - t0 >= timeout) throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting for ${this._selector}`);
      await sleep(100);
    }
  }

  async waitFor(opts = {}) {
    const state = opts.state || 'visible';
    const timeout = this._timeout(opts);
    const t0 = Date.now();
    for (;;) {
      const i = await this._info();
      const found = !!(i && i.found);
      const ok = state === 'attached' ? found
        : state === 'detached' ? !found
          : state === 'hidden' ? (!found || !i.visible)
            : (found && i.visible);
      if (ok) return;
      if (Date.now() - t0 >= timeout) throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting for ${this._selector} to be ${state}`);
      await sleep(100);
    }
  }

  async isVisible() { const i = await this._info(); return !!(i && i.found && i.visible); }

  async boundingBox() {
    const i = await this._info();
    if (!i || !i.found || !i.visible) return null;
    return i.box;
  }

  async evaluate(fn, ...args) {
    await this._waitAttached(this._page._timeout);
    const argSrc = args.map((a) => (a === undefined ? 'undefined' : JSON.stringify(a))).join(',');
    const call = typeof fn === 'function' ? `(${fn.toString()})` : `(el)=>(${fn})`;
    return this._page._evalJson(`(async()=>{const __p=${this._pick()};if(!__p.el)throw new Error('element not found');return await ${call}(__p.el${argSrc ? ',' + argSrc : ''});})()`);
  }

  async textContent() { return this.evaluate((el) => el.textContent); }
  async innerText() { return this.evaluate((el) => el.innerText); }
  async inputValue() { return this.evaluate((el) => el.value); }
  async getAttribute(name) { return this.evaluate((el, n) => el.getAttribute(n), String(name)); }
  async focus() { return this.evaluate((el) => { el.focus(); return true; }); }

  async click(opts = {}) {
    const timeout = this._timeout(opts);
    const t0 = Date.now();
    let last = 'not found';
    let prev = null;
    for (;;) {
      const r = await this._page._evalJson(`__afs.prepClick(${JSON.stringify(this._selector)},${JSON.stringify(this._index)})`);
      if (r && r.state === 'ok') {
        // wait until the element stops moving (two equal samples)
        if (prev && Math.abs(prev.x - r.x) < 1 && Math.abs(prev.y - r.y) < 1) {
          await this._page._driver.mouseClick(r.x, r.y, { delay: Number(opts.delay) || 0 });
          this._page._mouse = { x: r.x, y: r.y };
          return;
        }
        prev = r;
        await sleep(60);
        continue;
      }
      prev = null;
      last = r && r.state === 'obscured' ? `element is covered by <${r.by}>` : r && r.state === 'hidden' ? 'element is not visible' : 'element not found';
      if (Date.now() - t0 >= timeout) throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting to click ${this._selector}: ${last}`);
      await sleep(120);
    }
  }

  async pressSequentially(text, opts = {}) {
    await this._waitAttached(this._page._timeout);
    await this.focus();
    const delay = Number(opts.delay) || 0;
    for (const ch of keys.graphemes(text)) {
      await this._page._driver.typeChar(ch);
      if (delay) await sleep(delay);
    }
  }

  async fill(text) {
    await this._waitAttached(this._page._timeout);
    await this.focus();
    await this._page.keyboard.press('ControlOrMeta+a');
    await this._page.keyboard.press('Delete');
    await this._page._driver.insertText(String(text));
  }

  async setInputFiles(files) {
    const list = (Array.isArray(files) ? files : [files]).filter(Boolean).map((f) => path.resolve(String(f)));
    for (const f of list) fs.accessSync(f);
    await this._waitAttached(this._page._timeout);
    const h = await this._page._driver.evalHandle(wrapRaw(this._pick() + '.el'));
    if (!h) throw new Error(`element for ${this._selector} disappeared`);
    try { await this._page._driver.setFiles(h, list); }
    finally { try { await this._page._driver.releaseHandle(h); } catch { /* ignore */ } }
  }

  async selectOption(spec) {
    await this._waitAttached(this._page._timeout);
    return this._page._evalJson(`(async()=>{const __p=${this._pick()};if(!__p.el)throw new Error('element not found');return __afs.selectOption(__p.el,${JSON.stringify(spec)});})()`);
  }
}

/** Expression for handle-returning evaluations (no JSON wrapping). */
function wrapRaw(expr) { return `(()=>{${INSTALL_SNIPPET}return ${expr};})()`; }

class Page extends EventEmitter {
  constructor(context, driver) {
    super();
    this._ctx = context;
    this._driver = driver;
    this._timeout = 30000;
    this._closed = false;
    this._mouse = null;
    this.keyboard = {
      press: (spec, opts) => this._press(spec, opts),
      type: async (text, opts = {}) => { for (const ch of keys.graphemes(text)) { await driver.typeChar(ch); if (opts.delay) await sleep(opts.delay); } },
      insertText: (text) => driver.insertText(String(text)),
    };
    this.mouse = {
      move: (x, y, opts = {}) => this._mouseMove(x, y, opts),
      click: async (x, y, opts = {}) => { await driver.mouseClick(x, y, { delay: Number(opts.delay) || 0 }); this._mouse = { x, y }; },
      wheel: (dx, dy) => this._wheel(dx, dy),
    };
    driver.on('closed', () => { if (!this._closed) { this._closed = true; this.emit('close'); } });
  }

  context() { return this._ctx; }
  setDefaultTimeout(ms) { this._timeout = Number(ms) || 30000; }
  isClosed() { return this._closed; }
  url() { return this._driver.currentUrl(); }
  locator(selector) { return new Locator(this, selector); }
  waitForTimeout(ms) { return sleep(Number(ms) || 0); }
  async bringToFront() { if (this._driver.bringToFront) await this._driver.bringToFront(); }

  async _evalJson(expr, attempts = 6) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        const out = await this._driver.evalString(wrap(expr));
        return out === undefined || out === '' ? undefined : JSON.parse(out);
      } catch (e) {
        lastErr = e;
        if (i < attempts - 1 && TRANSIENT.test(String(e && e.message))) { await sleep(150 * (i + 1)); continue; }
        break;
      }
    }
    throw new Error(cleanError(lastErr));
  }

  async evaluate(fn, arg) {
    const call = typeof fn === 'function' ? `(${fn.toString()})` : `(()=>(${fn}))`;
    const argSrc = arg === undefined ? '' : JSON.stringify(arg);
    return this._evalJson(`${call}(${argSrc})`);
  }

  async title() { return (await this._evalJson('document.title')) || ''; }

  async goto(url, opts = {}) {
    const timeout = opts.timeout != null ? Number(opts.timeout) : this._timeout;
    const res = await this._driver.navigate(String(url), { timeoutMs: timeout, waitUntil: opts.waitUntil || 'load' });
    return { status: () => (res && res.status != null ? res.status : null), url: () => this.url(), ok: () => !res || res.status == null || (res.status >= 200 && res.status < 400) };
  }

  async screenshot(opts = {}) {
    const buf = await this._driver.screenshot({ fullPage: !!opts.fullPage });
    if (opts.path) { fs.mkdirSync(path.dirname(opts.path), { recursive: true }); fs.writeFileSync(opts.path, buf); }
    return buf;
  }

  waitForEvent(name, opts = {}) {
    const timeout = opts.timeout != null ? Number(opts.timeout) : this._timeout;
    if (name === 'download') {
      // arm synchronously: callers do Promise.all([page.waitForEvent('download'), click()])
      const waiter = this._ctx._engine.expectDownload();
      return waiter.wait(timeout).then((d) => new Download(d));
    }
    if (name === 'close') return new Promise((resolve) => this.once('close', () => resolve(this)));
    return Promise.reject(new Error(`waitForEvent("${name}") is not supported`));
  }

  async _press(spec, opts = {}) {
    const chord = keys.parseChord(spec);
    await this._driver.keyPress(chord);
    if (opts && opts.delay) await sleep(opts.delay);
  }

  async _mouseMove(x, y, { steps = 1 } = {}) {
    const from = this._mouse || { x, y };
    const n = Math.max(1, Math.floor(steps));
    const pts = [];
    for (let i = 1; i <= n; i++) pts.push({ x: from.x + ((x - from.x) * i) / n, y: from.y + ((y - from.y) * i) / n });
    await this._driver.mouseMove(pts);
    this._mouse = { x, y };
  }

  async _wheel(dx, dy) {
    let at = this._mouse;
    if (!at) {
      const v = await this._evalJson('[innerWidth/2,innerHeight/2]');
      at = { x: v[0], y: v[1] };
    }
    await this._driver.wheel(at.x, at.y, Number(dx) || 0, Number(dy) || 0);
  }

  async close() { await this._driver.close(); }
}

function cookieHeaderFor(cookies, url) {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const secure = u.protocol === 'https:';
  const now = Date.now() / 1000;
  const pairs = [];
  for (const c of cookies) {
    const dom = String(c.domain || '').toLowerCase().replace(/^\./, '');
    if (!dom) continue;
    if (!(host === dom || host.endsWith('.' + dom))) continue;
    if (c.secure && !secure) continue;
    if (c.path && !u.pathname.startsWith(c.path)) continue;
    if (c.expires > 0 && c.expires < now) continue;
    pairs.push(`${c.name}=${c.value}`);
  }
  return pairs.join('; ');
}

class Context extends EventEmitter {
  constructor(engine, opts = {}) {
    super();
    this._engine = engine;
    this._pages = [];
    this._timeout = opts.timeout || 30000;
    this._ua = null;
    this.request = { get: (url, o) => this._requestGet(url, o) };
    engine.on('closed', () => this.emit('close'));
  }
  pages() { return this._pages.filter((p) => !p.isClosed()); }
  async _adopt(driver) {
    const p = new Page(this, driver);
    p.setDefaultTimeout(this._timeout);
    this._pages.push(p);
    return p;
  }
  async newPage() { return this._adopt(await this._engine.newPageDriver()); }
  async addInitScript(fn, arg) {
    const src = typeof fn === 'function' ? `(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)});` : String(fn);
    await this._engine.addInitScript(src);
  }
  async cookies() { return this._engine.getCookies(); }
  async addCookies(list) { return this._engine.setCookies(list); }

  /** Playwright-compatible storage state: {cookies, origins:[{origin, localStorage:[{name,value}]}]} */
  async storageState(opts = {}) {
    const cookies = await this._engine.getCookies();
    const origins = [];
    const page = this.pages()[0];
    if (page) {
      try {
        const o = await page._evalJson(`(()=>{try{return{origin:location.origin,items:Object.keys(localStorage).map(k=>({name:k,value:localStorage.getItem(k)}))}}catch(e){return null}})()`);
        if (o && o.origin && o.origin !== 'null') origins.push({ origin: o.origin, localStorage: o.items });
      } catch { /* page may be mid-navigation */ }
    }
    let prevOrigins = [];
    if (opts.path) { try { prevOrigins = JSON.parse(fs.readFileSync(opts.path, 'utf8')).origins || []; } catch { /* first save */ } }
    for (const po of prevOrigins) if (!origins.some((o) => o.origin === po.origin)) origins.push(po);
    const state = { cookies, origins };
    if (opts.path) { fs.mkdirSync(path.dirname(opts.path), { recursive: true }); fs.writeFileSync(opts.path, JSON.stringify(state, null, 2)); }
    return state;
  }

  async _requestGet(url, opts = {}) {
    const timeout = opts.timeout != null ? Number(opts.timeout) : 30000;
    const page = this.pages()[0];
    if (!this._ua && page) { try { this._ua = await page._evalJson('navigator.userAgent'); } catch { /* ignore */ } }
    let cookies = [];
    try { cookies = await this._engine.getCookies(); } catch { /* ignore */ }
    const headers = { 'accept-language': 'en-US,en;q=0.9' };
    if (this._ua) headers['user-agent'] = this._ua;
    const ck = cookieHeaderFor(cookies, String(url));
    if (ck) headers.cookie = ck;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(String(url), { headers, redirect: 'follow', signal: ac.signal });
      const body = Buffer.from(await res.arrayBuffer());
      const hdrs = {};
      res.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      return { ok: () => res.ok, status: () => res.status, headers: () => hdrs, body: async () => body, url: () => res.url };
    } catch (e) {
      if (e && e.name === 'AbortError') throw new TimeoutError(`Timeout ${timeout}ms exceeded fetching ${url}`);
      throw e;
    } finally { clearTimeout(timer); }
  }
}

class Browser extends EventEmitter {
  constructor(engine) { super(); this._engine = engine; engine.on('closed', () => this.emit('disconnected')); }
  async close() { await this._engine.close(); }
  isConnected() { return !this._engine.isClosed(); }
}

module.exports = { Page, Locator, Context, Browser, Download, TimeoutError, sleep, wrap, wrapRaw };
