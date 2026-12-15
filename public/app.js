'use strict';

const $ = (id) => document.getElementById(id);

const state = {
  config: {}, model: '', workDir: '',
  sessions: [], sessionId: null, agents: [],
  activeFile: null, streaming: false, abortController: null,
  messages: [], pending: [],
};

/* ---------- helpers ---------- */

function setStatus(text, cls = '') {
  const el = $('connStatus');
  el.className = 'status' + (cls ? ' ' + cls : '');
  el.textContent = '';
  const label = document.createElement('span');
  label.className = 'status-text';
  label.textContent = text;
  el.appendChild(label);
  // a small inline wave while the agent is working (generating / retrying / connecting)
  if (cls === 'busy' && !/^ready\b/.test(text)) {
    const wave = document.createElement('span');
    wave.className = 'wave';
    wave.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) wave.appendChild(document.createElement('i'));
    el.appendChild(wave);
  }
}

/** Persistent "ctx 34% · 12.3 tok/s" badge (stays visible after the status text changes to "done"). */
function showMetrics({ ctx, used, tps }) {
  const el = $('metricsBadge');
  const parts = [];
  let cls = 'status metrics';
  if (ctx > 0 && used >= 0) {
    const pct = Math.min(999, Math.round((used / ctx) * 100));
    parts.push(`ctx ${pct}%`);
    if (pct >= 90) cls += ' crit'; else if (pct >= 70) cls += ' warn';
    el.title = `Context: ${used.toLocaleString()} / ${ctx.toLocaleString()} tokens` + (tps ? ` · ${tps.toFixed(1)} tok/s` : '');
  }
  if (tps > 0) parts.push(`${tps.toFixed(1)} tok/s`);
  el.hidden = !parts.length;
  el.className = cls;
  el.textContent = parts.join(' · ');
}

/**
 * fetch + JSON with a timeout, readable errors, and one automatic retry for GETs on a network hiccup
 * (first contact after the server/tunnel was idle often fails once).
 */
async function api(path, options = {}) {
  const { timeoutMs = 60000, retry = (options.method || 'GET') === 'GET', ...rest } = options;
  let lastErr;
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, signal: ac.signal, ...rest });
      const text = await res.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      if (!res.ok) {
        const err = new Error(data.error || (res.status >= 502 ? `the studio server is not answering (HTTP ${res.status})` : `HTTP ${res.status}`));
        err.status = res.status;
        if (res.status < 500) throw err;                      // 4xx: retrying will not help
        lastErr = err;
      } else return data;
    } catch (err) {
      if (err.status && err.status < 500) throw err;
      lastErr = err.name === 'AbortError' ? new Error(`the server did not answer within ${Math.round(timeoutMs / 1000)}s`) : err.status ? err : new Error('cannot reach the studio server — is it still running?');
    } finally { clearTimeout(timer); }
    if (attempt === 0 && retry) await new Promise((r) => setTimeout(r, 700));
  }
  throw lastErr;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const truncate = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
let bulkRender = false;      // while a whole session is drawn, skip per-message scrolling (each scroll forces a layout)
const scrollChat = () => { if (!bulkRender) $('messages').scrollTop = $('messages').scrollHeight; };

function ago(ts) {
  const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

/* ---------- config, models, agents ---------- */

async function loadConfig() {
  state.config = await api('/api/config');
  $('endpoint').value = state.config.endpoint || '';
  state.model = state.config.model || '';
}

function openSettings() {
  const dlg = $('settingsDlg');
  if (!dlg) return;
  const c = state.config || {};
  $('sThinking').value = String(c.thinking === true);
  $('sTemperature').value = c.temperature == null ? '' : c.temperature;
  $('sNumCtx').value = c.numCtx == null ? '' : c.numCtx;
  $('sMaxIterations').value = c.maxIterations == null ? '' : c.maxIterations;
  $('sRequestTimeoutMs').value = c.requestTimeoutMs == null ? '' : c.requestTimeoutMs;
  $('sSystemPrompt').value = c.systemPrompt || '';
  $('sWake').value = String(c.wakeOnProcessExit !== false);
  $('sTerminal').value = String(c.terminal !== false);
  $('sVideoAspect').value = c.videoAspect || '16:9';
  $('sVideoResolution').value = c.videoResolution == null ? '' : c.videoResolution;
  $('sPexelsApiKey').value = c.pexelsApiKey || '';
  $('sPixabayApiKey').value = c.pixabayApiKey || '';
  $('sVoiceRate').value = c.voiceRate || '';
  $('sVoicePitch').value = c.voicePitch || '';
  $('sVoiceVolume').value = c.voiceVolume || '';
  const music = c.music || {};
  $('sMusicEnabled').value = String(music.enabled !== false);
  $('sMusicDir').value = music.dir || 'music';
  $('sMusicVolume').value = music.volume == null ? '' : music.volume;
  $('sMusicDuck').value = String(music.duck !== false);
  $('sMusicFade').value = music.fadeSeconds == null ? '' : music.fadeSeconds;
  const wan = c.wan2gp || {};
  const wd = wan.defaults || {};
  $('sWanEnabled').value = String(wan.enabled === true);
  $('sWanUrl').value = wan.url || '';
  $('sWanToken').value = wan.token || '';
  $('sWanTimeoutMin').value = wan.timeoutMs ? Math.round(wan.timeoutMs / 60000) : '';
  $('sWanModelImage').value = (wd.image && wd.image.model_type) || '';
  $('sWanModelVideo').value = (wd.video && wd.video.model_type) || '';
  $('sWanModelAudio').value = (wd.audio && wd.audio.model_type) || '';
  $('wanTestResult').textContent = '';
  const ig = c.imageGen || {};
  const vg = c.videoGen || {};
  const ag = c.audioGen || {};
  $('sImgBackend').value = ig.backend || 'auto';
  $('sImgModel').value = ig.model || '';
  $('sImgCustom').checked = ig.custom === true;
  $('sImgEndpoint').value = ig.endpoint || '';
  $('sImgKey').value = ig.apiKey || '';
  $('sImgApi').value = ig.api || 'auto';
  $('sImgSize').value = ig.size || '';
  $('sVidBackend').value = vg.backend || 'auto';
  $('sVidModel').value = vg.model || '';
  $('sVidCustom').checked = vg.custom === true;
  $('sVidEndpoint').value = vg.endpoint || '';
  $('sVidKey').value = vg.apiKey || '';
  $('sVidApi').value = vg.api || 'auto';
  $('sVidSize').value = vg.size || '';
  $('sVidSeconds').value = vg.seconds ? vg.seconds : '';
  $('sVidTimeoutMin').value = vg.timeoutMs ? Math.round(vg.timeoutMs / 60000) : '';
  $('sAudBackend').value = ag.backend || 'auto';
  $('sAudModel').value = ag.model || '';
  $('sAudCustom').checked = ag.custom === true;
  $('sAudEndpoint').value = ag.endpoint || '';
  $('sAudKey').value = ag.apiKey || '';
  $('sAudApi').value = ag.api || 'auto';
  $('sAudVoice').value = ag.voice || '';
  $('sAudFormat').value = ag.format || '';
  syncMediaCustom();
  $('mediaCheckResult').textContent = '';
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

/** Form values of the Wan2GP block as a config patch (other keys of defaults.* typed by hand in config.json are kept). */
function wan2gpFromForm() {
  const old = (state.config && state.config.wan2gp) || {};
  const defaults = JSON.parse(JSON.stringify(old.defaults || {}));
  for (const [kind, id] of [['image', 'sWanModelImage'], ['video', 'sWanModelVideo'], ['audio', 'sWanModelAudio']]) {
    const v = $(id).value.trim();
    const d = defaults[kind] || {};
    if (v) d.model_type = v; else delete d.model_type;
    if (Object.keys(d).length) defaults[kind] = d; else delete defaults[kind];
  }
  const minutes = Number($('sWanTimeoutMin').value);
  return {
    enabled: $('sWanEnabled').value === 'true',
    url: $('sWanUrl').value.trim(),
    token: $('sWanToken').value.trim(),
    timeoutMs: minutes > 0 ? Math.round(minutes * 60000) : 1800000,
    defaults,
  };
}

/** Show the endpoint + API key fields of an image/video/audio kind only while its "separate provider" box is ticked. */
function syncMediaCustom() {
  for (const P of ['Img', 'Vid', 'Aud']) {
    const on = $('s' + P + 'Custom').checked;
    document.querySelectorAll('[data-custom="' + P + '"]').forEach((el) => { el.hidden = !on; });
  }
}
for (const P of ['Img', 'Vid', 'Aud']) { const el = $('s' + P + 'Custom'); if (el) el.addEventListener('change', syncMediaCustom); }

const MEDIA_KINDS = { Img: 'image', Vid: 'video', Aud: 'audio' };

/** "Fetch models": fill the model field's suggestions from the separate provider's endpoint (a hint; any id can still be typed). */
async function fetchMediaModels(P) {
  const out = $('s' + P + 'FetchResult');
  out.textContent = 'fetching…';
  try {
    const r = await api('/api/mediagen/models', { method: 'POST', body: JSON.stringify({
      kind: MEDIA_KINDS[P], endpoint: $('s' + P + 'Endpoint').value.trim(), apiKey: $('s' + P + 'Key').value.trim(), api: $('s' + P + 'Api').value,
    }) });
    if (!r.ok) { out.textContent = '✗ ' + r.error; return; }
    const dl = $('dl' + P + 'Models');
    dl.innerHTML = '';
    for (const id of r.models) { const o = document.createElement('option'); o.value = id; dl.appendChild(o); }
    out.textContent = r.models.length
      ? `${r.models.length} model(s)${r.filtered ? (r.declared ? '' : ' (name-filtered guess)') : ' (all models — the list carries no type)'} · tap the model field to pick`
      : 'no models returned — type the model id yourself';
  } catch (e) { out.textContent = '✗ ' + e.message; }
}
for (const P of Object.keys(MEDIA_KINDS)) { const b = $('s' + P + 'Fetch'); if (b) b.addEventListener('click', () => fetchMediaModels(P)); }

/** Form values of the provider image/video/audio block as config patches (timeouts/other keys typed by hand in config.json are kept). */
function mediaGenFromForm() {
  const old = state.config || {};
  const minutes = Number($('sVidTimeoutMin').value);
  const seconds = Number($('sVidSeconds').value);
  return {
    imageGen: {
      ...(old.imageGen || {}),
      backend: $('sImgBackend').value,
      model: $('sImgModel').value.trim(),
      custom: $('sImgCustom').checked,
      endpoint: $('sImgEndpoint').value.trim(),
      apiKey: $('sImgKey').value.trim(),
      api: $('sImgApi').value,
      size: $('sImgSize').value.trim(),
    },
    videoGen: {
      ...(old.videoGen || {}),
      backend: $('sVidBackend').value,
      model: $('sVidModel').value.trim(),
      custom: $('sVidCustom').checked,
      endpoint: $('sVidEndpoint').value.trim(),
      apiKey: $('sVidKey').value.trim(),
      api: $('sVidApi').value,
      size: $('sVidSize').value.trim(),
      seconds: seconds > 0 ? seconds : 0,
      timeoutMs: minutes > 0 ? Math.round(minutes * 60000) : 1800000,
    },
    audioGen: {
      ...(old.audioGen || {}),
      backend: $('sAudBackend').value,
      model: $('sAudModel').value.trim(),
      custom: $('sAudCustom').checked,
      endpoint: $('sAudEndpoint').value.trim(),
      apiKey: $('sAudKey').value.trim(),
      api: $('sAudApi').value,
      voice: $('sAudVoice').value.trim(),
      format: $('sAudFormat').value.trim(),
    },
  };
}

async function checkMediagen() {
  const out = $('mediaCheckResult');
  out.textContent = 'checking…';
  try {
    const r = await api('/api/mediagen/check', { method: 'POST', body: JSON.stringify(mediaGenFromForm()) });
    const line = (name, x) => {
      if (x.backend === 'wan2gp') return `${name}: Wan2GP`;
      if (x.backend === 'none') return `${name}: nothing configured`;
      if (x.error) return `${name}: ✗ ${x.error}`;
      if (x.separateProvider) return `${name}: ${x.model} @ ${x.endpoint} via ${x.api}${x.warning ? ' (⚠ no API key)' : ''}`;
      return `${name}: ${x.provider}/${x.model} via ${x.api}${x.warning ? ' (⚠ ' + x.warning + ')' : ''}`;
    };
    out.textContent = line('image', r.image) + ' · ' + line('video', r.video) + ' · ' + line('audio', r.audio);
  } catch (e) { out.textContent = '✗ ' + e.message; }
}

async function testWan2gp() {
  const out = $('wanTestResult');
  out.textContent = 'connecting…';
  try {
    const r = await api('/api/wan2gp/test', { method: 'POST', body: JSON.stringify({ wan2gp: wan2gpFromForm() }) });
    if (!r.ok) { out.textContent = '✗ ' + r.error; return; }
    out.textContent = `✓ connected to ${r.url} (${r.local ? 'local' : 'remote'}, tool API v${r.apiVersion}, ${r.tools.length} tools)` + (r.modelsReachable === false ? ` — but model list failed: ${r.modelsError}` : '');
  } catch (e) { out.textContent = '✗ ' + e.message; }
}

async function resetSettings() {
  const dlg = $('settingsDlg');
  if (!confirm('Reset agent/runtime settings to defaults?')) return;
  try {
    const def = await api('/api/defaults');
    $('sThinking').value = String(def.thinking === true);
    $('sTemperature').value = def.temperature == null ? '' : def.temperature;
    $('sNumCtx').value = def.numCtx == null ? '' : def.numCtx;
    $('sMaxIterations').value = def.maxIterations == null ? '' : def.maxIterations;
    $('sRequestTimeoutMs').value = def.requestTimeoutMs == null ? '' : def.requestTimeoutMs;
    $('sSystemPrompt').value = def.systemPrompt || '';
    $('sWake').value = String(def.wakeOnProcessExit !== false);
    $('sTerminal').value = String(def.terminal !== false);
    $('sVideoAspect').value = def.videoAspect || '16:9';
    $('sVideoResolution').value = def.videoResolution == null ? '' : def.videoResolution;
    $('sVoiceRate').value = def.voiceRate || '';
    $('sVoicePitch').value = def.voicePitch || '';
    $('sVoiceVolume').value = def.voiceVolume || '';
    const music = def.music || {};
    $('sMusicEnabled').value = String(music.enabled !== false);
    $('sMusicDir').value = music.dir || 'music';
    $('sMusicVolume').value = music.volume == null ? '' : music.volume;
    $('sMusicDuck').value = String(music.duck !== false);
    $('sMusicFade').value = music.fadeSeconds == null ? '' : music.fadeSeconds;
    const patch = {
      wakeOnProcessExit: def.wakeOnProcessExit,
      thinking: def.thinking,
      temperature: def.temperature,
      numCtx: def.numCtx,
      maxIterations: def.maxIterations,
      requestTimeoutMs: def.requestTimeoutMs,
      systemPrompt: def.systemPrompt,
      terminal: def.terminal !== false,
      videoAspect: def.videoAspect,
      videoResolution: def.videoResolution,
      voiceRate: def.voiceRate,
      voicePitch: def.voicePitch,
      voiceVolume: def.voiceVolume,
      music: def.music,
    };
    state.config = await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
    state.model = state.config.model;
    applyTerminalEnabled(state.config.terminal !== false);
    if (dlg && dlg.open) dlg.close();
    setStatus('reset to defaults', 'ok');
  } catch (e) { setStatus(e.message, 'err'); }
}

async function saveSettings() {
  const patch = {
    thinking: $('sThinking').value === 'true',
    temperature: $('sTemperature').value === '' ? undefined : Number($('sTemperature').value),
    numCtx: $('sNumCtx').value === '' ? 0 : Number($('sNumCtx').value),
    maxIterations: $('sMaxIterations').value === '' ? undefined : Number($('sMaxIterations').value),
    requestTimeoutMs: $('sRequestTimeoutMs').value === '' ? undefined : Number($('sRequestTimeoutMs').value),
    systemPrompt: $('sSystemPrompt').value,
    wakeOnProcessExit: $('sWake').value === 'true',
    terminal: $('sTerminal').value === 'true',
    videoAspect: $('sVideoAspect').value || '16:9',
    videoResolution: $('sVideoResolution').value === '' ? undefined : Number($('sVideoResolution').value),
    pexelsApiKey: $('sPexelsApiKey').value.trim(),
    pixabayApiKey: $('sPixabayApiKey').value.trim(),
    voiceRate: $('sVoiceRate').value.trim() || undefined,
    voicePitch: $('sVoicePitch').value.trim() || undefined,
    voiceVolume: $('sVoiceVolume').value.trim() || undefined,
    wan2gp: wan2gpFromForm(),
    ...mediaGenFromForm(),
    music: {
      enabled: $('sMusicEnabled').value !== 'false',
      dir: $('sMusicDir').value.trim() || 'music',
      volume: $('sMusicVolume').value === '' ? 0.12 : Number($('sMusicVolume').value),
      duck: $('sMusicDuck').value !== 'false',
      fadeSeconds: $('sMusicFade').value === '' ? 2 : Number($('sMusicFade').value),
    },
  };
  state.config = await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
  state.model = state.config.model;
  applyTerminalEnabled(state.config.terminal !== false);
  $('settingsDlg').close();
  setStatus('saved', 'ok');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let modelRetryTimer = null;

/**
 * Fill the model list. The first contact with a fresh tunnel / sleeping server often fails once, so this tries a few times
 * (showing progress), and if nothing answers it keeps retrying quietly in the background instead of leaving the page dead.
 */
async function loadModels({ autoRetry = true } = {}) {
  clearTimeout(modelRetryTimer);
  const select = $('model');
  let models = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3 && !models; attempt++) {
    setStatus(attempt === 1 ? 'connecting…' : `connecting… (try ${attempt}/3)`, 'busy');
    try { models = (await api('/api/models', { timeoutMs: 45000, retry: false })).models || []; } catch (err) { lastErr = err; if (attempt < 3) await sleep(1200 * attempt); }
  }
  if (!models) {
    setStatus('cannot connect', 'err');
    select.innerHTML = `<option value="">⚠ ${escapeHtml(lastErr ? lastErr.message : 'no answer')} (retrying…)</option>`;
    if (autoRetry) modelRetryTimer = setTimeout(() => loadModels({ autoRetry: true }), 10000);
    return false;
  }
  select.innerHTML = '';
  const groups = new Map();
  for (const m of models) {
    if (!groups.has(m.provider)) { const g = document.createElement('optgroup'); g.label = m.provider + (m.providerType === 'openai' ? ' (OpenAI-compatible)' : m.providerType === 'anthropic' ? ' (Anthropic)' : ' (Ollama)'); groups.set(m.provider, g); }
    const o = document.createElement('option');
    if (m.error) { o.textContent = '⚠ ' + m.error.slice(0, 80); o.title = m.error; o.disabled = true; } else { o.value = m.ref; o.textContent = m.name + (m.parameter_size ? `  (${m.parameter_size})` : ''); }
    groups.get(m.provider).appendChild(o);
  }
  [...groups.values()].sort((a, b) => a.label.localeCompare(b.label)).forEach((g) => select.appendChild(g));
  const refs = models.filter((m) => m.ref).map((m) => m.ref);
  const want = refs.includes(state.model) ? state.model : refs.includes('default/' + state.model) ? 'default/' + state.model : refs[0];
  if (want) { select.value = want; state.model = want; }
  const stale = models.find((m) => m.stale);
  const failed = models.filter((m) => m.error);
  if (!refs.length) {
    setStatus('no models', 'err');
    if (autoRetry && failed.length) modelRetryTimer = setTimeout(() => loadModels({ autoRetry: true }), 10000);   // e.g. the tunnel is still starting
  } else if (stale) { setStatus('ready (cached list)', 'busy'); $('connStatus').title = 'The server did not answer; showing the last known models. ' + stale.stale; }
  else { setStatus('ready', 'ok'); $('connStatus').title = failed.length ? failed.map((f) => `${f.provider}: ${f.error}`).join('\n') : ''; }
  return true;
}

async function saveConfig() {
  const patch = { endpoint: $('endpoint').value.trim(), model: $('model').value, agent: $('agent').value };
  state.config = await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
  state.model = state.config.model;
  setStatus('saved', 'ok');
}

function fillAgents(list, selected) {
  state.agents = list;
  const sel = $('agent');
  sel.innerHTML = '';
  for (const a of list) {
    const o = document.createElement('option');
    o.value = a.name;
    o.textContent = a.name;
    o.title = a.description;
    sel.appendChild(o);
  }
  if (selected && list.some((a) => a.name === selected)) sel.value = selected;
}

/* ---------- sessions ---------- */

async function loadSessions() {
  const { sessions } = await api('/api/sessions');
  state.sessions = sessions;
  const list = $('sessionList');
  list.innerHTML = '';
  if (!sessions.length) {
    list.innerHTML = '<li class="hint" style="cursor:default">No sessions in this directory yet.<br>Send a message to start one.</li>';
    return;
  }
  for (const s of sessions) {
    const li = document.createElement('li');
    li.className = s.id === state.sessionId ? 'active' : '';
    const whenHtml = s.running ? '<b style="color:var(--amber)">● running</b>' : escapeHtml(ago(s.updatedAt) + ' ago');
    li.innerHTML =
      `<div class="top"><span class="title">${escapeHtml(s.title)}</span><span class="del" title="Delete">✕</span></div>` +
      `<div class="meta"><span class="agent-badge ${escapeHtml(s.agent)}">${escapeHtml(s.agent)}</span><span>${whenHtml}</span><span>${Number(s.messageCount)} msgs</span></div>`;
    li.addEventListener('click', () => { closePanels(); openSession(s.id); });
    li.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete session "${s.title}"?`)) return;
      await api(`/api/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
      if (state.sessionId === s.id) newSession();
      loadSessions();
    });
    list.appendChild(li);
  }
}

