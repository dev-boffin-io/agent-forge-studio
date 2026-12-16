/* Workers tab — start/stop the local media workers (tts, render, captions, graphics, blender, desktop) and see if they're running. */
(function () {
  const $ = (id) => document.getElementById(id);
  const LABEL = { running: 'Running', starting: 'Starting…', stopped: 'Stopped', external: 'Running (external)' };
  let timer = null, logFor = null, busy = new Set();

  async function api(path, method = 'GET', body) {
    const r = await fetch('/api/workers' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmt = (s) => (s == null ? '' : s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm');

  function render(data) {
    $('wkLauncher').textContent = data.launcher ? 'launcher: ' + data.launcher : '⚠ afs-workers not found (set AFS_WORKERS_BIN)';
    const up = data.workers.filter((w) => w.running).length;
    const badge = $('workersBadge');
    badge.hidden = false; badge.textContent = up + '/' + data.workers.length;
    badge.className = 'wk-badge ' + (up === data.workers.length ? 'ok' : up ? 'part' : 'off');
    $('wkList').innerHTML = data.workers.map((w) => {
      const b = busy.has(w.name);
      const on = w.state === 'running' || w.state === 'external' || w.state === 'starting';
      return `<div class="wk-card" data-w="${w.name}">
        <span class="wk-dot ${w.state}"></span>
        <div class="wk-main">
          <div class="wk-name">${w.name} <span class="wk-state ${w.state}">${LABEL[w.state] || w.state}</span></div>
          <div class="wk-dim">${esc(w.info)} · :${w.port}${w.uptimeSec != null ? ' · up ' + fmt(w.uptimeSec) : ''}${w.restarts ? ' · restarts ' + w.restarts : ''}${w.state === 'external' ? ' · started outside the studio' : ''}${!w.local ? ' · remote' : ''}</div>
        </div>
        <label class="wk-always" title="Start with the studio and restart automatically if it crashes"><input type="checkbox" data-act="always" ${w.alwaysOn ? 'checked' : ''} ${w.local ? '' : 'disabled'}/> always on</label>
        <button class="btn small primary" data-act="start" ${b || on || !w.local ? 'disabled' : ''}>▶ Start</button>
        <button class="btn small danger" data-act="stop" ${b || !w.managed ? 'disabled' : ''}>■ Stop</button>
        <button class="btn small ghost" data-act="logs">Logs</button>
      </div>`;
    }).join('');
  }

  async function refresh() {
    try { render(await api('')); } catch (e) { $('wkLauncher').textContent = '⚠ ' + e.message; }
    if (logFor) showLog(logFor, true);
  }

  async function showLog(name, quiet) {
    const pre = $('wkLog');
    try {
      const j = await api('/' + name + '/logs');
      logFor = name; pre.hidden = false;
      pre.textContent = '— ' + name + ' —\n' + (j.lines.length ? j.lines.join('\n') : '(no output — only workers started from this studio are logged)');
      if (!quiet) pre.scrollTop = pre.scrollHeight;
    } catch { /* ignore */ }
  }

  async function act(name, action, body) {
    busy.add(name); refresh();
    try { await api('/' + name + '/' + action, 'POST', body); }
    catch (e) { alert(name + ': ' + e.message); }
    busy.delete(name); refresh();
  }

  function bind() {
    $('wkList').addEventListener('click', (e) => {
      const el = e.target.closest('[data-act]'); const card = e.target.closest('[data-w]');
      if (!el || !card) return;
      const name = card.dataset.w, a = el.dataset.act;
      if (a === 'start' || a === 'stop') act(name, a);
      else if (a === 'logs') showLog(name);
      else if (a === 'always') act(name, 'always-on', { enabled: el.checked });
    });
    $('wkStartAll').addEventListener('click', async () => { $('wkStartAll').disabled = true; try { await api('/start-all', 'POST'); } catch (e) { alert(e.message); } $('wkStartAll').disabled = false; refresh(); });
    $('wkStopAll').addEventListener('click', async () => { if (!confirm('Stop every worker started from this studio?')) return; $('wkStopAll').disabled = true; try { await api('/stop-all', 'POST'); } catch (e) { alert(e.message); } $('wkStopAll').disabled = false; refresh(); });
    $('wkRefresh').addEventListener('click', refresh);
  }

  function open() { refresh(); }
  // poll every 3s while the tab is visible, every 15s otherwise (keeps the badge fresh)
  function loop() { const visible = $('workersView') && !$('workersView').hidden; if (visible || !document.hidden) refresh(); timer = setTimeout(loop, visible ? 3000 : 15000); }

  bind(); loop();
  window.AFS_workers = { open, refresh };
})();
