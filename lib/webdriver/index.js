'use strict';

// Zero-dependency browser automation: Playwright-shaped API over CDP (Chromium family) or
// WebDriver BiDi (Firefox). `launch()` finds a browser, starts it with a persistent profile and
// returns { browser, context, page, info }.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findBrowser, defaultBrowserId } = require('./find-browser');
const { Browser, Context } = require('./page');

function autoHeadless(requested) {
  if (requested != null) return !!requested;
  if (/^(1|true|yes)$/i.test(process.env.AFS_BROWSER_HEADLESS || '')) return true;
  // no display (Termux/proot, servers, CI) → a visible window is impossible
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return true;
  return false;
}

/**
 * opts: { headless, profileRoot, authFile, timeout, browserPath, engine }
 *  - profileRoot: folder that holds one persistent profile per browser (login survives restarts)
 *  - authFile   : optional Playwright-style storage-state JSON; cookies it has that the profile lacks are restored
 */
async function launch(opts = {}) {
  const bidiUrl = opts.bidiUrl || process.env.AFS_BIDI_URL; // attach to an already-running WebDriver BiDi endpoint instead of launching
  if (bidiUrl) return attachBidi(bidiUrl, opts);
  const found = findBrowser({ path: opts.browserPath, engine: opts.engine });
  const headless = autoHeadless(opts.headless);
  const profileRoot = opts.profileRoot || path.join(os.homedir(), '.afs-browser');
  const userDataDir = path.join(profileRoot, 'profile-' + found.id);
  const freshProfile = !fs.existsSync(userDataDir);
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-dl-'));
  const info = { ...found, headless, userDataDir };

  const Engine = found.engine === 'firefox' ? require('./bidi').BidiEngine : require('./cdp').CdpEngine;
  const engine = await Engine.launch({ exe: found.exe, userDataDir, headless, downloadDir, info });
  engine.on('closed', () => { try { fs.rmSync(downloadDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const browser = new Browser(engine);
  const context = new Context(engine, { timeout: opts.timeout || 30000 });
  await context.addInitScript(() => {
    try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch (e) { /* ignore */ }
  });

  // bring a login saved by an older (Playwright) build into the profile
  if (opts.authFile && fs.existsSync(opts.authFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(opts.authFile, 'utf8'));
      const have = new Set((await engine.getCookies()).map((c) => `${c.name}|${c.domain}|${c.path}`));
      const missing = (state.cookies || []).filter((c) => !have.has(`${c.name}|${c.domain}|${c.path}`));
      if (missing.length) await engine.setCookies(missing);
      if (freshProfile && Array.isArray(state.origins) && state.origins.length) {
        await context.addInitScript((origins) => {
          try {
            const o = origins.find((x) => x.origin === location.origin);
            if (o) for (const it of o.localStorage || []) if (localStorage.getItem(it.name) === null) localStorage.setItem(it.name, it.value);
          } catch (e) { /* ignore */ }
        }, state.origins);
      }
    } catch { /* unreadable state file — start from the profile alone */ }
  }

  const page = await context._adopt(await engine.initialPageDriver());
  return { browser, context, page, info };
}

async function attachBidi(url, opts) {
  const { BidiEngine } = require('./bidi');
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-dl-'));
  const info = { id: 'bidi', engine: 'firefox', label: 'WebDriver BiDi endpoint', exe: url, source: 'explicit', headless: !!opts.headless, defaultBrowser: null };
  const engine = await BidiEngine.connect(url, { downloadDir, info });
  const browser = new Browser(engine);
  const context = new Context(engine, { timeout: opts.timeout || 30000 });
  const page = await context._adopt(await engine.initialPageDriver());
  return { browser, context, page, info };
}

module.exports = { launch, findBrowser, defaultBrowserId, autoHeadless };