/** Refresh the ctx badge from the server: this session's real usage on the selected model (0% for a new session). */
async function refreshContext(sessionId) {
  try {
    const q = new URLSearchParams({ model: $('model').value || '' });
    if (sessionId) q.set('session', sessionId);
    const c = await api('/api/context?' + q);
    if (sessionId !== state.sessionId) return;           // user switched meanwhile
    if (c.ctx > 0) showMetrics({ ctx: c.ctx, used: c.used, tps: c.tps }); else $('metricsBadge').hidden = true;
  } catch (e) { console.debug('context badge not updated', e); }
}

function newSession() {
  state.sessionId = null;
  state.jobs = [];
  renderJobBar();
  applyComposerLock();
  $('metricsBadge').hidden = true;
  refreshContext(null);
  $('messages').innerHTML = '';
  renderTodos([]);
  addHint();
  loadSessions();
}

function addHint() {
  const d = document.createElement('div');
  d.className = 'hint';
  d.innerHTML = 'Working in <em>' + escapeHtml(state.workDir) + '</em><br>Ask the agent to build or change things here. ' +
    'Use <em>plan</em> for a read-only review, <em>build</em> for full access. Sessions are saved in <em>~/.studio/&lt;project&gt;/sessions/</em> and can be resumed any time.';
  $('messages').appendChild(d);
}

async function openSession(id) {
  if (state.streaming) return;
  const s = await api(`/api/sessions/${encodeURIComponent(id)}`);
  state.sessionId = s.id;
  if (state.agents.some((a) => a.name === s.agent)) $('agent').value = s.agent;
  if (s.model) { const opt = [...$('model').options].find((o) => o.value === s.model); if (opt) $('model').value = s.model; }
  renderSession(s);
  pollJobs();
  renderTodos(s.todos || []);
  if (s.context && s.context.ctx > 0) showMetrics(s.context);
  else if (s.lastCtx) showMetrics({ ctx: s.lastCtx, used: s.lastUsed || 0, tps: s.lastTps || 0 });
  else $('metricsBadge').hidden = true;
  try { localStorage.setItem('lastSession:' + state.workDir, s.id); } catch { /* ignore */ }
  await loadSessions();
  if (s.running && !state.streaming) startStream((signal) => fetch(`/api/sessions/${encodeURIComponent(s.id)}/attach`, { signal }));
}

const RENDER_WINDOW = 60;    // messages drawn at once; older ones are one click away (long sessions froze the page otherwise)

function renderSession(s, from = null) {
  const box = $('messages');
  const live = s.messages || [];
  const history = s.history || [];                    // messages summarised out of the model's context — still shown exactly as they were
  const off = history.length;
  const all = history.length ? [...history, ...live] : live;
  state.messages = live;                              // message menu (Edit / Resend) maps DOM bubbles back to these by index
  state.history = history;
  state.renderFrom = from == null ? Math.max(0, all.length - RENDER_WINDOW) : Math.max(0, from);
  const start = state.renderFrom;
  box.replaceChildren();
  const cards = new Map();
  bulkRender = true;
  try {
    if (start > 0) {
      const more = document.createElement('button');
      more.className = 'btn small ghost more-msgs';
      more.textContent = `↑ Show ${Math.min(RENDER_WINDOW, start)} earlier messages (${start} hidden)`;
      more.addEventListener('click', () => { const keep = box.scrollHeight - box.scrollTop; renderSession({ messages: live, history }, start - RENDER_WINDOW); box.scrollTop = box.scrollHeight - keep; });
      box.appendChild(more);
    }
    for (let i = start; i < all.length; i++) {
      try { renderOneMessage(all[i], i >= off ? i - off : undefined, cards); } catch (e) { console.error('could not draw message', i, e); }
    }
    if (!all.length) addHint();
  } finally { bulkRender = false; }
  scrollChat();
}

function renderOneMessage(m, i, cards) {
  if (m.role === 'user') {
    if (m.notice) { addMessage('note', userText(m)).className = 'note'; return; }
    if (!m.summary) { const el = addMessage('user', userText(m)); if (i !== undefined) el.dataset.idx = i; decorateUser(el, m.attachments); }
    else addSummaryBlock(m.content.replace(/^Summary of the earlier conversation:\n/, ''));
  } else if (m.role === 'assistant') {
    if (m.thinking && !m.summary) { const t = addThinkingBlock(); t.style.display = ''; t.open = false; setThinking(t, m.thinking); }
    if (m.content && !m.summary) { const el = addMessage('assistant', m.content); if (i !== undefined) el.dataset.idx = i; }
    for (const c of m.tool_calls || []) {
      const { card, body } = addToolCard(c.function.name, c.function.arguments);
      body.innerHTML = `<pre>${escapeHtml(truncate(JSON.stringify(c.function.arguments, null, 2), 6000))}</pre>`;
      cards.set(c.id, { card, body });
    }
  } else if (m.role === 'tool') {
    const c = cards.get(m.tool_call_id);
    if (!c) return;
    const raw = String(m.content || '');
    let parsed = raw.length > 30000 ? raw.slice(0, 1200) + `… (${(raw.length - 1200).toLocaleString()} more characters)` : raw;   // huge results are not parsed/drawn in full
    let ok = true;
    if (raw.length <= 30000) {
      try { parsed = JSON.parse(raw); ok = !(parsed && parsed.error); } catch { /* plain text result */ }
    } else ok = !/^\s*\{\s*"error"/.test(raw);
    c.body.innerHTML += resultHtml(parsed, ok);
    c.card.classList.add(ok ? 'ok' : 'err');
  }
}

function renderTodos(todos) {
  const el = $('todos');
  // an empty list, or one where everything is done, is not worth a panel
  if (!todos.length || todos.every((t) => t.status === 'completed')) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = '<button type="button" class="todos-close" title="Hide task list" aria-label="Hide task list">✕</button>' + todos.map((t) => {
    const mark = t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '▶' : '☐';
    return `<div class="${t.status}">${mark} ${escapeHtml(t.content)}</div>`;
  }).join('');
  el.querySelector('.todos-close').onclick = () => { el.hidden = true; el.innerHTML = ''; };
}

async function forkSession() {
  if (!state.sessionId) return;
  const s = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, { method: 'POST', body: '{}' });
  await openSession(s.id);
}

async function undoRedo(kind) {
  if (!state.sessionId || state.streaming) return;
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/${encodeURIComponent(kind)}`, { method: 'POST', body: '{}' });
    await openSession(state.sessionId);
    await loadTree();
    if (kind === 'undo') {
      $('prompt').value = r.text || '';
      setStatus(r.files.length ? `undone · restored ${r.files.length} file(s)` : 'undone', 'ok');
    } else setStatus(`redone · ${r.files.length} file(s)`, 'ok');
  } catch (err) { setStatus(err.message, 'err'); }
}

async function compactSession() {
  if (!state.sessionId || state.streaming) return;
  setStatus('compacting…', 'busy');
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/compact`, { method: 'POST', body: '{}' });
    setStatus(r.summarized ? 'compacted' : `pruned ${r.pruned} outputs`, 'ok');
    await openSession(state.sessionId);
  } catch (err) { setStatus('compact failed', 'err'); alert(err.message); }
}

/* ---------- directory + files ---------- */

function showWorkDir() {
  $('workDir').textContent = state.workDir;
  $('filesTitle').textContent = 'Files · ' + state.workDir.split(/[\\/]/).filter(Boolean).pop();
}

async function changeDir() {
  const dir = prompt('Open directory (absolute path):', state.workDir);
  if (!dir || dir === state.workDir) return;
  try {
    const r = await api('/api/workdir', { method: 'POST', body: JSON.stringify({ dir }) });
    state.workDir = r.workDir;
    state.activeFile = null;
    treeState.expanded.clear(); treeState.cache.clear();
    $('editor').value = '';
    $('editorTitle').textContent = 'No file open';
    if ($('editorDlg').open) $('editorDlg').close();
    showWorkDir();
    await loadTree();
    if (r.latest) await openSession(r.latest.id); else newSession();
    await loadSessions();
    const st = await api('/api/state');
    state.commands = st.commands || [];
    fillAgents(st.agents, $('agent').value);
  } catch (err) { alert(err.message); }
}

/* ---------- file tree: one folder level at a time (expanding is lazy, so huge folders never freeze the page) ---------- */

const treeState = { expanded: new Set(), cache: new Map() };     // expanded folder paths; path -> { entries, truncated }

async function fetchDir(rel) {
  const d = await api('/api/tree?path=' + encodeURIComponent(rel));
  treeState.cache.set(rel, { entries: d.entries || [], truncated: d.truncated || 0 });
  return treeState.cache.get(rel);
}

/** Reload the root and every expanded folder (in parallel), then redraw. A folder that vanished is simply collapsed. */
async function loadTree() {
  const dirs = ['', ...treeState.expanded];
  await Promise.all(dirs.map((d) => fetchDir(d).catch((e) => { if (d) treeState.expanded.delete(d); else throw e; })));
  renderTree();
}

