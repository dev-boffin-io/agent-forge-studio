#!/usr/bin/env node
'use strict';

// Smoke test for the built-in browser engine (no internet needed).
//   node scripts/browser-smoke.js                      # default browser (or first supported one)
//   node scripts/browser-smoke.js --engine firefox     # force the Firefox / WebDriver BiDi back-end
//   node scripts/browser-smoke.js --engine chromium --headed
//   node scripts/browser-smoke.js --path /usr/bin/chromium
// Exit code 0 = every check passed.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const wd = require('../lib/webdriver');

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Smoke ✓</title></head><body style="margin:0">
<button id="b1" onclick="document.getElementById('out').textContent='clicked b1'">Create</button>
<button id="dlg" onclick="alert('hi'); document.getElementById('out').textContent='after alert'">Alert</button>
<div id="out"></div>
<input id="inp" placeholder="Type here">
<select id="sel"><option value="a">Alpha</option><option value="b">Beta</option></select>
<input type="file" id="f">
<div id="host"></div>
<script>
const sr = document.getElementById('host').attachShadow({mode:'open'});
sr.innerHTML = '<ytcp-button id="upl"><button aria-label="Upload videos" onclick="document.getElementById(\\'out\\')">Upload</button></ytcp-button><span>Deep Text</span>';
</script>
<div style="height:3000px"></div>
<button id="far" onclick="document.getElementById('out').textContent='far clicked'">Far</button>
</body></html>`;

async function runSmoke({ engine, browserPath, headless = true, log = () => {} } = {}) {
  const results = [];
  const check = async (name, fn) => {
    try { const detail = await fn(); results.push({ name, ok: true, detail }); log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
    catch (e) { results.push({ name, ok: false, detail: e.message }); log(`  FAIL ${name} — ${e.message}`); }
  };
  const eq = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what || 'value'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-smoke-'));
  const srv = http.createServer((req, res) => {
    if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=abc123; Path=/' }); res.end('<a id="dl" href="/file">Download report</a>'); }
    else if (req.url === '/file') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"' }); res.end(Buffer.from('hello-download')); }
    else if (req.url === '/cookie') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(String(req.headers.cookie || '')); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  let h;
  try {
    h = await wd.launch({ headless, profileRoot: path.join(tmp, 'profiles'), browserPath, engine, timeout: 10000 });
  } catch (e) {
    srv.close();
    results.push({ name: 'launch', ok: false, detail: e.message });
    return { results, info: null };
  }
  const { page, context, browser, info } = h;
  log(`browser: ${info.label} (${info.engine === 'firefox' ? 'WebDriver BiDi' : 'CDP'}, ${info.source}, headless=${info.headless})`);

  await check('goto + title + url', async () => {
    const r = await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE), { waitUntil: 'domcontentloaded' });
    eq(await page.title(), 'Smoke ✓', 'title');
    if (!page.url().startsWith('data:')) throw new Error('url() = ' + page.url());
    return 'status ' + r.status();
  });
  await check('click by text=', async () => { await page.locator('text=Create').first().click(); eq(await page.evaluate(() => document.getElementById('out').textContent), 'clicked b1'); });
  await check('type ascii + Bengali', async () => {
    const l = page.locator('#inp').first();
    await l.click(); await l.pressSequentially('hello বাংলা', { delay: 5 });
    eq(await page.evaluate(() => document.getElementById('inp').value), 'hello বাংলা');
  });
  await check('select-all + delete (ControlOrMeta+a)', async () => {
    await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Delete');
    eq(await page.evaluate(() => document.getElementById('inp').value), '');
  });
  await check('Enter key + selectOption', async () => {
    await page.keyboard.press('Enter');
    await page.locator('#sel').first().selectOption('Beta');
    eq(await page.evaluate(() => document.getElementById('sel').value), 'b');
  });
  await check('shadow DOM: aria-label=, css descendant, role=', async () => {
    const b = await page.locator('aria-label=Upload videos').first().boundingBox();
    if (!b || b.width <= 0) throw new Error('no box');
    eq(await page.locator('ytcp-button#upl button').count(), 1, 'css count');
    eq(await page.locator('role=button[name="Upload videos"]').count(), 1, 'role count');
    eq(await page.locator('text="Deep Text"').first().isVisible(), true, 'text exact');
  });
  await check('scroll into view + click far element', async () => {
    await page.locator('#far').first().click();
    eq(await page.evaluate(() => document.getElementById('out').textContent), 'far clicked');
  });
  await check('setInputFiles', async () => {
    const f = path.join(tmp, 'up.txt'); fs.writeFileSync(f, 'x');
    await page.locator('input[type=file]').first().setInputFiles([f]);
    eq(await page.evaluate(() => document.getElementById('f').files[0].name), 'up.txt');
  });
  await check('mouse.wheel scrolls', async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.mouse.move(100, 100, { steps: 4 }); await page.mouse.wheel(0, 400); await page.waitForTimeout(300);
    if (!(await page.evaluate(() => scrollY)) > 0) throw new Error('did not scroll');
  });
  await check('screenshot png', async () => {
    const f = path.join(tmp, 's.png'); await page.screenshot({ path: f });
    const b = fs.readFileSync(f); if (b.length < 200 || b.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
    return b.length + ' bytes';
  });
  await check('JS dialog does not block the page', async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#dlg').first().click();
    await page.waitForTimeout(300);
    eq(await page.evaluate(() => document.getElementById('out').textContent), 'after alert');
  });
  await check('missing element → timeout error', async () => {
    try { await page.locator('#nope').first().click({ timeout: 600 }); } catch (e) { if (/Timeout/.test(e.message)) return; throw e; }
    throw new Error('expected a timeout');
  });
  await check('goto http + cookies via context.request', async () => {
    const r = await page.goto(base + '/page', { waitUntil: 'domcontentloaded' });
    eq(r.status(), 200, 'status');
    const res = await context.request.get(base + '/cookie');
    eq(Buffer.from(await res.body()).toString(), 'sid=abc123', 'cookie header');
  });
  await check('download by click', async () => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.locator('#dl').first().click()]);
    eq(dl.suggestedFilename(), 'report.bin', 'filename');
    eq(fs.readFileSync(await dl.path()).toString(), 'hello-download', 'content');
  });
  await check('storageState written', async () => {
    const f = path.join(tmp, 'state.json');
    const st = await context.storageState({ path: f });
    if (!st.cookies.some((c) => c.name === 'sid')) throw new Error('sid cookie missing');
    eq(JSON.parse(fs.readFileSync(f, 'utf8')).cookies.length > 0, true);
  });
  await check('close', async () => { await browser.close(); });

  srv.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  return { results, info };
}

module.exports = { runSmoke };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const arg = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : undefined; };
  runSmoke({ engine: arg('engine'), browserPath: arg('path'), headless: !argv.includes('--headed'), log: console.log })
    .then(({ results }) => {
      const bad = results.filter((r) => !r.ok);
      console.log(`\n${results.length - bad.length}/${results.length} checks passed`);
      process.exit(bad.length ? 1 : 0);
    })
    .catch((e) => { console.error(e); process.exit(2); });
}
