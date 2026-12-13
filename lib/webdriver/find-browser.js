'use strict';

// Find a browser to drive. Order: explicit path → the system default browser (if we can drive it)
// → first installed browser we can drive. Chromium family → CDP, Firefox family → WebDriver BiDi.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MIN_FIREFOX = 128; // BiDi (input.setFiles, storage, preload scripts) is dependable from here

const env = (k) => process.env[k] || '';
const win = (...p) => p.filter(Boolean).join('\\');
const pf = env('ProgramFiles'), pf86 = env('ProgramFiles(x86)'), lad = env('LOCALAPPDATA');

const BROWSERS = [
  { id: 'chrome', engine: 'chromium', label: 'Google Chrome',
    linux: ['google-chrome', 'google-chrome-stable', 'chrome', '/opt/google/chrome/chrome'],
    win: [win(pf, 'Google\\Chrome\\Application\\chrome.exe'), win(pf86, 'Google\\Chrome\\Application\\chrome.exe'), win(lad, 'Google\\Chrome\\Application\\chrome.exe')],
    mac: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] },
  { id: 'edge', engine: 'chromium', label: 'Microsoft Edge',
    linux: ['microsoft-edge', 'microsoft-edge-stable', '/opt/microsoft/msedge/msedge'],
    win: [win(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'), win(pf, 'Microsoft\\Edge\\Application\\msedge.exe'), win(lad, 'Microsoft\\Edge\\Application\\msedge.exe')],
    mac: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] },
  { id: 'brave', engine: 'chromium', label: 'Brave',
    linux: ['brave-browser', 'brave', 'brave-browser-stable'],
    win: [win(pf, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'), win(pf86, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'), win(lad, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe')],
    mac: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'] },
  { id: 'chromium', engine: 'chromium', label: 'Chromium',
    linux: ['chromium', 'chromium-browser', '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser', '/snap/bin/chromium'],
    win: [win(lad, 'Chromium\\Application\\chrome.exe')],
    mac: ['/Applications/Chromium.app/Contents/MacOS/Chromium'] },
  { id: 'vivaldi', engine: 'chromium', label: 'Vivaldi',
    linux: ['vivaldi', 'vivaldi-stable'],
    win: [win(lad, 'Vivaldi\\Application\\vivaldi.exe'), win(pf, 'Vivaldi\\Application\\vivaldi.exe')],
    mac: ['/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'] },
  { id: 'opera', engine: 'chromium', label: 'Opera',
    linux: ['opera'],
    win: [win(lad, 'Programs\\Opera\\opera.exe'), win(pf, 'Opera\\opera.exe')],
    mac: ['/Applications/Opera.app/Contents/MacOS/Opera'] },
  { id: 'firefox', engine: 'firefox', label: 'Mozilla Firefox',
    linux: ['firefox', 'firefox-esr', 'firefox-developer-edition', '/usr/lib/firefox/firefox', '/usr/lib/firefox-esr/firefox-esr', '/snap/bin/firefox'],
    win: [win(pf, 'Mozilla Firefox\\firefox.exe'), win(pf86, 'Mozilla Firefox\\firefox.exe')],
    mac: ['/Applications/Firefox.app/Contents/MacOS/firefox'] },
];

const FIREFOX_FAMILY = /firefox|librewolf|waterfox|floorp|icecat|zen/i;

function isExecutable(p) {
  try { fs.accessSync(p, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

function onPath(name) {
  if (path.isAbsolute(name)) return isExecutable(name) ? name : null;
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) { const f = path.join(dir, name + ext); if (isExecutable(f)) return f; }
  }
  return null;
}

function candidatesFor(b) {
  const list = process.platform === 'win32' ? b.win : process.platform === 'darwin' ? [...b.mac, ...b.mac.map((p) => path.join(os.homedir(), p))] : b.linux;
  return list || [];
}

function resolveExe(b) {
  for (const c of candidatesFor(b)) {
    if (!c) continue;
    const hit = process.platform === 'win32' || process.platform === 'darwin' ? (isExecutable(c) ? c : null) : onPath(c);
    if (hit) return hit;
  }
  return null;
}

function run(cmd, args, timeout = 3000) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; }
}

function idFromText(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return null;
  if (/firefox/.test(t)) return 'firefox';
  if (/edge|msedge/.test(t)) return 'edge';
  if (/brave/.test(t)) return 'brave';
  if (/vivaldi/.test(t)) return 'vivaldi';
  if (/opera/.test(t)) return 'opera';
  if (/chromium/.test(t)) return 'chromium';
  if (/chrome/.test(t)) return 'chrome';
  return null;
}

/** Best-effort id of the OS default browser ('chrome', 'firefox', …) or null. */
function defaultBrowserId() {
  try {
    if (process.platform === 'linux') {
      let out = run('xdg-settings', ['get', 'default-web-browser']).trim();
      if (!out) out = run('xdg-mime', ['query', 'default', 'x-scheme-handler/https']).trim();
      return idFromText(out);
    }
    if (process.platform === 'win32') {
      const out = run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId']);
      const m = /ProgId\s+REG_SZ\s+(\S+)/i.exec(out);
      const prog = m ? m[1] : '';
      if (/^ChromeHTML/i.test(prog)) return 'chrome';
      if (/^MSEdge/i.test(prog)) return 'edge';
      if (/^Firefox/i.test(prog)) return 'firefox';
      if (/^Brave/i.test(prog)) return 'brave';
      if (/^Vivaldi/i.test(prog)) return 'vivaldi';
      if (/^Opera/i.test(prog)) return 'opera';
      return null;
    }
    if (process.platform === 'darwin') {
      const out = run('defaults', ['read', path.join(os.homedir(), 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure'), 'LSHandlers'], 4000);
      const m = /LSHandlerRoleAll\s*=\s*"?([\w.\-]+)"?;\s*LSHandlerURLScheme\s*=\s*https/i.exec(out) || /LSHandlerURLScheme\s*=\s*https;\s*LSHandlerRoleAll\s*=\s*"?([\w.\-]+)"?/i.exec(out);
      return m ? idFromText(m[1].replace(/^com\.google\.chrome$/i, 'chrome').replace(/^com\.microsoft\.edgemac$/i, 'edge')) : null;
    }
  } catch { /* detection is best-effort */ }
  return null;
}

function classifyPath(exe) {
  const base = path.basename(exe).toLowerCase();
  const known = BROWSERS.find((b) => candidatesFor(b).some((c) => path.basename(c).toLowerCase() === base)) || BROWSERS.find((b) => b.id === idFromText(base));
  const engine = FIREFOX_FAMILY.test(base) ? 'firefox' : 'chromium';
  return { id: known ? known.id : (idFromText(base) || path.basename(exe).replace(/\.exe$/i, '')), engine, label: known ? known.label : path.basename(exe) };
}

function firefoxMajor(exe) {
  if (process.platform === 'win32') return null; // --version does not print there; assume a current build
  const m = /(\d+)\.\d+/.exec(run(exe, ['--version'], 5000));
  return m ? Number(m[1]) : null;
}

function installHelp() {
  if (process.platform === 'win32') return 'Install Chrome/Edge/Firefox, or set AFS_BROWSER_PATH to its .exe.';
  if (process.platform === 'darwin') return 'Install Chrome/Edge/Firefox, or set AFS_BROWSER_PATH.';
  return 'Install one, e.g. "sudo apt install chromium" (Termux/proot-Debian) or "sudo apt install firefox-esr", or set AFS_BROWSER_PATH=/path/to/browser.';
}

/**
 * opts: { path, engine: 'auto'|'chromium'|'firefox', preferDefault = true }
 * env : AFS_BROWSER_PATH, AFS_BROWSER_ENGINE
 * Returns { id, engine, exe, label, source: 'explicit'|'default'|'fallback', defaultBrowser }
 */
function findBrowser(opts = {}) {
  const wantPath = opts.path || env('AFS_BROWSER_PATH');
  const wantEngine = String(opts.engine || env('AFS_BROWSER_ENGINE') || 'auto').toLowerCase();
  const def = opts.preferDefault === false ? null : defaultBrowserId();

  if (wantPath) {
    const exe = path.isAbsolute(wantPath) ? wantPath : onPath(wantPath);
    if (!exe || !isExecutable(exe)) throw new Error(`browser not found at "${wantPath}" (AFS_BROWSER_PATH / config browser.path)`);
    const c = classifyPath(exe);
    return { ...c, engine: wantEngine === 'chromium' || wantEngine === 'firefox' ? wantEngine : c.engine, exe, source: 'explicit', defaultBrowser: def };
  }

  const usable = (b) => wantEngine === 'auto' || b.engine === wantEngine;
  const check = (b) => {
    const exe = resolveExe(b);
    if (!exe) return null;
    if (b.engine === 'firefox') { const v = firefoxMajor(exe); if (v != null && v < MIN_FIREFOX) return { exe, tooOld: v }; }
    return { exe };
  };

  const tried = [];
  const pick = (b, source) => {
    const r = check(b);
    if (!r) return null;
    if (r.tooOld) { tried.push(`${b.label} ${r.tooOld} (needs ${MIN_FIREFOX}+)`); return null; }
    return { id: b.id, engine: b.engine, exe: r.exe, label: b.label, source, defaultBrowser: def };
  };

  if (def) {
    const b = BROWSERS.find((x) => x.id === def);
    if (b && usable(b)) { const hit = pick(b, 'default'); if (hit) return hit; }
  }
  for (const b of BROWSERS) {
    if (!usable(b)) continue;
    const hit = pick(b, 'fallback');
    if (hit) return hit;
  }
  throw new Error(`no supported browser found (Chrome, Edge, Brave, Chromium, Vivaldi, Opera or Firefox ${MIN_FIREFOX}+${tried.length ? '; skipped: ' + tried.join(', ') : ''}). ${installHelp()}`);
}

module.exports = { findBrowser, defaultBrowserId, classifyPath, BROWSERS, MIN_FIREFOX, idFromText };