function renderTree() {
  const ul = $('tree');
  const frag = document.createDocumentFragment();
  const root = treeState.cache.get('');
  if (!root || !root.entries.length) { const li = document.createElement('li'); li.className = 'hint'; li.style.cursor = 'default'; li.textContent = 'Empty directory.'; frag.appendChild(li); }
  const walk = (rel, depth) => {
    const level = treeState.cache.get(rel);
    if (!level) return;
    for (const node of level.entries) {
      const li = document.createElement('li');
      li.style.paddingLeft = 6 + depth * 14 + 'px';
      if (node.type === 'dir') {
        const open = treeState.expanded.has(node.path);
        li.className = 'dir' + (node.heavy ? ' heavy' : '');
        li.title = node.heavy ? 'dependency/cache folder — expand only if you need it' : node.path;
        const row = document.createElement('div');
        row.className = 'tree-row';
        const label = document.createElement('span');
        label.className = 'tree-label';
        label.textContent = (open ? '▾ ' : '▸ ') + node.name;
        label.addEventListener('click', () => toggleDir(node.path));
        const dl = document.createElement('a');
        dl.className = 'tree-dl';
        dl.href = '/api/download?path=' + encodeURIComponent(node.path);
        dl.download = (node.name || 'folder') + '.zip';
        dl.title = 'Download folder as zip';
        if (BUILD_PATH.test(node.path)) dl.dataset.build = '1';
        dl.textContent = '⬇ zip';
        dl.addEventListener('click', (e) => e.stopPropagation());
        row.append(label, dl);
        li.appendChild(row);
        frag.appendChild(li);
        if (open) walk(node.path, depth + 1);
      } else {
        li.className = node.path === state.activeFile ? 'active' : '';
        li.dataset.path = node.path;
        li.title = node.path;
        const row = document.createElement('div');
        row.className = 'tree-row';
        const label = document.createElement('span');
        label.className = 'tree-label';
        label.textContent = node.name;
        label.addEventListener('click', () => openFile(node.path).catch((e) => setStatus(e.message, 'err')));
        const dl = document.createElement('a');
        dl.className = 'tree-dl';
        dl.href = '/api/download?path=' + encodeURIComponent(node.path);
        dl.download = node.name;
        dl.title = 'Download file';
        if (BUILD_PATH.test(node.path)) dl.dataset.build = '1';
        dl.textContent = '⬇';
        dl.addEventListener('click', (e) => e.stopPropagation());
        row.append(label, dl);
        li.appendChild(row);
        frag.appendChild(li);
      }
    }
    if (level.truncated) { const li = document.createElement('li'); li.className = 'hint'; li.style.cssText = `cursor:default;padding-left:${6 + depth * 14}px`; li.textContent = `… ${level.truncated} more not shown`; frag.appendChild(li); }
  };
  walk('', 0);
  ul.replaceChildren(frag);
}

async function toggleDir(rel) {
  try {
    if (treeState.expanded.has(rel)) treeState.expanded.delete(rel);
    else { treeState.expanded.add(rel); if (!treeState.cache.has(rel)) await fetchDir(rel); }
    renderTree();
  } catch (e) { treeState.expanded.delete(rel); setStatus('cannot open folder: ' + e.message, 'err'); }
}

/** Highlight the open file without rebuilding the tree. */
function markActiveFile() {
  document.querySelectorAll('#tree li').forEach((li) => { if (li.dataset.path) li.classList.toggle('active', li.dataset.path === state.activeFile); });
}

async function openFile(relPath) {
  const data = await api(`/api/file?path=${encodeURIComponent(relPath)}`);
  state.activeFile = relPath;
  $('editor').value = data.content;
  $('editorTitle').textContent = relPath;
  $('saveFile').disabled = false;
  setDirty(false);
  markActiveFile();
  closePanels();                                      // on a phone the drawer must not stay over the editor
  openEditor();
}

/** Show the editor as a modal overlay (it is no longer a cramped column). */
function openEditor() {
  const dlg = $('editorDlg');
  if (!dlg || dlg.open) return;
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

/** Close the editor, asking before throwing away unsaved edits. */
function closeEditor() {
  const dlg = $('editorDlg');
  if (!dlg || !dlg.open) return;
  if ($('dirtyDot').classList.contains('on') && !confirm('Discard unsaved changes?')) return;
  dlg.close();
}

/* ---------- slide-out panels (mobile) ---------- */
/* NOTE: these names must not collide with the message context-menu helpers at the bottom of this file. */

function openPanels() {
  document.body.classList.add('menu-open');
  $('menuBtn').setAttribute('aria-expanded', 'true');
}

function closePanels() {
  document.body.classList.remove('menu-open');
  $('menuBtn').setAttribute('aria-expanded', 'false');
}

const panelsOpen = () => document.body.classList.contains('menu-open');

async function saveFile() {
  if (!state.activeFile) return;
  await api('/api/file', { method: 'PUT', body: JSON.stringify({ path: state.activeFile, content: $('editor').value }) });
  setDirty(false);
  setStatus('file saved', 'ok');
}

async function createFile() {
  const p = prompt('New file path (e.g. src/index.js):');
  if (!p) return;
  await api('/api/file', { method: 'PUT', body: JSON.stringify({ path: p, content: '' }) });
  await loadTree();
  await openFile(p);
}

const setDirty = (on) => { $('dirtyDot').className = 'dirty' + (on ? ' on' : ''); };

/* ---------- chat rendering ---------- */

function resultHtml(result, ok) {
  const color = ok ? 'var(--green)' : 'var(--red)';
  let html = '';
  if (result && typeof result.diff === 'string') {
    html += '<div class="diff">' + escapeHtml(truncate(result.diff, 40000)).split('\n').slice(0, 800).map((l) =>
      `<div class="${l.startsWith('+ ') ? 'add' : l.startsWith('- ') ? 'del' : 'hunk'}">${l}</div>`).join('') + '</div>';
    const { diff, ...rest } = result;
    result = rest;
  }
  return html + `<pre style="margin-top:6px;color:${color}">→ ${escapeHtml(truncate(JSON.stringify(result), 1200))}</pre>`;
}


/** A thin "Compaction" line where older messages were folded into a summary; click it to read the summary (like a Thinking block). */
function addSummaryBlock(text, covered) {
  const el = document.createElement('details');
  el.className = 'msg compaction';
  const label = document.createElement('summary');
  label.textContent = covered ? `Compaction · ${covered} messages summarised` : 'Compaction';
  const body = document.createElement('div');
  body.className = 'md';
  body.innerHTML = window.renderMarkdown(text);
  el.append(label, body);
  $('messages').appendChild(el);
  return el;
}

/** Assistant text is rendered as markdown; everything else stays plain text. */
function setMessageText(el, text) {
  el.dataset.raw = text;
  if (el.classList.contains('assistant')) el.innerHTML = window.renderMarkdown(text); else el.textContent = text;
}

function addMessage(role, text) {
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  setMessageText(div, text);
  $('messages').appendChild(div);
  scrollChat();
  return div;
}

/** Collapsible "💭 Thinking" block: open while the model is thinking, folded once the answer starts. */
function addThinkingBlock() {
  const el = document.createElement('details');
  el.className = 'msg thinking';
  el.open = true;
  el.style.display = 'none';
  el.innerHTML = '<summary>💭 Thinking</summary><div class="tbody"></div>';
  $('messages').appendChild(el);
  return el;
}
const setThinking = (el, text) => { el.querySelector('.tbody').textContent = text; };

// markdown re-render is throttled to one per animation frame while tokens stream in
const pendingRender = new Map();
const lastRender = new WeakMap();
function renderSoon(el, text) {
  const had = pendingRender.has(el);
  pendingRender.set(el, text);
  if (had) return;
  // re-parsing a long answer as markdown on every frame is O(n²): slow the cadence down as the text grows
  const wait = Math.max(0, (text.length > 20000 ? 700 : text.length > 6000 ? 350 : text.length > 2000 ? 120 : 0) - (Date.now() - (lastRender.get(el) || 0)));
  const run = () => requestAnimationFrame(() => {
    const t = pendingRender.get(el);
    pendingRender.delete(el);
    lastRender.set(el, Date.now());
    try { setMessageText(el, t); } catch (e) { console.error('markdown render failed', e); el.textContent = t; }
    scrollChat();
  });
  if (wait > 0) setTimeout(run, wait); else run();
}

const pendingThink = new Map();
function thinkSoon(el, text) {
  const had = pendingThink.has(el);
  pendingThink.set(el, text);
  if (had) return;
  setTimeout(() => { const t = pendingThink.get(el); pendingThink.delete(el); setThinking(el, text.length > 30000 ? '…' + t.slice(-30000) : t); scrollChat(); }, 120);
}

function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return '';
  return [args.path, args.command, args.pattern, args.description, args.agent].filter(Boolean).map((x) => truncate(String(x), 60)).join(' · ');
}

function addToolCard(name, args) {
  const card = document.createElement('div');
  card.className = 'tool';
  const head = document.createElement('div');
  head.className = 'tool-head';
  head.innerHTML = `<span class="badge">⚙ ${escapeHtml(name)}</span><span style="color:var(--muted)">${escapeHtml(summarizeArgs(args))}</span>`;
  const body = document.createElement('div');
  body.className = 'tool-body';
  head.addEventListener('click', () => card.classList.toggle('open'));
  card.append(head, body);
  $('messages').appendChild(card);
  scrollChat();
  return { card, body };
}

function addPermissionCard(ev) {
  const div = document.createElement('div');
  div.className = 'perm';
  div.innerHTML = `<b>Permission needed</b> — the agent wants to run <b>${escapeHtml(ev.tool)}</b>:<code>${escapeHtml(ev.summary)}</code>` +
    '<div class="row"><button class="btn small primary" data-r="once">Allow once</button>' +
    '<button class="btn small" data-r="always">Always (this session)</button>' +
    '<button class="btn small ghost" data-r="reject">Reject</button></div>';
  div.querySelectorAll('button').forEach((b) => b.addEventListener('click', async () => {
    div.querySelectorAll('button').forEach((x) => { x.disabled = true; });
    div.classList.add('done');
    try { await api('/api/permission', { method: 'POST', body: JSON.stringify({ id: ev.id, reply: b.dataset.r }) }); }
    catch (err) { addMessage('assistant', '✖ ' + err.message); }
  }));
  $('messages').appendChild(div);
  scrollChat();
  return div;
}

function addQuestionCard(ev) {
  const div = document.createElement('div');
  div.className = 'question';
  div.innerHTML = `<b>Question</b><div style="margin:4px 0">${escapeHtml(ev.question)}</div><div class="row"></div>`;
  const row = div.querySelector('.row');
  const send = async (answer) => {
    div.classList.add('done');
    div.querySelectorAll('button,input').forEach((x) => { x.disabled = true; });
    try { await api('/api/answer', { method: 'POST', body: JSON.stringify({ id: ev.id, answer }) }); }
    catch (err) { addMessage('assistant', '✖ ' + err.message); }
  };
  for (const o of ev.options || []) {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = o;
    b.addEventListener('click', () => send(o));
    row.appendChild(b);
  }
  const input = document.createElement('input');
  input.placeholder = 'Type your own answer…';
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value.trim()) send(input.value.trim()); });
  row.appendChild(input);
  $('messages').appendChild(div);
  scrollChat();
  return div;
}

/* ---------- chat streaming ---------- */

/** Read one run's SSE stream (live or re-attached). Returns true if the run reached a terminal event. */
async function consumeRun(res) {
  let assistantEl = null;
  let assistantText = '';
  let thinkingEl = null;
  let thinkingText = '';
  let toolCards = new Map();
  let cards = new Map(); // permission / question cards by id
  let finished = false;
  let touchedFiles = false;

  const newTurnBlock = () => { assistantEl = null; assistantText = ''; thinkingEl = null; thinkingText = ''; };

  const handleEvent = (event) => {
    switch (event.type) {
      case 'attach':
        // re-attached to a run in progress: rebuild the chat, then the replayed events follow
        renderSession({ messages: event.messages || [] });
        newTurnBlock();
        toolCards = new Map();
        cards = new Map();
        setStatus('reconnected', 'busy');
        break;
      case 'start':
        state.sessionId = event.sessionId;
        try { localStorage.setItem('lastSession:' + state.workDir, event.sessionId); } catch { /* ignore */ }
        setStatus(`${event.agent} · generating…`, 'busy');
        break;
      case 'iteration': newTurnBlock(); break;
      case 'thinking':
        thinkingText += event.text;
        if (thinkingText.trim()) {
          if (!thinkingEl) thinkingEl = addThinkingBlock();
          thinkingEl.style.display = '';
          thinkSoon(thinkingEl, thinkingText);
        }
        break;
      case 'token':
        if (!assistantEl) { assistantEl = addMessage('assistant', ''); if (thinkingEl) thinkingEl.open = false; }
        assistantText += event.text;
        renderSoon(assistantEl, assistantText);
        break;
      case 'tool_call': {
        const { card, body } = addToolCard(event.name, event.args);
        body.innerHTML = `<pre>${escapeHtml(JSON.stringify(event.args, null, 2))}</pre>`;
        toolCards.set(event.id, { card, body });
        break;
      }
      case 'tool_result': {
        const c = toolCards.get(event.id);
        if (c) {
          c.body.innerHTML += resultHtml(event.result, event.ok);
          c.card.classList.add(event.ok ? 'ok' : 'err');
          c.card.classList.toggle('open', !event.ok);
        }
        if (/write_file|edit_file|delete_file|bash/.test(event.name)) touchedFiles = true;
        break;
      }
      case 'sub_event': {
        const ev = event.event;
        const line = document.createElement('div');
        line.className = 'subline' + (ev.type === 'tool_result' && !ev.ok ? ' err' : '');
        line.textContent = ev.type === 'tool_call' ? `↳ ${ev.name} ${summarizeArgs(ev.args)}` : `  ${ev.ok ? '✓' : '✗'} ${ev.name}`;
        $('messages').appendChild(line);
        scrollChat();
        break;
      }
      case 'subagent':
        if (event.phase === 'start') addMessage('note', `◇ subagent "${event.agent}" ${event.resumed ? 'resumed' : 'started'}: ${event.description || ''}`).className = 'note';
        break;
      case 'todos': renderTodos(event.todos); break;
      case 'question': cards.set(event.id, addQuestionCard(event)); break;
      case 'permission_request': cards.set(event.id, addPermissionCard(event)); break;
      case 'permission_resolved':
      case 'question_resolved': {
        const c = cards.get(event.id);
        if (c) { c.classList.add('done'); c.querySelectorAll('button,input').forEach((x) => { x.disabled = true; }); }
        break;
      }
      case 'changes': {
        const add = event.files.reduce((n, f) => n + f.additions, 0);
        const del = event.files.reduce((n, f) => n + f.deletions, 0);
        const div = document.createElement('div');
        div.className = 'changes';
        div.innerHTML = `${Number(event.files.length)} file(s) changed <b>+${Number(add)}</b> <i>−${Number(del)}</i> — ` + event.files.slice(0, 8).map((f) => escapeHtml(f.path)).join(', ') + (event.files.length > 8 ? ' …' : '') + ' · Undo reverts all of it';
        $('messages').appendChild(div);
        touchedFiles = true;
        scrollChat();
        break;
      }
      case 'title': loadSessions(); break;
      case 'agent': $('agent').value = event.name; addMessage('note', `◇ switched to the "${event.name}" agent`).className = 'note'; break;
      case 'retry':
        if (assistantEl) { assistantEl.remove(); newTurnBlock(); }
        addMessage('note', `server error — retry ${event.attempt}/${event.max} in ${(event.delayMs / 1000).toFixed(0)}s (${event.message})`).className = 'note';
        setStatus('retrying…', 'busy');
        break;
      case 'info': addMessage('note', event.text).className = 'note'; break;
      case 'recall': addMessage('note', `🔎 recalled ${event.count} earlier snippet(s) from the project history`).className = 'note'; break;
      case 'compacting': state.compactNote = addMessage('note', 'context is full — summarising older messages…'); state.compactNote.className = 'note'; break;
      case 'compacted':
        if (state.compactNote) { state.compactNote.remove(); state.compactNote = null; }
        if (event.text) { newTurnBlock(); addSummaryBlock(event.text, event.covered); scrollChat(); }
        break;
      case 'metrics':
        if (!event.child && event.metrics && event.metrics.eval_count) {
          showMetrics(event);
          setStatus(`${event.metrics.eval_count} tok`, 'ok');
        }
        break;
      case 'warning': addMessage('assistant', '⚠ ' + event.message); break;
      case 'error': addMessage('assistant', '✖ ' + event.message); setStatus('error', 'err'); finished = true; break;
      case 'aborted': addMessage('note', '■ stopped — the work done so far is saved; say "continue" to resume.').className = 'note'; setStatus('stopped', ''); finished = true; break;
      case 'done': setStatus('done', 'ok'); finished = true; state.runDone = true; break;
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    state.lastBytes = Date.now();
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data: ')) {
          let ev = null;
          try { ev = JSON.parse(line.slice(6)); } catch (e) { console.warn('bad event from the server', e); continue; }
          try { handleEvent(ev); } catch (e) { console.error('could not show event', ev && ev.type, e); }
        }
      }
    }
  }
  if (touchedFiles) loadTree().catch((e) => console.warn('file tree refresh failed', e));
  return finished;
}

/**
 * Run an SSE request (new message or re-attach). The agent keeps running on the server even if this connection
 * drops (tab switched, phone suspended); we then re-attach automatically.
 */
async function startStream(makeFetch) {
  if (state.streaming) return;
  state.streaming = true;
  state.runDone = false;
  state.userStopped = false;
  state.jobStatus = false;
  state.lastBytes = Date.now();
  $('send').textContent = 'Stop';
  state.abortController = new AbortController();
  let finished = false;
  // phones can freeze a socket silently; the server sends a keepalive every 15s
  const watchdog = setInterval(() => {
    if (Date.now() - state.lastBytes > 45000 && state.abortController) { state.dropped = true; state.abortController.abort(); }
  }, 5000);
  try {
    const res = await makeFetch(state.abortController.signal);
    if (res.status === 409) {
      addMessage('note', 'This session is still running on the server — attached to it. Press Stop to interrupt.').className = 'note';
      state.streaming = false;
      clearInterval(watchdog);
      return startStream((signal) => fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/attach`, { signal }));
    }
    if (!res.ok || !res.body) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch { /* body is not JSON — keep the HTTP status text */ }
      throw new Error(msg);
    }
    finished = await consumeRun(res);
  } catch (err) {
    if (err.name === 'AbortError') { if (state.userStopped) finished = true; }
    else addMessage('note', '⚠ connection lost: ' + err.message).className = 'note';
  } finally {
    clearInterval(watchdog);
    state.streaming = false;
    state.abortController = null;
    applyComposerLock();                       // 'Send', or 'Stop' while a background process is still running
    state.dropped = false;
    if (!finished) {
      setStatus('reconnecting…', 'busy');
      setTimeout(resumeIfRunning, 1500);
    } else {
      await loadSessions();
      // give the new bubbles their message index (needed by the Edit/Resend menu): re-render after a clean finish,
      // otherwise (error / stopped) keep the notes on screen and only refresh the stored messages
      try {
        if (state.runDone) await openSession(state.sessionId);
        else if (state.sessionId) state.messages = (await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`)).messages;
      } catch (e) { console.warn('could not refresh the session after the run', e); }
    }
    state.runDone = false;
  }
}

/** If the session is (still) running on the server, re-attach; otherwise just show its final state. */
async function resumeIfRunning() {
  if (state.streaming || !state.sessionId) return;
  try {
    const s = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`);
    if (s.running) startStream((signal) => fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/attach`, { signal }));
    else { await openSession(state.sessionId); await loadTree(); setStatus('ready', 'ok'); }
  } catch { setTimeout(resumeIfRunning, 4000); }
}

function sendChat(text, opts = {}) {
  const interrupt = opts === true || !!opts.interrupt;
  const attachments = (opts.attachments || []).map((a) => ({ id: a.id, name: a.name }));
  document.querySelector('#messages .hint')?.remove();
  const el = addMessage('user', text);
  decorateUser(el, opts.attachmentMeta || attachments.map((a) => ({ ...a, mode: 'pending' })));
  return startStream((signal) => fetch('/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ model: $('model').value, agent: $('agent').value, sessionId: state.sessionId, text, attachments, interrupt }),
  }));
}

function stopRun() {
  state.userStopped = true;
  if (state.sessionId) api('/api/abort', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId }) }).catch(() => {});
  setStatus('stopping…', 'busy');
  // the server answers with an "aborted" event; if the connection is dead, give up after a moment
  setTimeout(() => { if (state.abortController) state.abortController.abort(); }, 5000);
}

/* ---------- providers dialog ---------- */

let providerDraft = {};

const PRESETS = {
  openai: { id: 'openai', type: 'openai', endpoint: 'https://api.openai.com/v1' },
  anthropic: { id: 'anthropic', type: 'anthropic', endpoint: 'https://api.anthropic.com' },
  gemini: { id: 'gemini', type: 'openai', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  groq: { id: 'groq', type: 'openai', endpoint: 'https://api.groq.com/openai/v1' },
  openrouter: { id: 'openrouter', type: 'openai', endpoint: 'https://openrouter.ai/api/v1' },
  ollama: { id: 'ollama2', type: 'ollama', endpoint: 'http://localhost:11434' },
};

function providerRowHtml(id, p, isDefault) {
  const t = p.type === 'openai' || p.type === 'anthropic' ? p.type : 'ollama';
  const opt = (v, label) => `<option value="${v}" ${t === v ? 'selected' : ''}>${label}</option>`;
  return `<div class="prow" data-id="${escapeHtml(id)}">
    ${isDefault ? '' : `<label>Preset</label><select data-f="preset"><option value="">Custom…</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic (Claude)</option><option value="gemini">Google Gemini</option><option value="groq">Groq</option><option value="openrouter">OpenRouter</option><option value="ollama">Another Ollama</option></select>`}
    <label>Name</label><input data-f="id" value="${escapeHtml(id)}" ${isDefault ? 'disabled' : ''} placeholder="e.g. openai, groq, gemini" />
    <label>Type</label><select data-f="type" ${isDefault ? 'disabled' : ''}>${opt('ollama', 'Ollama')}${opt('openai', 'OpenAI-compatible (OpenAI, Groq, Gemini…)')}${opt('anthropic', 'Anthropic (Claude)')}</select>
    <label>Endpoint</label><input data-f="endpoint" value="${escapeHtml(p.endpoint || '')}" placeholder="http://localhost:11434  |  https://api.openai.com/v1" spellcheck="false" />
    <label>API key</label><input data-f="apiKey" type="password" value="${escapeHtml(p.apiKey || '')}" placeholder="${isDefault ? '(optional — not needed for plain Ollama)' : '(optional for Ollama, required for cloud APIs)'}" autocomplete="off" />
    ${isDefault ? '' : `<label>Context window</label><input data-f="contextWindow" type="number" value="${p.contextWindow || ''}" placeholder="auto (OpenAI 128k · Claude 200k · Gemini 1M)" />`}
    <div class="full"><button class="btn small" data-act="test">Test</button>${isDefault ? '' : '<button class="btn small ghost" data-act="remove">Remove</button>'}<span class="res"></span></div>
  </div>`;
}

function openProviders() {
  const c = state.config;
  $('providerRows').innerHTML = providerRowHtml('default', { type: 'ollama', endpoint: c.endpoint, apiKey: c.apiKey }, true) +
    Object.entries(c.providers || {}).map(([id, p]) => providerRowHtml(id, p, false)).join('');
  bindProviderRows();
  $('providersDlg').showModal();
}

function readRow(row) {
  const f = (k) => row.querySelector(`[data-f="${k}"]`);
  return { id: f('id').value.trim(), type: f('type').value, endpoint: f('endpoint').value.trim(), apiKey: f('apiKey') ? f('apiKey').value : undefined, contextWindow: f('contextWindow') && f('contextWindow').value ? Number(f('contextWindow').value) : undefined };
}

function bindProviderRows() {
  $('providerRows').querySelectorAll('.prow').forEach((row) => {
    const preset = row.querySelector('[data-f="preset"]');
    if (preset) preset.addEventListener('change', () => {
      const pr = PRESETS[preset.value];
      if (!pr) return;
      const set = (k, v) => { const el = row.querySelector(`[data-f="${k}"]`); if (el) el.value = v; };
      if (!row.querySelector('[data-f="id"]').value.trim()) set('id', pr.id);
      set('type', pr.type); set('endpoint', pr.endpoint);
    });
    row.querySelector('[data-act="test"]').addEventListener('click', async () => {
      const r = readRow(row);
      const out = row.querySelector('.res');
      out.textContent = 'testing…';
      try {
        const res = await api('/api/providers/test', { method: 'POST', body: JSON.stringify({ ...r, id: row.dataset.id }) });
        out.textContent = `✓ ${res.count} model(s): ${res.models.slice(0, 4).join(', ')}${res.count > 4 ? '…' : ''}`;
      } catch (err) { out.textContent = '✗ ' + err.message; }
    });
    const rm = row.querySelector('[data-act="remove"]');
    if (rm) rm.addEventListener('click', () => row.remove());
  });
}

async function saveProviders() {
  const rows = [...$('providerRows').querySelectorAll('.prow')];
  const providers = {};
  let endpoint = state.config.endpoint;
  let defaultKey = state.config.apiKey || '';
  for (const row of rows) {
    const r = readRow(row);
    if (row.dataset.id === 'default') { endpoint = r.endpoint || endpoint; defaultKey = r.apiKey || ''; continue; }
    if (!r.id || !r.endpoint) continue;
    providers[r.id] = { type: r.type, endpoint: r.endpoint, ...(r.apiKey ? { apiKey: r.apiKey } : {}), ...(r.contextWindow ? { contextWindow: r.contextWindow } : {}) };
  }
  state.config = await api('/api/config', { method: 'PUT', body: JSON.stringify({ endpoint, apiKey: defaultKey, providers }) });
  $('endpoint').value = state.config.endpoint || '';
  $('providersDlg').close();
  await loadModels();
}

/* ---------- tools / integrations dialog ---------- */

async function openStatus() {
  $('statusBody').innerHTML = '<div class="hint-line">loading…</div>';
  if (!$('statusDlg').open) $('statusDlg').showModal();
  try {
    const [m, st, pr] = await Promise.all([api('/api/mcp'), api('/api/state'), api('/api/processes')]);
    const dot = (cls) => `<span class="dot ${escapeHtml(cls)}"></span>`;
    $('statusBody').innerHTML =
      '<h4>Background processes</h4>' + (pr.processes.length ? pr.processes.map((p) => `<div class="srow">${dot(p.running ? 'ok' : '')}<code>${escapeHtml(p.command)}</code> pid ${Number(p.pid)} · ${escapeHtml(p.running ? 'running' : 'exited ' + p.exit_code)} ${p.running ? `<button class="btn small ghost" data-kill="${escapeHtml(p.id)}">Kill</button>` : ''}</div>`).join('') : '<div class="hint-line">none (servers started by the agent with background=true show up here)</div>') +
      '<h4>MCP servers</h4>' + (m.servers.length ? m.servers.map((s) => `<div class="srow">${dot(s.status === 'connected' ? 'ok' : s.status === 'failed' ? 'bad' : '')}<b>${escapeHtml(s.name)}</b> ${escapeHtml(s.type)} · ${escapeHtml(s.status)}${s.tools ? ` · ${Number(s.tools)} tools` : ''}${s.error ? ` — <span style="color:var(--red)">${escapeHtml(s.error)}</span>` : ''}</div>`).join('') : '<div class="hint-line">none configured — add <code>"mcp"</code> to config.json</div>') +
      `<h4>Language servers (LSP)</h4><div class="srow">${dot(st.lsp ? 'ok' : '')}${escapeHtml(st.lsp ? 'at least one language server is available (diagnostics after edits + lsp tool)' : 'none found on PATH — install e.g. typescript-language-server, pyright, gopls, or configure "lsp"')}</div>` +
      '<h4>Skills</h4>' + (st.skills.length ? st.skills.map((s) => `<div class="srow"><b>${escapeHtml(s.name)}</b> ${escapeHtml(s.description)}</div>`).join('') : '<div class="hint-line">none — add folders with SKILL.md under ~/.studio/&lt;project&gt;/skills/</div>') +
      '<h4>Commands</h4>' + st.commands.map((c) => `<div class="srow"><b>/${escapeHtml(c.name)}</b> ${escapeHtml(c.description)}</div>`).join('');
    $('statusBody').querySelectorAll('[data-kill]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/processes/${encodeURIComponent(b.dataset.kill)}`, { method: 'DELETE' }).catch((e) => alert(e.message));
      openStatus();
    }));
  } catch (err) { $('statusBody').textContent = err.message; }
}

/* ---------- attachments ---------- */

const KIND_ICON = { image: '🖼', pdf: '📄', office: '📊', text: '📃', zip: '🗜', audio: '🎵', video: '🎞', binary: '📦' };
const MODE_LABEL = { image: 'sent as image', described: 'described by a vision model', ocr: 'OCR text', text: 'included as text', extracted: 'text extracted',
  listing: 'archive listing', path: 'path only', pending: '' };
const IMG_RE = /\.(png|jpe?g|gif|webp)$/i;
const fmtSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');
function guessKind(name, type) {
  if (/^image\//.test(type) || /\.(png|jpe?g|gif|webp|bmp|heic|avif|tiff?)$/i.test(name)) return 'image';
  if (/pdf$/i.test(name)) return 'pdf';
  if (/\.(docx|xlsx|pptx|odt|ods|odp)$/i.test(name)) return 'office';
  if (/\.(zip|jar|apk|epub)$/i.test(name)) return 'zip';
  if (/^audio\//.test(type) || /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i.test(name)) return 'audio';
  if (/^video\//.test(type) || /\.(mp4|mkv|webm|mov|avi)$/i.test(name)) return 'video';
  return /^text\//.test(type) || /\.(txt|md|csv|json|xml|html|css|js|ts|py|java|c|cpp|go|rs|sh|sql|ya?ml|toml|log)$/i.test(name) ? 'text' : 'binary';
}

/** Attachment chips (and image thumbnails) shown under a user message. */
function decorateUser(el, atts) {
  if (!atts || !atts.length) return;
  const box = document.createElement('div');
  box.className = 'atts';
  for (const a of atts) {
    const kind = a.kind || guessKind(a.name, a.mime || '');
    const warn = a.mode === 'path' && kind !== 'binary' ? ' warn' : '';
    const chip = document.createElement('span');
    chip.className = 'chip' + warn;
    chip.title = [MODE_LABEL[a.mode], a.note].filter(Boolean).join(' — ');
    chip.textContent = `${KIND_ICON[kind] || '📎'} ${a.name}${a.size ? ' · ' + fmtSize(a.size) : ''}${MODE_LABEL[a.mode] ? ' · ' + MODE_LABEL[a.mode] : ''}`;
    if (a.id && kind === 'image' && IMG_RE.test(a.id)) {
      const link = document.createElement('a');
      link.href = `/api/uploads/${encodeURIComponent(a.id)}`; link.target = '_blank'; link.rel = 'noopener';
      const img = document.createElement('img');
      img.className = 'thumb'; img.loading = 'lazy'; img.alt = a.name; img.src = link.href;
      link.appendChild(img);
      box.appendChild(link);
    }
    box.appendChild(chip);
    if (a.note && a.mode === 'path') { const n = document.createElement('div'); n.className = 'attnote'; n.textContent = 'ⓘ ' + a.note; box.appendChild(n); }
  }
  el.appendChild(box);
}

function renderAttachBar() {
  const bar = $('attachBar');
  bar.hidden = !state.pending.length;
  bar.innerHTML = '';
  state.pending.forEach((p, i) => {
    const chip = document.createElement('span');
    chip.className = 'chip pend' + (p.status === 'error' ? ' err' : '');
    chip.textContent = `${KIND_ICON[guessKind(p.name, p.type)] || '📎'} ${p.name} · ${fmtSize(p.size)}${p.status === 'uploading' ? ' · uploading…' : p.status === 'error' ? ' · ' + p.error : ''}`;
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'chip-x'; x.textContent = '✕'; x.title = 'Remove';
    x.addEventListener('click', () => { state.pending.splice(i, 1); renderAttachBar(); });
    chip.appendChild(x);
    bar.appendChild(chip);
  });
}

async function addFiles(fileList) {
  for (const file of [...fileList]) {
    const p = { name: file.name || 'pasted-file', size: file.size, type: file.type, status: 'uploading' };
    state.pending.push(p);
    renderAttachBar();
    try {
      const res = await fetch('/api/upload?name=' + encodeURIComponent(p.name), { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      p.id = data.id; p.status = 'ready';
    } catch (err) { p.status = 'error'; p.error = err.message; }
    renderAttachBar();
  }
  const bad = state.pending.filter((p) => p.status === 'error');
  if (bad.length) setStatus('upload failed: ' + bad[0].error, 'err');
}

/* ---------- message menu: hold / right-click a message → Copy · Copy text · Edit · Resend ---------- */

const userText = (m) => (m.attachments ? (m.display != null ? m.display : m.content) : (m.display || m.content)) || '';
let menuFor = null;

function closeMenu() { $('ctxMenu').hidden = true; menuFor = null; }

function flash(text) { setStatus(text, 'ok'); setTimeout(() => { if ($('connStatus').textContent === text) setStatus(state.streaming ? 'working…' : 'ready', state.streaming ? 'busy' : 'ok'); }, 1400); }

function openMsgMenu(el, x, y) {
  if (menuFor === el && !$('ctxMenu').hidden) return;
  const idx = el.dataset.idx === undefined ? -1 : Number(el.dataset.idx);
  const m = idx >= 0 ? state.messages[idx] : null;
  const isUser = el.classList.contains('user');
  const busy = state.streaming || !m;                  // streaming bubbles have no stored message yet
  const raw = el.dataset.raw || '';
  const items = [
    { label: 'Copy', hint: isUser ? '' : 'markdown', run: () => window.copyToClipboard(raw).then(() => flash('copied')) },
    { label: 'Copy text', hint: 'plain', run: () => window.copyToClipboard(isUser ? raw : window.markdownToText(raw)).then(() => flash('copied text')) },
    { label: 'Edit', disabled: busy, run: () => openEdit(idx, m, isUser) },
    { label: isUser ? 'Resend' : 'Regenerate', disabled: busy, run: () => resendFrom(idx, m, isUser) },
  ];
  const menu = $('ctxMenu');
  menu.innerHTML = '';
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button'; b.disabled = !!it.disabled;
    b.innerHTML = `<span>${escapeHtml(it.label)}</span>${it.hint ? `<small>${escapeHtml(it.hint)}</small>` : ''}`;
    b.addEventListener('click', () => { closeMenu(); it.run(); });
    menu.appendChild(b);
  }
  menu.hidden = false;
  menuFor = el;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 6)) + 'px';
  menu.style.top = Math.max(6, Math.min(y, window.innerHeight - h - 6)) + 'px';
}

/** The user message that starts the turn a bubble belongs to. */
function turnStart(idx) {
  for (let i = idx; i >= 0; i--) if (state.messages[i].role === 'user' && !state.messages[i].summary) return i;
  return -1;
}

async function rewindAndSend(userIdx, text, attachments) {
  await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/rewind`, { method: 'POST', body: JSON.stringify({ index: userIdx }) });
  renderSession(await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`));
  addMessage('note', '↩ conversation rewound to this point (files the agent changed afterwards were kept — use Undo to revert those)').className = 'note';
  sendChat(text, { attachments, attachmentMeta: attachments.length ? attachments : undefined });
}

async function resendFrom(idx, m, isUser) {
  const u = isUser ? idx : turnStart(idx);
  if (u < 0) return;
  const um = state.messages[u];
  try { await rewindAndSend(u, userText(um), (um.attachments || []).map((a) => ({ ...a }))); } catch (err) { setStatus(err.message, 'err'); }
}

function openEdit(idx, m, isUser) {
  $('editTitle').textContent = isUser ? 'Edit message & resend' : 'Edit reply';
  $('editText').value = isUser ? userText(m) : m.content;
  $('editNote').textContent = isUser ? 'Saving removes this message and everything after it, then sends the edited text.' : 'Changes the stored reply (what the model sees next time).';
  $('editSave').textContent = isUser ? 'Save & resend' : 'Save';
  $('editDlg').dataset.idx = idx;
  $('editDlg').dataset.user = isUser ? '1' : '';
  $('editDlg').showModal();
  $('editText').focus();
}

async function saveEdit() {
  const idx = Number($('editDlg').dataset.idx);
  const isUser = !!$('editDlg').dataset.user;
  const text = $('editText').value;
  $('editDlg').close();
  try {
    if (isUser) {
      const atts = (state.messages[idx].attachments || []).map((a) => ({ ...a }));
      if (!text.trim() && !atts.length) return;
      await rewindAndSend(idx, text.trim(), atts);
    } else {
      await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages/${encodeURIComponent(idx)}`, { method: 'PATCH', body: JSON.stringify({ content: text }) });
      renderSession(await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`));
      flash('reply updated');
    }
  } catch (err) { setStatus(err.message, 'err'); }
}

(function bindMessageMenu() {
  const box = $('messages');
  let press = null;
  const clear = () => { if (press) { clearTimeout(press.timer); press.el.classList.remove('pressing'); } press = null; };
  box.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.target.closest('.msg.user, .msg.assistant');
    if (!el || e.target.closest('a, button, summary, textarea, input')) return;
    clear();
    const x = e.clientX, y = e.clientY;
    el.classList.add('pressing');
    press = { el, x, y, fired: false, timer: setTimeout(() => {
      press.fired = true; el.classList.remove('pressing');
      if (navigator.vibrate) navigator.vibrate(12);
      const s = window.getSelection && window.getSelection(); if (s && s.removeAllRanges) s.removeAllRanges();
      openMsgMenu(el, x, y);
    }, 480) };
  });
  box.addEventListener('pointermove', (e) => { if (press && !press.fired && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) clear(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) box.addEventListener(ev, () => { if (press && !press.fired) clear(); });
  box.addEventListener('scroll', () => { clear(); closeMenu(); }, { passive: true });
  box.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.msg.user, .msg.assistant');
    if (!el) return;
    const sel = window.getSelection && window.getSelection().toString();
    if (sel && e.pointerType !== 'touch') return;                // right-click on a text selection: keep the browser's own menu
    e.preventDefault();
    if (press && press.fired) return;                             // our long-press already opened it
    openMsgMenu(el, e.clientX, e.clientY);
  });
  document.addEventListener('pointerdown', (e) => { if (!$('ctxMenu').hidden && !e.target.closest('#ctxMenu')) closeMenu(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  window.addEventListener('resize', closeMenu);
})();

/* ---------- built-in slash commands ---------- */

const BUILTINS = [
  { name: 'export', description: 'download the whole session as Markdown (add "json" for JSON) — includes everything that was summarised away' },
  { name: 'summaries', description: 'read the summaries of this session' },
  { name: 'compact', description: 'summarise older context now' },
];

function exportSession(fmt = 'md') {
  if (!state.sessionId) { addMessage('note', 'nothing to export yet — start a session first').className = 'note'; return; }
  const a = document.createElement('a');
  a.href = `/api/sessions/${encodeURIComponent(state.sessionId)}/export?format=${encodeURIComponent(fmt === 'json' ? 'json' : 'md')}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
  addMessage('note', `⬇ exporting the full session as ${fmt === 'json' ? 'JSON' : 'Markdown'}…`).className = 'note';
}

async function openSummaries() {
  if (!state.sessionId) { addMessage('note', 'no session yet').className = 'note'; return; }
  $('summariesBody').innerHTML = '<div class="hint-line">loading…</div>';
  if (!$('summariesDlg').open) $('summariesDlg').showModal();
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/summaries`);
    if (!r.summaries.length) {
      $('summariesBody').innerHTML = '<div class="hint-line">No summaries yet. They appear here when the context fills up (or after <b>Compact</b>).</div>';
      return;
    }
    $('summariesBody').innerHTML =
      '<div class="hint-line">Older messages are replaced by a summary in the model\'s context, but nothing is lost: <code>/export</code> gives the complete session.</div>' +
      r.summaries.map((s, i) => `<details class="sum" ${i === r.summaries.length - 1 ? 'open' : ''}><summary><b>#${Number(s.n)}</b> · ${escapeHtml(new Date(s.ts).toLocaleString())}${s.covered ? ` · covers ${Number(s.covered)} messages` : ''}${s.legacy ? ' · current' : ''}</summary><div class="md">${window.renderMarkdown(s.text)}</div></details>`).join('');
  } catch (err) { $('summariesBody').textContent = err.message; }
}

/** Returns true when the text was a built-in command (and has been handled). */
function runBuiltin(text) {
  if (!text.startsWith('/')) return false;
  const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
  if (cmd === 'export') { exportSession((rest[0] || 'md').toLowerCase() === 'json' ? 'json' : 'md'); return true; }
  if (cmd === 'summaries') { openSummaries(); return true; }
  if (cmd === 'compact') { compactSession(); return true; }
  return false;
}

/* ---------- wiring ---------- */

$('providersBtn').addEventListener('click', openProviders);
// editing the endpoint box saves it as the default provider and reloads the model list
// switching model changes the context window: update the badge for the open session
$('model').addEventListener('change', () => { if (!state.streaming) refreshContext(state.sessionId); });
$('endpoint').addEventListener('change', async () => {
  try {
    state.config = await api('/api/config', { method: 'PUT', body: JSON.stringify({ endpoint: $('endpoint').value.trim() }) });
    await loadModels();
  } catch (err) { setStatus(err.message, 'err'); }
});
$('providersCancel').addEventListener('click', () => $('providersDlg').close());
$('providersSave').addEventListener('click', () => saveProviders().catch((e) => alert(e.message)));
$('addProvider').addEventListener('click', () => {
  $('providerRows').insertAdjacentHTML('beforeend', providerRowHtml('', { type: 'openai', endpoint: '' }, false));
  bindProviderRows();
});
$('statusBtn').addEventListener('click', openStatus);
$('quitBtn').addEventListener('click', async () => {
  if (!confirm('Stop the Ollama Forge Studio server? Running work is saved; background processes will be killed.')) return;
  try { await fetch('/api/shutdown', { method: 'POST' }); } catch { /* server already gone */ }
  document.body.innerHTML = '<p style="font:16px system-ui;padding:2rem;color:#aaa">Ollama Forge Studio has stopped. You can close this tab.</p>';
});
$('statusClose').addEventListener('click', () => $('statusDlg').close());
$('mcpReload').addEventListener('click', async () => { $('statusBody').innerHTML = '<div class="hint-line">reconnecting…</div>'; await api('/api/mcp/reload', { method: 'POST', body: '{}' }); openStatus(); });


$('saveConfig').addEventListener('click', saveConfig);
$('settingsBtn').addEventListener('click', openSettings);
if ($('settingsCancel')) $('settingsCancel').addEventListener('click', () => $('settingsDlg').close());
if ($('settingsReset')) $('settingsReset').addEventListener('click', () => resetSettings().catch((e) => setStatus(e.message, 'err')));
if ($('wanTest')) $('wanTest').addEventListener('click', () => testWan2gp());
if ($('mediaCheck')) $('mediaCheck').addEventListener('click', () => checkMediagen());
if ($('settingsSave')) $('settingsSave').addEventListener('click', () => saveSettings().catch((e) => setStatus(e.message, 'err')));
$('refreshModels').addEventListener('click', loadModels);
$('workDir').addEventListener('click', changeDir);
$('workDir').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); changeDir(); }
});
$('newSession').addEventListener('click', () => { if (!state.streaming) newSession(); });
$('forkSession').addEventListener('click', forkSession);
$('compactSession').addEventListener('click', compactSession);
$('summariesBtn').addEventListener('click', openSummaries);
$('attachBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', () => { addFiles($('fileInput').files); $('fileInput').value = ''; });
$('editCancel').addEventListener('click', () => $('editDlg').close());
$('editSave').addEventListener('click', saveEdit);
$('prompt').addEventListener('paste', (e) => { const f = e.clipboardData && e.clipboardData.files; if (f && f.length) { e.preventDefault(); addFiles(f); } });
(function bindDrop() {
  const pane = document.querySelector('.pane.chat');
  let depth = 0;
  const has = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  pane.addEventListener('dragenter', (e) => { if (has(e)) { depth++; pane.classList.add('dropping'); } });
  pane.addEventListener('dragleave', (e) => { if (has(e) && --depth <= 0) { depth = 0; pane.classList.remove('dropping'); } });
  pane.addEventListener('dragover', (e) => { if (has(e)) e.preventDefault(); });
  pane.addEventListener('drop', (e) => { if (!has(e)) return; e.preventDefault(); depth = 0; pane.classList.remove('dropping'); addFiles(e.dataTransfer.files); });
})();
$('summariesClose').addEventListener('click', () => $('summariesDlg').close());
$('exportFromSummaries').addEventListener('click', () => exportSession('md'));
$('undoBtn').addEventListener('click', () => undoRedo('undo'));
$('redoBtn').addEventListener('click', () => undoRedo('redo'));

$('prompt').addEventListener('input', () => {
  const v = $('prompt').value;
  const hint = $('cmdHint');
  if (!v.startsWith('/') || v.includes(' ')) { hint.hidden = true; return; }
  const matches = [...BUILTINS, ...(state.commands || [])].filter((c) => ('/' + c.name).startsWith(v));
  hint.hidden = !matches.length;
  hint.innerHTML = matches.map((c) => `<div><b data-c="${escapeHtml(c.name)}">/${escapeHtml(c.name)}</b> ${escapeHtml(c.description)}</div>`).join('');
  hint.querySelectorAll('b').forEach((b) => b.addEventListener('click', () => { $('prompt').value = '/' + b.dataset.c + ' '; hint.hidden = true; $('prompt').focus(); }));
});
$('refreshTree').addEventListener('click', loadTree);
$('newFile').addEventListener('click', createFile);
$('saveFile').addEventListener('click', saveFile);
$('editor').addEventListener('input', () => setDirty(true));
$('editorClose').addEventListener('click', closeEditor);
$('editorDlg').addEventListener('cancel', (e) => {
  // Escape: keep the dialog open unless the user agrees to lose unsaved edits
  if ($('dirtyDot').classList.contains('on')) { e.preventDefault(); if (confirm('Discard unsaved changes?')) $('editorDlg').close(); }
});

// slide-out panels (only meaningful on narrow screens; harmless on desktop)
$('menuBtn').addEventListener('click', () => (panelsOpen() ? closePanels() : openPanels()));
$('menuClose').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); closePanels(); });
$('menuScrim').addEventListener('click', closePanels);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePanels(); });
window.addEventListener('resize', () => { if (window.innerWidth > 900) closePanels(); });

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.streaming) { stopRun(); return; }
  if (myJobs().length) { stopJobs(); return; }       // a background process is running: the only action is Stop
  const text = $('prompt').value.trim();
  const files = state.pending.filter((p) => p.status === 'ready');
  if (state.pending.some((p) => p.status === 'uploading')) { setStatus('wait — files are still uploading…', 'busy'); return; }
  if (!text && !files.length) return;
  $('prompt').value = '';
  $('cmdHint').hidden = true;
  if (!files.length && runBuiltin(text)) return;
  state.pending = [];
  renderAttachBar();
  sendChat(text, { attachments: files });
});

$('prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('chatForm').requestSubmit(); }
});


/* ---------- background jobs (builds, installs, servers) ----------
   The agent starts a long process and ends its turn; the studio (not the model) tracks it. While one runs for the
   current session the composer is locked to "Stop", a live card shows time / progress / last output line, and when it
   ends the studio wakes the agent (server side) — here we only re-attach to that run or leave a short note. */

const BUILD_PATH = /(^|[\\/])(build|dist|out|target|outputs|\.gradle|\.next)([\\/]|$)/i;
const DEFAULT_PLACEHOLDER = $('prompt').placeholder;
state.jobs = [];
state.jobStatus = false;
const jobsSeen = new Map();       // id -> was running at the previous poll

const myJobs = () => state.jobs.filter((p) => p.running && state.sessionId && p.session_id === state.sessionId);
const jobElapsed = (p) => (p.elapsed_ms || 0) + (Date.now() - (p._at || Date.now()));
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Send button = Send / Stop; textarea locked while a background process runs (only Stop is possible). */
function applyComposerLock() {
  const locked = !state.streaming && myJobs().length > 0;
  $('prompt').disabled = locked;
  $('attachBtn').disabled = locked;
  $('prompt').placeholder = locked ? 'A background process is running — press Stop to cancel it. The agent reports when it finishes.' : DEFAULT_PLACEHOLDER;
  $('send').textContent = state.streaming || locked ? 'Stop' : 'Send';
  document.body.classList.toggle('jobs-running', state.jobs.some((p) => p.running));
}

function renderJobBar() {
  const bar = $('jobBar');
  const jobs = myJobs();
  if (!jobs.length) { bar.hidden = true; bar.replaceChildren(); return; }
  bar.hidden = false;
  bar.replaceChildren(...jobs.map((p) => {
    const pct = p.progress && p.progress.percent != null && Number.isFinite(Number(p.progress.percent)) ? Math.max(0, Math.min(100, Number(p.progress.percent))) : null;   // always a plain number: it is interpolated into HTML
    const el = document.createElement('div');
    el.className = 'job';
    el.innerHTML =
      `<div class="job-head"><span class="job-dot"></span><b>Running</b><span class="job-time">${escapeHtml(fmtElapsed(jobElapsed(p)))}</span>` +
      (pct != null ? `<span class="job-pct">${Number(pct)}%</span>` : '') +
      (p.progress && p.progress.task ? `<span class="job-task">${escapeHtml(p.progress.task)}</span>` : '') +
      `<button class="btn small ghost" type="button" data-jobkill="${escapeHtml(p.id)}">Stop</button></div>` +
      `<code class="job-cmd">${escapeHtml(p.command)}</code>` +
      (pct != null ? `<div class="job-bar"><i style="width:${Number(pct)}%"></i></div>` : '') +
      (p.last_line ? `<div class="job-last">${escapeHtml(p.last_line)}</div>` : '');
    return el;
  }));
}

async function killJob(id) {
  try { await api(`/api/processes/${encodeURIComponent(id)}`, { method: 'DELETE' }); } catch (e) { setStatus(e.message, 'err'); }
  setStatus('stopping background process…', 'busy');
  state.jobStatus = false;
  setTimeout(pollJobs, 600);
}
const stopJobs = () => Promise.all(myJobs().map((p) => killJob(p.id)));
$('jobBar').addEventListener('click', (e) => { const b = e.target.closest('[data-jobkill]'); if (b) killJob(b.dataset.jobkill); });

async function onJobFinished(p) {
  loadTree().catch(() => {});                       // new build outputs
  await new Promise((r) => setTimeout(r, 1600));    // give the server a moment to start the agent's wake-up turn
  if (state.streaming || p.session_id !== state.sessionId) return;
  let agentRunning = false;
  try { agentRunning = !!(await (await fetch(`/api/processes?sessionId=${encodeURIComponent(state.sessionId)}`)).json()).sessionRunning; } catch { /* offline: just show the note */ }
  if (agentRunning) { resumeIfRunning(); return; }
  const what = p.killed ? '■ stopped' : p.exit_code === 0 ? '✔ finished' : `✖ failed (exit ${p.exit_code})`;
  addMessage('note', `${what} · ${p.id} · ${fmtElapsed(p.elapsed_ms)}`).className = 'note';
}

let jobsPolling = false;
async function pollJobs() {
  if (jobsPolling || document.hidden) return;
  jobsPolling = true;
  try {
    const url = '/api/processes' + (state.sessionId ? `?sessionId=${encodeURIComponent(state.sessionId)}` : '');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return;
    const r = await res.json();
    const now = Date.now();
    state.jobs = (r.processes || []).map((p) => ({ ...p, _at: now }));
    for (const p of state.jobs) {
      if (jobsSeen.get(p.id) === true && !p.running) onJobFinished(p);
      jobsSeen.set(p.id, p.running);
    }
    renderJobBar();
    applyComposerLock();
    if (!state.streaming) {
      if (myJobs().length) { if (!state.jobStatus) { state.jobStatus = true; setStatus('background process running…', 'busy'); } }
      else if (state.jobStatus) { state.jobStatus = false; setStatus('ready', 'ok'); }
      if (r.sessionRunning) resumeIfRunning();      // the studio started a wake-up turn while this page was idle
    }
  } catch { /* the server is busy or unreachable: try again on the next tick */ }
  finally { jobsPolling = false; }
}
setInterval(pollJobs, 3000);
setInterval(() => { if (myJobs().length) renderJobBar(); }, 1000);     // the clock on the card
document.addEventListener('visibilitychange', () => { if (!document.hidden) pollJobs(); });

/* ---------- terminal (user-run shell commands) ----------
   A direct command runner for the human: each Run starts a fresh shell in the working directory and streams
   stdout/stderr live over SSE. The server owns the process, so output keeps coming (and survives a reload). */

const TERM_MAX_CHARS = 300000;
const TERM_HISTORY_KEY = 'studio.term.history';
const TERM_OPEN_KEY = 'studio.term.open';
state.terminal = { id: null, running: false, es: null, lastSeq: 0 };

const termOut = $('terminalOut');
const termInput = $('terminalCmd');
let termOutChars = 0;

function termAppend(text, cls) {
  if (!text) return;
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  termOut.appendChild(span);
  termOutChars += text.length;
  while (termOutChars > TERM_MAX_CHARS && termOut.firstChild) {
    termOutChars -= termOut.firstChild.textContent.length;
    termOut.removeChild(termOut.firstChild);
  }
  termOut.scrollTop = termOut.scrollHeight;
}
function termClear() { termOut.replaceChildren(); termOutChars = 0; }

function termOpen(focus = true) {
  $('terminalPanel').hidden = false;
  try { localStorage.setItem(TERM_OPEN_KEY, '1'); } catch { /* storage blocked */ }
  if (focus) termInput.focus();
}
function termClose() {
  $('terminalPanel').hidden = true;
  try { localStorage.setItem(TERM_OPEN_KEY, '0'); } catch { /* storage blocked */ }
}

/** Show/hide every terminal entry point (top bar + chat header) and shut the panel when disabled. */
function applyTerminalEnabled(enabled) {
  state.terminal.enabled = enabled !== false;
  for (const el of document.querySelectorAll('.terminal-toggle')) el.hidden = !state.terminal.enabled;
  if (!state.terminal.enabled) { termClose(); termDisconnect(); }
}

function toggleTerminal() {
  if (state.terminal.enabled === false) return;
  if ($('terminalPanel').hidden) termOpen(); else termClose();
}

function termSetRunning(running) {
  state.terminal.running = running;
  $('terminalStop').disabled = !running;
  $('terminalRun').disabled = running;
  termInput.disabled = running;
  $('terminalStatus').textContent = running ? 'running' : 'idle';
  $('terminalStatus').className = 'status' + (running ? ' busy' : '');
}

function termDisconnect() {
  if (state.terminal.es) { state.terminal.es.close(); state.terminal.es = null; }
}

function termAttach(id) {
  termDisconnect();
  state.terminal.id = id;
  state.terminal.lastSeq = 0;
  const es = new EventSource(`/api/terminal/${encodeURIComponent(id)}/stream`);
  state.terminal.es = es;
  es.onmessage = (e) => {
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === 'output') {
      if (ev.seq != null && ev.seq <= state.terminal.lastSeq) return;   // EventSource reconnect: skip the replayed chunks
      if (ev.seq != null) state.terminal.lastSeq = ev.seq;
      termAppend(ev.text, ev.stream === 'stderr' ? 'err' : '');
    } else if (ev.type === 'exit') {
      termAppend(`\n[exit ${ev.code == null ? 'signal' : ev.code}${ev.killed ? ', stopped' : ''} · ${fmtElapsed(ev.durationMs || 0)}]\n`, 'meta');
      termDisconnect();
      termSetRunning(false);
    }
  };
  es.onerror = () => {
    // a network drop reconnects automatically (the replay is de-duplicated by seq); a 404 after a server restart
    // closes the stream for good, so let the input become usable again.
    if (es.readyState === EventSource.CLOSED) {
      termAppend('\n[terminal stream closed]\n', 'meta');
      state.terminal.es = null;
      termSetRunning(false);
    }
  };
  termSetRunning(true);
}

async function termRun(command) {
  termAppend(`$ ${command}\n`, 'cmd');
  const r = await api('/api/terminal', { method: 'POST', body: JSON.stringify({ command }) });
  termAttach(r.id);
}

async function termStop() {
  if (!state.terminal.id) return;
  $('terminalStatus').textContent = 'stopping…';
  $('terminalStatus').className = 'status busy';
  try { await api(`/api/terminal/${encodeURIComponent(state.terminal.id)}`, { method: 'DELETE' }); } catch (e) { termAppend('✖ ' + e.message + '\n', 'err'); }
}

function termHistory() { try { return JSON.parse(localStorage.getItem(TERM_HISTORY_KEY) || '[]'); } catch { return []; } }
let termHistIdx = -1;
function termRemember(command) {
  const h = termHistory().filter((x) => x !== command);
  h.unshift(command);
  try { localStorage.setItem(TERM_HISTORY_KEY, JSON.stringify(h.slice(0, 50))); } catch { /* storage blocked */ }
  termHistIdx = -1;
}

$('terminalBtn').addEventListener('click', toggleTerminal);
if ($('terminalTopBtn')) $('terminalTopBtn').addEventListener('click', toggleTerminal);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === '`') { e.preventDefault(); toggleTerminal(); }
});
$('terminalClose').addEventListener('click', termClose);
$('terminalClear').addEventListener('click', termClear);
$('terminalStop').addEventListener('click', termStop);
$('terminalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const command = termInput.value.trim();
  if (!command || state.terminal.running) return;
  termInput.value = '';
  termRemember(command);
  try { await termRun(command); } catch (err) { termAppend('✖ ' + err.message + '\n', 'err'); termSetRunning(false); }
});
termInput.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  const h = termHistory();
  if (!h.length) return;
  e.preventDefault();
  if (e.key === 'ArrowUp') termHistIdx = Math.min(termHistIdx + 1, h.length - 1);
  else termHistIdx = Math.max(termHistIdx - 1, -1);
  termInput.value = termHistIdx === -1 ? '' : h[termHistIdx];
});

/** After a reload, re-attach to a terminal that is still running (the server keeps the process alive). */
async function termRestore() {
  if (state.terminal.enabled === false) return;
  let open = false;
  try { open = localStorage.getItem(TERM_OPEN_KEY) === '1'; } catch { /* storage blocked */ }
  try {
    const r = await api('/api/terminal');
    const all = r.terminals || [];
    const running = all.filter((t) => t.running);
    if (running.length) { termOpen(false); termAttach(running[running.length - 1].id); return; }
    if (open) { termOpen(false); if (all.length) termAttach(all[all.length - 1].id); return; }
  } catch { /* offline: the button still works once the server is back */ }
  if (open) termOpen(false);
}

/** Startup failures must be visible (and retryable), never a silently blank page. */
function showFatal(title, err, retry) {
  const box = $('messages');
  box.replaceChildren();
  const d = document.createElement('div');
  d.className = 'hint';
  d.innerHTML = `<b>${escapeHtml(title)}</b><br>${escapeHtml(err && err.message ? err.message : String(err))}<br><br>`;
  const b = document.createElement('button');
  b.className = 'btn small primary';
  b.textContent = 'Try again';
  b.addEventListener('click', retry);
  d.appendChild(b);
  box.appendChild(d);
  setStatus('error', 'err');
}

async function init() {
  try {
    const [, st] = await Promise.all([loadConfig(), api('/api/state')]);
    state.workDir = st.workDir;
    applyTerminalEnabled(st.terminal !== false);
    termRestore();
    showWorkDir();
    state.commands = st.commands || [];
    fillAgents(st.agents, st.startup.agent || state.config.agent);
    // the slow/flaky parts run side by side: a sleeping model server must not hold up the file list or the sessions
    const results = await Promise.allSettled([loadModels(), loadTree(), loadSessions()]);
    results.forEach((r, i) => { if (r.status === 'rejected') console.warn(['models', 'files', 'sessions'][i] + ' failed to load', r.reason); });
    if (results[1].status === 'rejected') $('tree').innerHTML = `<li class="hint" style="cursor:default">⚠ ${escapeHtml(results[1].reason.message)}</li>`;
    // resume where you left off: `-c` / `-s <id>`, else the last session used in this directory, else the newest
    let last = null;
    try { last = localStorage.getItem('lastSession:' + state.workDir); } catch { /* storage blocked: skip */ }
    const pick = st.startup.sessionId || (state.sessions.find((x) => x.id === last) || state.sessions[0] || {}).id;
    if (pick) { try { await openSession(pick); return; } catch (e) { console.warn('could not reopen the last session', e); } }
    newSession();
  } catch (err) {
    console.error('startup failed', err);
    showFatal('Could not start the studio page', err, () => init());
  }
}
init();

// anything that slips through shows up in the status line (and the console) instead of failing silently
window.addEventListener('unhandledrejection', (e) => { console.error('unhandled rejection', e.reason); setStatus('error: ' + String((e.reason && e.reason.message) || e.reason).slice(0, 80), 'err'); e.preventDefault(); });
window.addEventListener('error', (e) => { console.error('page error', e.error || e.message); });

// coming back to the tab (e.g. after viewing the file server in another tab): re-attach to the running agent
document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.streaming && state.sessionId) resumeIfRunning(); });
window.addEventListener('pageshow', () => { if (!state.streaming && state.sessionId) resumeIfRunning(); });

/* ================= agent-forge platform panel ================= */

function pfNote(text, cls = 'note') {
  const el = addMessage('note', text);
  el.className = cls;
  return el;
}
function pfError(message) { return pfNote('✖ ' + message, 'note err'); }

/* ---------- Auto-Forge ---------- */

const AF_STEP_IDS = ['idea', 'script', 'voice', 'footage', 'render', 'thumbnail', 'upload'];

function afShowPanel(idea, steps) {
  const ids = Array.isArray(steps) && steps.length ? steps.map((x) => String(x.id)) : AF_STEP_IDS;
  const panel = $('autoforgePanel');
  panel.hidden = false;
  $('autoforgeIdea').textContent = idea ? '· ' + idea : '';
  const ol = $('autoforgeSteps');
  ol.innerHTML = '';
  ids.forEach((id, i) => {
    const li = document.createElement('li');
    li.className = 'af-step';
    li.dataset.id = id;
    li.innerHTML = `<span class="af-dot"></span><span class="af-num">${Number(i + 1)}/${Number(ids.length)}</span><span class="af-label"></span><span class="af-detail"></span><progress class="af-bar" max="1" value="0" hidden></progress>`;
    ol.appendChild(li);
  });
}

function afSetStep(step, id, status, detail) {
  const li = $('autoforgeSteps').querySelector(`.af-step[data-id="${id}"]`);
  if (!li) return;
  li.className = 'af-step ' + (status || '');
  const d = li.querySelector('.af-detail');
  if (detail != null) d.textContent = detail;
  const bar = li.querySelector('.af-bar');
  if (bar) bar.hidden = true;                      // done / skipped / error: the bar has served its purpose
}

function afHandle(ev) {
  if (ev.id === 'start') { afShowPanel(ev.idea, ev.steps); setStatus('auto-forge: starting…', 'busy'); if (ev.storyboard) pfNote('🎞 Live storyboard: ' + ev.storyboard); return; }
  if (ev.id === 'done') {
    setStatus(ev.projectId ? 'editor: project ready' : ev.uploaded ? 'auto-forge: uploaded ✓' : 'auto-forge: finished', ev.uploaded || ev.projectId ? 'ok' : '');
    return;
  }
  if (ev.id === 'cleanup') { if (ev.detail) { setStatus('auto-forge: ' + ev.detail, ev.status === 'done' ? 'ok' : ''); pfNote('🧹 ' + ev.detail); } return; }
  if (ev.status === 'progress') {
    const li = $('autoforgeSteps').querySelector(`.af-step[data-id="${ev.id}"]`);
    if (!li) return;
    li.classList.add('running');
    const pct = Math.round(Math.max(0, Math.min(1, Number(ev.progress) || 0)) * 100);
    const text = [ev.stage, ev.detail].filter(Boolean).join(' · ');
    li.querySelector('.af-detail').textContent = `${pct}%${text ? ' — ' + text : ''}`;
    const bar = li.querySelector('.af-bar');
    if (bar) { bar.hidden = false; bar.value = pct / 100; }
    setStatus(`auto-forge: ${ev.label} ${pct}%`, 'busy');
    return;
  }
  if (ev.status === 'start') {
    const li = $('autoforgeSteps').querySelector(`.af-step[data-id="${ev.id}"]`);
    if (li) { li.querySelector('.af-label').textContent = `Step ${ev.step}/${ev.total}: ${ev.label}`; }
    setStatus(`auto-forge: ${ev.label}…`, 'busy');
    return;
  }
  afSetStep(ev.step, ev.id, ev.status, ev.detail || (ev.status === 'error' ? 'Error: ' + (ev.error || 'failed') : ''));
  // the pipeline laid its output out as an Editor project: open it so the person and the agent can finish it together
  if (ev.projectId && ev.status === 'done' && window.editorStudio) window.editorStudio.open(ev.projectId);
  if (ev.status === 'error') setStatus(`auto-forge: error in step ${ev.step} (${ev.label})`, 'err');
  else if (ev.status === 'skipped') pfNote(`⚠ Auto-Forge step ${ev.step} (${ev.label}) used a placeholder`);
}

async function consumeAutoForge(res) {
  const cards = new Map();
  let finished = false;
  const handle = (event, data) => {
    switch (event) {
      case 'autoforge': afHandle(data); break;
      case 'timeline': tlHandle(data); break;
      case 'token': {
        let el = document.getElementById('afStream');
        if (!el) { el = pfNote(''); el.id = 'afStream'; el.classList.add('af-stream'); }
        el.textContent = (el.textContent + (data.text || '')).slice(-4000);
        break;
      }
      case 'question': cards.set(data.id, addQuestionCard(data)); break;
      case 'permission_request': cards.set(data.id, addPermissionCard(data)); break;
      case 'tool_call': pfNote(`◇ ${data.name}`); break;
      case 'warning': pfNote('⚠ ' + (data.message || '')); break;
      case 'error': pfError(data.message || 'unknown error'); setStatus('auto-forge: error', 'err'); break;
      case 'done': finished = true; break;
      default: break;
    }
  };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let dataLine = '';
      let curEvent = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event: ')) curEvent = line.slice(7).trim();
        else if (line.startsWith('data: ')) dataLine += line.slice(6);
      }
      if (!dataLine) continue;
      let data = null;
      try { data = JSON.parse(dataLine); } catch { continue; }
      try { handle(curEvent, data); } catch (e) { console.error('could not show autoforge event', curEvent, e); }
    }
  }
  return finished;
}

/* ---------- Auto-Forge timeline editor ----------
 * With "review" on, Auto-Forge plans the cuts and waits here. The person edits them in this panel and/or
 * asks the chat agent (timeline_get / timeline_edit) — both change the same server-side timeline, which
 * streams back as `timeline` events. Every edit names the revision it was made on; a stale edit is
 * rejected with the latest timeline, so neither side overwrites the other. Only the Render button starts
 * the render. */

const tlState = { tl: null };
const TL_VIDEO = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;

function tlFmt(sec) { const n = Number(sec) || 0; return n >= 60 ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')}` : `${n.toFixed(1)}s`; }
function tlBase(file) { return String(file || '').split('/').pop(); }
function tlThumbUrl(cut) {
  const at = Math.max(0, Number(cut.start) || 0);
  return `/api/autoforge/frame?file=${encodeURIComponent(cut.file || '')}&at=${encodeURIComponent(at.toFixed(3))}&w=320`;
}

async function tlRequest(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

async function tlSend(ops) {
  if (!tlState.tl) return;
  try {
    const { res, data } = await tlRequest('/api/autoforge/timeline', { baseRevision: tlState.tl.revision, ops });
    if (data.timeline) { tlState.tl = data.timeline; tlRender(); }
    if (!res.ok) pfNote(`⚠ timeline: ${data.error || 'HTTP ' + res.status}${res.status === 409 ? ' — showing the latest version' : ''}`);
  } catch (e) { pfError('timeline: ' + e.message); }
}

async function tlDecide(action) {
  if (!tlState.tl) return;
  try {
    const { res, data } = await tlRequest('/api/autoforge/timeline/decide', { action, baseRevision: tlState.tl.revision });
    if (data.timeline) { tlState.tl = data.timeline; tlRender(); }
    if (!res.ok) pfNote(`⚠ ${data.error || 'HTTP ' + res.status}`);
  } catch (e) { pfError('timeline: ' + e.message); }
}

function tlPending() {
  const box = $('autoforgeTimeline');
  if (!box) return;
  box.hidden = false;
  box.innerHTML = '<div class="af-tl-head"><b>Timeline</b> <span class="af-tl-sum">planning cuts…</span></div><div class="hint-line">Cuts and thumbnails appear after the footage step.</div>';
}

function tlHandle(ev) {
  const box = $('autoforgeTimeline');
  if (!box) return;
  if (ev.state === 'closed') {
    tlState.tl = null;
    box.hidden = true;
    box.innerHTML = '';
    state.afGate = false;
    if (state.afRun && !state.streaming) { state.streaming = true; state.afHoldsStreaming = true; applyComposerLock(); }
    return;
  }
  const tl = ev.timeline;
  if (!tl) return;
  if (tlState.tl && tl.revision <= tlState.tl.revision) return;      // we already show this (our own edit echoed back)
  $('autoforgePanel').hidden = false;
  const first = !tlState.tl;
  tlState.tl = tl;
  tlRender();
  if (first) {
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setStatus('auto-forge: waiting for your timeline review', 'busy');
    // free the composer so the person can talk to the agent while reviewing; the run itself keeps waiting
    state.afGate = true;
    if (state.afHoldsStreaming) { state.streaming = false; state.afHoldsStreaming = false; applyComposerLock(); }
  }
}

function tlRender() {
  const box = $('autoforgeTimeline');
  const tl = tlState.tl;
  if (!box || !tl) return;
  box.hidden = false;
  const delta = tl.delta;
  const sum = tl.total
    ? `${tlFmt(tl.duration)} of ${tlFmt(tl.total)} voiceover` + (delta < -0.05 ? ` — ${tlFmt(-delta)} short (the last clip is stretched)` : delta > 0.05 ? ` — ${tlFmt(delta)} over (the end is trimmed)` : ' ✓')
    : tlFmt(tl.duration);
  const cutsHtml = tl.cuts.map((c, i) => {
    const src = `/api/download?path=${encodeURIComponent(c.file)}#t=${encodeURIComponent(c.start)},${encodeURIComponent((c.start + c.dur).toFixed(3))}`;
    return `<li class="af-cut" data-id="${escapeHtml(c.id)}">
      <video muted playsinline controls preload="none" poster="${escapeHtml(tlThumbUrl(c))}" src="${escapeHtml(src)}"></video>
      <div class="af-cut-body">
        <div class="af-cut-name">${i + 1} · ${escapeHtml(tlBase(c.file))} <span class="af-cut-at">@${tlFmt(c.at)}</span></div>
        <div class="af-cut-fields">
          <label>start <input type="number" step="0.1" min="0" data-f="start" value="${c.start}"></label>
          <label>length <input type="number" step="0.1" min="0.2" data-f="dur" value="${c.dur}"></label>
        </div>
        <div class="af-cut-btns">
          <button type="button" class="btn small ghost" data-a="up" title="Move earlier"${i === 0 ? ' disabled' : ''}>▲</button>
          <button type="button" class="btn small ghost" data-a="down" title="Move later"${i === tl.cuts.length - 1 ? ' disabled' : ''}>▼</button>
          <button type="button" class="btn small ghost" data-a="split" title="Split in half">✂</button>
          <button type="button" class="btn small ghost" data-a="replace" title="Use another clip">⇄</button>
          <button type="button" class="btn small ghost" data-a="remove" title="Remove"${tl.cuts.length === 1 ? ' disabled' : ''}>✕</button>
        </div>
      </div></li>`;
  }).join('');
  const musicHtml = tl.music
    ? `<label>🎵 ${escapeHtml(tlBase(tl.music.file))} <input type="range" min="0" max="1" step="0.01" value="${tl.music.volume}" data-m="volume" title="Music volume"></label>
       <label><input type="checkbox" data-m="duck"${tl.music.duck ? ' checked' : ''}> duck under voice</label>
       <button type="button" class="btn small ghost" data-m="off">No music</button>`
    : `<span class="hint-line">No background music.</span>`;
  const libHtml = (tl.library || []).filter((f) => TL_VIDEO.test(f)).map((f) => `<option value="${escapeHtml(f)}"></option>`).join('');
  box.innerHTML = `
    <div class="af-tl-head"><b>Timeline</b> <span class="af-tl-sum">${escapeHtml(sum)}</span> <span class="af-tl-rev">rev ${Number(tl.revision)}</span></div>
    ${(tl.warnings || []).length ? `<div class="af-tl-warn">${tl.warnings.map((w) => escapeHtml(w)).join(' · ')}</div>` : ''}
    <ol class="af-cuts">${cutsHtml}</ol>
    <div class="af-tl-music">${musicHtml}</div>
    <div class="af-tl-add">
      <input id="afAddFile" list="afLibrary" placeholder="workspace path of a clip to add" autocomplete="off">
      <input id="afAddDur" type="number" step="0.5" min="0.2" value="4" title="length in seconds">
      <button type="button" class="btn small" data-a="add">＋ Add clip</button>
      <datalist id="afLibrary">${libHtml}</datalist>
    </div>
    <div class="af-tl-actions">
      <button type="button" class="btn primary" data-a="render">▶ Render this timeline</button>
      <button type="button" class="btn ghost" data-a="cancel">Cancel</button>
    </div>
    <div class="hint-line">You can also tell the agent in the chat — e.g. “make clip 2 shorter, swap clip 3” — and it edits this same timeline live.</div>`;
}

function tlInit() {
  const box = $('autoforgeTimeline');
  if (!box || box.dataset.bound) return;
  box.dataset.bound = '1';
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !tlState.tl) return;
    const li = btn.closest('.af-cut');
    const id = li && li.dataset.id;
    const cut = id && tlState.tl.cuts.find((c) => c.id === id);
    const a = btn.dataset.a;
    if (btn.dataset.m === 'off') return tlSend([{ op: 'settings', music: null }]);
    if (a === 'render') return tlDecide('render');
    if (a === 'cancel') return tlDecide('cancel');
    if (a === 'add') {
      const file = ($('afAddFile').value || '').trim();
      if (!file) { $('afAddFile').focus(); return; }
      return tlSend([{ op: 'insert', file, dur: Number($('afAddDur').value) || 4 }]);
    }
    if (!cut) return;
    const pos = tlState.tl.cuts.indexOf(cut);
    if (a === 'up') return tlSend([{ op: 'move', id, to: pos - 1 }]);
    if (a === 'down') return tlSend([{ op: 'move', id, to: pos + 1 }]);
    if (a === 'remove') return tlSend([{ op: 'remove', id }]);
    if (a === 'split') return tlSend([{ op: 'split', id, at: Math.round(cut.dur / 2 * 10) / 10 }]);
    if (a === 'replace') {
      const file = window.prompt('Workspace path of the clip to use instead:', (tlState.tl.library || []).find((f) => f !== cut.file) || '');
      if (file && file.trim()) tlSend([{ op: 'replace', id, file: file.trim() }]);
    }
  });
  box.addEventListener('change', (e) => {
    const el = e.target;
    if (!tlState.tl) return;
    if (el.dataset.f) {
      const id = el.closest('.af-cut').dataset.id;
      return tlSend([{ op: 'trim', id, [el.dataset.f]: Number(el.value) }]);
    }
    if (el.dataset.m === 'volume') return tlSend([{ op: 'settings', musicVolume: Number(el.value) }]);
    if (el.dataset.m === 'duck') return tlSend([{ op: 'settings', duckMusic: el.checked }]);
  });
}

async function startAutoForge(idea, { review = false, toEditor = false } = {}) {
  if (state.streaming) { pfNote('⚠ a run is already in progress'); return; }
  state.streaming = true;
  state.afRun = true;
  state.afHoldsStreaming = true;
  const ac = new AbortController();
  state.abortController = ac;
  tlInit();
  if (review) tlPending();
  $('send').textContent = 'Stop';
  let finished = false;
  try {
    // "studio: <idea>" runs the scene-planned studio flow (research → proposal → script → scene_plan → assets → edit → compose)
    const studioRun = /^\s*studio:\s*/i.test(idea);
    const res = await fetch(studioRun ? '/api/workflow/studio' : '/api/workflow/autoforge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({ idea: studioRun ? idea.replace(/^\s*studio:\s*/i, '') : idea, review, toEditor, model: ($('model') && $('model').value) || state.model }),
    });
    if (!res.ok || !res.body) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch { /* keep status */ }
      throw new Error(msg);
    }
    finished = await consumeAutoForge(res);
  } catch (err) {
    if (err.name === 'AbortError') { pfNote('■ Auto-Forge stopped.'); setStatus('auto-forge stopped', ''); }
    else { pfError(err.message); setStatus('auto-forge: error', 'err'); }
    finished = true;
  } finally {
    // the chat may have started its own stream while the timeline was open: only release what we hold
    if (state.afHoldsStreaming) state.streaming = false;
    state.afHoldsStreaming = false;
    state.afRun = false;
    state.afGate = false;
    if (state.abortController === ac) state.abortController = null;
    tlState.tl = null;
    if ($('autoforgeTimeline')) { $('autoforgeTimeline').hidden = true; $('autoforgeTimeline').innerHTML = ''; }
    applyComposerLock();
  }
  if (finished) loadTree().catch(() => {});
}

/* ---------- platform credentials ---------- */

function pfStatus(id, text, cls = '') {
  const el = $(id);
  if (el) { el.textContent = text; el.className = 'hint-line yt-creds-status' + (cls ? ' ' + cls : ''); }
}

function pfFillCredentials() {
  const c = state.config || {};
  const fill = (prefix, data) => {
    const id = $(prefix + 'ClientId');
    const secret = $(prefix + 'ClientSecret');
    if (id && data) id.value = data.clientId || '';
    if (secret && data) secret.value = data.clientSecretMasked || '';
  };
  fill('yt', c.youtube);
  fill('ig', c.instagram);
  fill('fb', c.facebook);
  fill('g', c.google);
  const ghToken = $('ghToken');
  if (ghToken && c.github) ghToken.value = c.github.tokenMasked || '';
}

async function pfRefreshStatuses() {
  const statuses = [
    ['youtube', 'ytAuthStatus'], ['instagram', 'igAuthStatus'], ['facebook', 'fbAuthStatus'], ['google', 'gAuthStatus'],
    ['github', 'ghAuthStatus'],
  ];
  await Promise.all(statuses.map(async ([id, elId]) => {
    try {
      const s = await api(`/api/${encodeURIComponent(id)}/status`);
      if (s.hasToken) {
        const extra = s.username ? ` (@${s.username})` : s.email ? ` (${s.email})` : s.accountName ? ` (${s.accountName})` : s.pages && s.pages.length ? ` (${s.pages.length} page${s.pages.length === 1 ? '' : 's'})` : '';
        pfStatus(elId, '✓ connected' + extra, 'ok');
      } else if (s.hasCredentials) pfStatus(elId, 'keys saved — press Connect', '');
      else pfStatus(elId, 'not configured', '');
    } catch (e) { pfStatus(elId, 'status unavailable: ' + e.message, 'bad'); }
  }));
}

async function pfSaveKeys(prefix, id) {
  const clientId = $(prefix + 'ClientId').value.trim();
  const clientSecret = $(prefix + 'ClientSecret').value.trim();
  if (!clientId || !clientSecret) { pfStatus(id, 'both Client ID and Client Secret are required', 'bad'); return false; }
  try {
    state.config = await api(`/api/${encodeURIComponent(prefix === 'yt' ? 'youtube' : prefix === 'ig' ? 'instagram' : prefix === 'fb' ? 'facebook' : 'google')}/credentials`, { method: 'POST', body: JSON.stringify({ clientId, clientSecret }) });
    pfStatus(id, '✓ keys saved — press Connect', 'ok');
    return true;
  } catch (e) { pfStatus(id, 'save failed: ' + e.message, 'bad'); return false; }
}

async function pfSaveGhToken() {
  const token = $('ghToken').value.trim();
  if (!token) { pfStatus('ghAuthStatus', 'a personal access token is required', 'bad'); return; }
  try {
    state.config = await api('/api/github/credentials', { method: 'POST', body: JSON.stringify({ token }) });
    pfStatus('ghAuthStatus', '✓ token saved', 'ok');
    pfFillCredentials();
  } catch (e) { pfStatus('ghAuthStatus', 'save failed: ' + e.message, 'bad'); }
}

async function pfConnect(prefix, statusId, buttonId) {
  const platform = prefix === 'yt' ? 'youtube' : prefix === 'ig' ? 'instagram' : prefix === 'fb' ? 'facebook' : 'google';
  const btn = $(buttonId);
  if (btn) btn.disabled = true;
  pfStatus(statusId, 'opening the consent screen…', 'busy');
  try {
    const r = await api(`/api/${encodeURIComponent(platform)}/connect`, { method: 'POST', body: '{}' });
    window.open(r.url, '_blank', 'noopener');
    pfStatus(statusId, 'approve access in the opened tab — this panel updates automatically…', 'busy');
    let tries = 0;
    const poll = setInterval(async () => {
      tries++;
      try {
        const s = await api(`/api/${encodeURIComponent(platform)}/status`);
        if (s.hasToken) {
          clearInterval(poll);
          pfStatus(statusId, '✓ connected', 'ok');
        }
      } catch { /* keep polling */ }
      if (tries >= 25) { clearInterval(poll); pfStatus(statusId, 'not connected yet — finish the consent screen', 'bad'); }
    }, 3000);
  } catch (e) { pfStatus(statusId, 'connect failed: ' + e.message, 'bad'); }
  finally { if (btn) btn.disabled = false; }
}

function pfOpenPlatforms() {
  pfFillCredentials();
  pfRefreshStatuses().catch(() => {});
  const dlg = $('platformsDlg');
  if (!dlg.open) dlg.showModal();
}

async function pfLaunchBrowser() {
  const btn = $('launchBrowser');
  const status = $('launchBrowserStatus');
  btn.disabled = true;
  status.textContent = 'launching browser…';
  try {
    const r = await api('/api/browser/open', { method: 'POST', body: '{}' });
    status.textContent = r && r.ok ? '✓ automation window is open — the agent can see and click it' : 'could not open: ' + ((r && r.error) || 'unknown error');
  } catch (e) { status.textContent = 'could not open: ' + e.message; }
  finally { btn.disabled = false; }
}

/* ---------- GitHub skill hub ---------- */

function skillChips(skills) {
  return skills && skills.length
    ? skills.map((s) => `<span class="tchip" title="${escapeHtml(s.description || '')}"><b>${escapeHtml(s.name)}</b></span>`).join('')
    : '<span class="hint-line">none</span>';
}
function skillHubStatus(text, cls = '') {
  const el = $('skillHubStatus');
  if (el) { el.textContent = text; el.className = 'hint-line' + (cls ? ' ' + cls : ''); }
}
function skillRepoHtml(r) {
  return `<div class="skill-row"><div class="skill-row-main"><b>${escapeHtml(r.fullName || r.repo || '')}</b>` +
    `${r.stars != null ? ` <span class="skill-stars">★ ${Number(r.stars).toLocaleString()}</span>` : ''}` +
    `<div class="skill-desc">${escapeHtml(r.description || '')}</div></div>` +
    `<button class="btn small ghost" type="button" data-skill-action="browse" data-source="${escapeHtml(r.fullName || r.url || '')}">Browse</button></div>`;
}
function skillItemHtml(s, source) {
  const installed = (state.installedSkills || []).some((i) => i.id === s.id);
  return `<div class="skill-row"><div class="skill-row-main"><b>${escapeHtml(s.name || s.id)}</b> <span class="skill-id">${escapeHtml(s.id)}</span>` +
    `<div class="skill-desc">${escapeHtml(s.description || s.path || '')}</div></div>` +
    (installed
      ? `<button class="btn small ghost" type="button" data-skill-action="remove" data-id="${escapeHtml(s.id)}">Remove</button>`
      : `<button class="btn small primary" type="button" data-skill-action="install" data-source="${escapeHtml(source)}" data-path="${escapeHtml(s.path || '')}" data-id="${escapeHtml(s.id)}">Install</button>`) +
    '</div>';
}
function formatSkillBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(1) + ' MB';
}
function clearSkillPreview() { const el = $('skillPreview'); if (el) el.innerHTML = ''; }
async function searchGitHubSkills() {
  const q = $('skillQuery').value.trim();
  skillHubStatus(q ? `Searching GitHub for “${q}”…` : 'Loading featured skill repositories…', 'busy');
  const res = await api('/api/skills/discover?q=' + encodeURIComponent(q) + '&limit=12');
  state.installedSkills = res.installed || state.installedSkills || [];
  if (!res.ok) { skillHubStatus(res.error || 'search failed', 'bad'); return; }
  const repos = res.repos || [];
  $('skillResults').innerHTML = repos.length ? repos.map(skillRepoHtml).join('') : '<div class="hint-line">No repositories found. Try another search.</div>';
  skillHubStatus(`${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'} — pick one to browse its skills.`, 'ok');
}
async function browseSkillRepo(source) {
  if (!source) return;
  skillHubStatus(`Reading ${source}…`, 'busy');
  const res = await api('/api/skills/repo?source=' + encodeURIComponent(source));
  if (!res.ok) { skillHubStatus(res.error || 'could not read repository', 'bad'); return; }
  const skills = res.skills || [];
  $('skillResults').innerHTML =
    `<div class="skill-repo-head"><b>${escapeHtml(res.repo || source)}</b> <span class="skill-id">@ ${escapeHtml(res.ref || '')}</span>` +
    (skills.length > 1 ? `<button class="btn small ghost" type="button" data-skill-action="install-all" data-source="${escapeHtml(source)}">Install all</button>` : '') +
    '</div>' + (skills.length ? skills.map((s) => skillItemHtml(s, source)).join('') : '<div class="hint-line">No SKILL.md files found.</div>');
  skillHubStatus(`${skills.length} skill${skills.length === 1 ? '' : 's'} found.`, 'ok');
}
function showSkillPreview(res, source, path, id, all) {
  const el = $('skillPreview');
  if (!el) return;
  const files = res.files || [];
  const flags = res.flags || [];
  const fileRowsHtml = files.map((f) => `<div class="skill-prev-file"><code>${escapeHtml(f.repoPath || f.path)}</code><span>${escapeHtml(formatSkillBytes(f.size))}</span></div>`).join('');
  const filesHtml = fileRowsHtml || '<div class="hint-line">none</div>';
  const flagRowsHtml = flags.length
    ? flags.map((f) => `<div class="skill-flag">⚠ <b>${escapeHtml(f.file)}</b> — ${escapeHtml(f.label || f.rule)}${f.excerpt ? `<div class="skill-flag-excerpt">${escapeHtml(f.excerpt)}</div>` : ''}</div>`).join('')
    : '<div class="hint-line">No warning flags.</div>';
  el.innerHTML = `<div class="skill-review">` +
    `<div class="skill-review-head"><b>Review before installing</b> <span class="skill-id">${escapeHtml(res.repo)} @ ${escapeHtml(String(res.sha || '').slice(0, 12))}</span></div>` +
    `<div class="hint-line">Nothing has been written yet. Check the files, flags and full SKILL.md, then confirm this exact commit.</div>` +
    `<div class="tsection"><h4>Files (${Number(files.length)})</h4>${filesHtml}</div>` +
    `<div class="tsection"><h4>Warning flags (${Number(flags.length)})</h4>${flagRowsHtml}</div>` +
    `<div class="tsection"><h4>SKILL.md</h4><pre class="skill-md">${escapeHtml(res.skillMd || '')}</pre></div>` +
    `<div class="skillhub-row"><button class="btn small primary" type="button" data-skill-action="confirm" ` +
      `data-token="${escapeHtml(res.previewToken || '')}" data-sha="${escapeHtml(res.sha || '')}" ` +
      `data-source="${escapeHtml(source || '')}" data-path="${escapeHtml(path || '')}" data-id="${escapeHtml(id || '')}" data-all="${all ? '1' : ''}">Confirm install</button>` +
      `<button class="btn small ghost" type="button" data-skill-action="cancel-preview">Cancel</button></div></div>`;
  el.scrollIntoView({ block: 'nearest' });
}
async function installGitHubSkill(source, path, id, all) {
  if (!source) { skillHubStatus('Enter a GitHub source first.', 'bad'); return; }
  clearSkillPreview();
  skillHubStatus(`Preparing a review for ${path || id || source}…`, 'busy');
  const res = await api('/api/skills/install/preview', { method: 'POST', body: JSON.stringify({ source, path, id, all: !!all }) });
  if (res.needsSelection) {
    $('skillResults').innerHTML = (res.skills || []).map((s) => skillItemHtml(s, source)).join('');
    skillHubStatus(res.error || 'choose a skill', 'bad');
    return;
  }
  if (!res.ok) { skillHubStatus(res.error || 'preview failed', 'bad'); return; }
  showSkillPreview(res, source, path, id, all);
  const warn = (res.flags || []).length;
  skillHubStatus(`Review ready at commit ${String(res.sha || '').slice(0, 12)} — ${warn} warning flag${warn === 1 ? '' : 's'}. Confirm to install.`, warn ? '' : 'ok');
}
async function confirmGitHubSkill(btn) {
  const token = btn.dataset.token;
  const sha = btn.dataset.sha;
  const source = btn.dataset.source;
  if (!token || !sha) { skillHubStatus('this preview is incomplete — preview again', 'bad'); return; }
  btn.disabled = true;
  skillHubStatus(`Installing ${String(sha).slice(0, 12)}…`, 'busy');
  const res = await api('/api/skills/install/confirm', { method: 'POST', body: JSON.stringify({ source, sha, previewToken: token }) });
  if (!res.ok) { btn.disabled = false; skillHubStatus(res.error || 'install failed', 'bad'); return; }
  state.installedSkills = res.installed || [];
  skillHubStatus(`✓ Installed ${(res.installed || []).map((s) => s.name || s.id).join(', ')} at ${String(sha).slice(0, 12)}`, 'ok');
  $('skillSource').value = '';
  clearSkillPreview();
  if ($('installedSkillsList')) $('installedSkillsList').innerHTML = skillChips(res.skills || []);
  if (btn.dataset.all === '1') browseSkillRepo(source).catch(() => {});
}
async function uninstallGitHubSkill(id) {
  if (!confirm(`Remove skill "${id}"?`)) return;
  const res = await api('/api/skills/uninstall', { method: 'POST', body: JSON.stringify({ id }) });
  if (!res.ok) { skillHubStatus(res.error || 'remove failed', 'bad'); return; }
  state.installedSkills = res.installed || [];
  skillHubStatus(`Removed ${id}`, 'ok');
  if ($('installedSkillsList')) $('installedSkillsList').innerHTML = skillChips(res.skills || []);
}

function wireSkillHub() {
  const btn = $('skillSearch');
  if (!btn) return;
  btn.addEventListener('click', () => searchGitHubSkills().catch((e) => skillHubStatus(e.message, 'bad')));
  $('skillQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchGitHubSkills().catch((err) => skillHubStatus(err.message, 'bad')); } });
  $('skillInstall').addEventListener('click', () => {
    const source = $('skillSource').value.trim();
    const m = /^(.*?)(?:\s+path:(\S+))?$/.exec(source);
    installGitHubSkill(source, m && m[2] ? m[2] : '', '', false).catch((e) => skillHubStatus(e.message, 'bad'));
  });
  $('skillSource').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('skillInstall').click(); } });
  $('skillResults').addEventListener('click', (e) => {
    const b = e.target.closest('[data-skill-action]');
    if (!b) return;
    const action = b.dataset.skillAction;
    if (action === 'browse') browseSkillRepo(b.dataset.source).catch((err) => skillHubStatus(err.message, 'bad'));
    else if (action === 'install') installGitHubSkill(b.dataset.source, b.dataset.path, b.dataset.id, false).catch((err) => skillHubStatus(err.message, 'bad'));
    else if (action === 'install-all') installGitHubSkill(b.dataset.source, '', '', true).catch((err) => skillHubStatus(err.message, 'bad'));
    else if (action === 'remove') uninstallGitHubSkill(b.dataset.id).catch((err) => skillHubStatus(err.message, 'bad'));
  });
  $('skillPreview').addEventListener('click', (e) => {
    const b = e.target.closest('[data-skill-action]');
    if (!b) return;
    if (b.dataset.skillAction === 'confirm') confirmGitHubSkill(b).catch((err) => skillHubStatus(err.message, 'bad'));
    else if (b.dataset.skillAction === 'cancel-preview') { clearSkillPreview(); skillHubStatus('Install cancelled.', ''); }
  });
}

function platformInit() {
  const platformsBtn = $('platformsBtn');
  if (platformsBtn) platformsBtn.addEventListener('click', pfOpenPlatforms);
  const close = $('platformsClose');
  if (close) close.addEventListener('click', () => $('platformsDlg').close());
  if ($('saveYtCreds')) $('saveYtCreds').addEventListener('click', () => pfSaveKeys('yt', 'ytAuthStatus'));
  if ($('saveIgCreds')) $('saveIgCreds').addEventListener('click', () => pfSaveKeys('ig', 'igAuthStatus'));
  if ($('saveFbCreds')) $('saveFbCreds').addEventListener('click', () => pfSaveKeys('fb', 'fbAuthStatus'));
  if ($('saveGCreds')) $('saveGCreds').addEventListener('click', () => pfSaveKeys('g', 'gAuthStatus'));
  if ($('saveGhCreds')) $('saveGhCreds').addEventListener('click', () => pfSaveGhToken());
  if ($('connectAgent')) $('connectAgent').addEventListener('click', () => pfConnect('yt', 'ytAuthStatus', 'connectAgent'));
  if ($('connectIgAgent')) $('connectIgAgent').addEventListener('click', () => pfConnect('ig', 'igAuthStatus', 'connectIgAgent'));
  if ($('connectFbAgent')) $('connectFbAgent').addEventListener('click', () => pfConnect('fb', 'fbAuthStatus', 'connectFbAgent'));
  if ($('connectGAgent')) $('connectGAgent').addEventListener('click', () => pfConnect('g', 'gAuthStatus', 'connectGAgent'));
  if ($('launchBrowser')) $('launchBrowser').addEventListener('click', pfLaunchBrowser);

  if ($('autoforgeClose')) $('autoforgeClose').addEventListener('click', () => { $('autoforgePanel').hidden = true; });
  if ($('openYtStudio')) $('openYtStudio').addEventListener('click', pfOpenPlatforms);

  wireSkillHub();
  // load the saved platform credentials once config is available
  const waitForConfig = () => {
    if (state.config && Object.keys(state.config).length) { pfFillCredentials(); pfRefreshStatuses().catch(() => {}); }
    else setTimeout(waitForConfig, 500);
  };
  waitForConfig();
}

platformInit();
