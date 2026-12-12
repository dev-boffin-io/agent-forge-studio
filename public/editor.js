'use strict';

/* Multi-layer project editor. The browser and the chat agent both edit the same revisioned
 * project through /api/projects, so every local change is sent as operations and re-rendered from
 * the server's snapshot. Playback uses a small proxy plus WebAudio for a low-memory preview. */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const round = (n) => Math.round(Number(n) * 1000) / 1000;
  const base = (file) => String(file || '').split('/').pop();
  const VIDEO_EXT = /\.(mp4|webm|mov|mkv|m4v|avi|ogv)$/i;
  const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i;
  const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
  const LABEL_W = 132;
  const MIN_DUR = 0.05;
  const TEXT_ANIMATIONS = ['pop', 'slideUp', 'slideSide', 'wordPop', 'typewriter', 'wipe', 'zoomBlur', 'stamp', 'bounce', 'caption'];

  const S = {
    projects: [], project: null,
    pps: 60, currentTime: 0, playing: false,
    selected: null, assetsMode: 'project', projectAssets: [], libraryAssets: [],
    history: [], activity: [], tab: 'props',
    es: null, snap: true, proxyCache: new Map(), pendingProxy: new Set(),
    imgCache: new Map(), audio: new Map(), videoKey: '', videoClipId: null,
    raf: 0, lastTick: 0, propsSig: '', loaded: false, loadingProject: false,
    chatSession: null, chatMessages: [], chatStreaming: false, chatRenderQueued: false,
    renders: [], renderJob: null, renderJobState: null, renderTimer: 0,
  };

  function edStatus(text, cls = '') {
    const el = $('editorTabStatus');
    if (!el) return;
    el.hidden = !text;
    el.className = 'status' + (cls ? ' ' + cls : '');
    el.textContent = text || '';
  }

  function activity(text, cls = '') {
    S.activity.unshift({ text, cls, at: Date.now() });
    if (S.activity.length > 100) S.activity.length = 100;
    renderActivity();
  }

  function fmtTime(sec) {
    const n = Math.max(0, Number(sec) || 0);
    const m = Math.floor(n / 60);
    const s = n - m * 60;
    return `${m}:${s.toFixed(1).padStart(4, '0')}`;
  }

  async function req(path, options = {}) {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.project = data.project || null;
      throw err;
    }
    return data;
  }

  const trackOf = (id) => (S.project && S.project.tracks.find((t) => t.id === id)) || null;
  const clipOf = (id) => (S.project && S.project.clips.find((c) => c.id === id)) || null;
  const clipDur = (clip) => Math.max(MIN_DUR, (Number(clip.out) - Number(clip.in)) / Math.max(0.1, Number(clip.speed) || 1));
  const projectDuration = () => {
    if (!S.project) return 0;
    let end = Number(S.project.duration) || 0;
    for (const c of S.project.clips) end = Math.max(end, Number(c.start) + clipDur(c));
    return round(end);
  };
  const projectAspect = () => {
    const aliases = { landscape: '16:9', horizontal: '16:9', youtube: '16:9', wide: '16:9', portrait: '9:16', vertical: '9:16', shorts: '9:16', reels: '9:16', tiktok: '9:16', square: '1:1' };
    let raw = String((S.project && S.project.settings && S.project.settings.aspect) || '').trim().toLowerCase();
    raw = aliases[raw] || raw.replace(/x|\//g, ':');
    const [aw, ah] = (raw === '9:16' ? [9, 16] : raw === '1:1' ? [1, 1] : raw === '4:5' ? [4, 5] : [16, 9]);
    return aw / ah;
  };
  const activeAt = (time, types = null) => {
    if (!S.project) return [];
    return S.project.clips.filter((c) => {
      const tr = trackOf(c.trackId);
      if (!tr || (types && !types.has(tr.type))) return false;
      return Number(c.start) <= time + 1e-4 && time < Number(c.start) + clipDur(c) - 1e-4;
    });
  };

  /* ---------------- view switch ---------------- */

  function showView(which) {
    const editor = which === 'editor';
    const wk = which === 'workers';
    $('agentView').hidden = editor || wk;
    $('editorView').hidden = !editor;
    if ($('workersView')) $('workersView').hidden = !wk;
    if ($('viewWorkersTab')) { $('viewWorkersTab').classList.toggle('active', wk); $('viewWorkersTab').setAttribute('aria-selected', String(wk)); }
    if (wk && window.AFS_workers) window.AFS_workers.open();
    $('viewAgentTab').classList.toggle('active', !editor && !wk);
    $('viewEditorTab').classList.toggle('active', editor);
    $('viewAgentTab').setAttribute('aria-selected', String(!editor && !wk));
    $('viewEditorTab').setAttribute('aria-selected', String(editor));
    document.body.classList.toggle('ed-page', editor);
    if (!editor) closeSheet();
    if (editor) {
      if (typeof closePanels === 'function') closePanels();
      if (!S.loaded) loadProjects().catch((e) => { edStatus(e.message, 'err'); activity(e.message, 'err'); });
    }
  }

  /* ---------------- projects ---------------- */

  async function loadProjects() {
    const data = await req('/api/projects');
    S.projects = data.projects || [];
    renderProjectPicker();
    S.loaded = true;
    const keep = S.project && S.projects.find((p) => p.id === S.project.id);
    if (keep) {
      if (keep.revision !== S.project.revision) await openProject(keep.id);
      return;
    }
    if (!S.project && S.projects.length) await openProject(S.projects[0].id);
    else if (!S.project) renderAll();
  }

  function renderProjectPicker() {
    const sel = $('edProject');
    if (!sel) return;
    sel.innerHTML = S.projects.length
      ? S.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} · rev ${esc(Number(p.revision) || 1)}</option>`).join('')
      : '<option value="">No projects yet</option>';
    if (S.project) sel.value = S.project.id;
  }

  async function openProject(id) {
    if (!id || S.loadingProject) return;
    S.loadingProject = true;
    try {
      stop();
      closeEvents();
      S.selected = null;
      const [p, hist] = await Promise.all([
        req('/api/projects/' + encodeURIComponent(id)),
        req('/api/projects/' + encodeURIComponent(id) + '/history?limit=120').catch(() => ({ history: [] })),
      ]);
      S.project = p.project;
      S.history = hist.history || [];
      S.currentTime = clamp(S.currentTime, 0, projectDuration());
      S.videoKey = '';
      S.videoClipId = null;
      stopRenderPoll();
      S.renderJob = null;
      S.renderJobState = null;
      S.renders = [];
      S.proxyCache.clear();
      S.pendingProxy.clear();
      for (const a of S.audio.values()) { try { a.el.pause(); } catch { /* ignore */ } }
      S.audio.clear();
      connectEvents(id);
      renderAll();
      renderProjectPicker();
      loadEditorChat().catch(() => {});
      await loadAssets();
      loadRenders().catch(() => {});
      activity(`opened ${S.project.name}`, 'ok');
      edStatus('ready', 'ok');
    } catch (e) {
      S.project = null;
      renderAll();
      edStatus(e.message, 'err');
      activity(e.message, 'err');
    } finally {
      S.loadingProject = false;
    }
  }

  function connectEvents(id) {
    const url = '/api/projects/' + encodeURIComponent(id) + '/events';
    const es = new EventSource(url);
    S.es = es;
    es.onmessage = (ev) => {
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }
      if (data.type === 'ready' && data.project) { adopt(data.project); return; }
      if (data.type === 'notice') { activity((data.kind === 'temp-cleaned' ? '🧹 ' : '⚠ ') + (data.message || data.kind), data.kind === 'temp-cleaned' ? 'ok' : 'err'); return; }
      if (data.type !== 'project' || !data.project || data.project.id !== id) return;
      adopt(data.project, data);
      if (data.author === 'agent' && ['ops', 'suggest', 'accept_suggestion'].includes(data.action)) {
        agentLive('🤖 agent edited the timeline', 4000);
        activity(`agent ${data.action === 'suggest' ? 'proposed' : data.action === 'accept_suggestion' ? 'accepted a suggestion' : describeOps(data.ops)}`, 'agent');
        loadHistory().catch(() => {});
      }
      if (data.action === 'create') loadProjects().catch(() => {});
    };
    es.onerror = () => { edStatus('reconnecting to project events…', 'busy'); };
  }

  function closeEvents() {
    if (S.es) { try { S.es.close(); } catch { /* already closed */ } S.es = null; }
  }

  function adopt(project, event = null) {
    if (!project || (S.project && project.id !== S.project.id)) return false;
    if (S.project && Number(project.revision) < Number(S.project.revision)) return false;
    const changed = !S.project || Number(project.revision) !== Number(S.project.revision);
    S.project = project;
    const listed = S.projects.find((p) => p.id === project.id);
    if (listed) {
      listed.name = project.name;
      listed.revision = project.revision;
      listed.updatedAt = project.updatedAt;
      listed.duration = project.duration;
      listed.clipCount = project.clips.length;
      listed.trackCount = project.tracks.length;
    }
    if (S.selected && !clipOf(S.selected)) S.selected = null;
    S.currentTime = clamp(S.currentTime, 0, projectDuration());
    renderProjectPicker();
    renderAll();
    if (changed && event && event.action && !['create'].includes(event.action)) {
      edStatus(`rev ${project.revision}`, 'ok');
    }
    return true;
  }

  function closeProject() {
    stop();
    closeEvents();
    S.project = null;
    S.selected = null;
    S.history = [];
    S.projectAssets = [];
    S.libraryAssets = [];
    S.currentTime = 0;
    S.chatSession = null;
    S.chatMessages = [];
    S.chatStreaming = false;
    stopRenderPoll();
    S.renderJob = null;
    S.renderJobState = null;
    S.renders = [];
    setRenderStatus('');
    chatHint('Open a project to chat with the editor agent.');
    renderAll();
    renderChat();
  }

  async function newProject() {
    const name = window.prompt('New project name:', 'Untitled project');
    if (!name || !name.trim()) return;
    // Optional topic: the agent then writes the script, downloads as much footage as it needs into a temporary
    // folder, places every sentence frame-aware on the timeline, and the folder is deleted after the final export.
    const topic = window.prompt('Video topic (optional) — the agent will write the script, download footage into a temporary folder and assemble the timeline. Leave empty for a blank project:', '');
    if (topic === null) return;
    if (topic.trim()) return startFromTopic(name.trim(), topic.trim());
    try {
      const data = await req('/api/projects', { method: 'POST', body: JSON.stringify({ name: name.trim() }) });
      S.projects.unshift(data.project);
      await openProject(data.project.id);
      activity(`created ${data.project.name}`, 'ok');
    } catch (e) {
      edStatus(e.message, 'err');
      activity(e.message, 'err');
    }
  }

  async function startFromTopic(name, topic) {
    try {
      const data = await req('/api/projects/start', { method: 'POST', body: JSON.stringify({ name, topic }) });
      S.projects.unshift(data.project);
      await openProject(data.project.id);
      activity(`created ${data.project.name} — the agent is assembling it`, 'ok');
      await sendEditorChat(data.kickoff);
    } catch (e) {
      edStatus(e.message, 'err');
      activity(e.message, 'err');
    }
  }

  async function applyOps(ops, label = '') {
    if (!S.project || !Array.isArray(ops) || !ops.length) return false;
    const id = S.project.id;
    const baseRevision = S.project.revision;
    try {
      const data = await req('/api/projects/' + encodeURIComponent(id) + '/ops', {
        method: 'POST', body: JSON.stringify({ baseRevision, ops, author: 'user' }),
      });
      adopt(data.project);
      await loadHistory();
      if (label) activity(label, 'ok');
      edStatus(`rev ${data.project.revision}`, 'ok');
      return true;
    } catch (e) {
      if (e.project) {
        adopt(e.project);
        await loadHistory().catch(() => {});
        activity('conflict — loaded the latest project', 'err');
        edStatus('revision conflict — showing latest', 'err');
      } else {
        activity(e.message, 'err');
        edStatus(e.message, 'err');
      }
      return false;
    }
  }

  function describeOps(ops) {
    if (!Array.isArray(ops) || !ops.length) return 'edit';
    const first = ops[0] || {};
    const name = String(first.op || 'edit').replace(/_/g, ' ');
    return ops.length > 1 ? `${name} (+${ops.length - 1})` : name;
  }

  /* ---------------- assets ---------------- */

  async function loadAssets() {
    if (!S.project) { S.projectAssets = []; S.libraryAssets = []; renderAssets(); return; }
    const id = encodeURIComponent(S.project.id);
    const [p, l] = await Promise.all([
      req('/api/projects/' + encodeURIComponent(id) + '/assets').catch(() => ({ assets: [] })),
      req('/api/assets').catch(() => ({ assets: [] })),
    ]);
    S.projectAssets = p.assets || [];
    S.libraryAssets = l.assets || [];
    renderAssets();
  }

  function assetKind(asset) {
    if (asset.kind) return asset.kind;
    if (VIDEO_EXT.test(asset.file || '')) return 'video';
    if (AUDIO_EXT.test(asset.file || '')) return 'audio';
    if (IMAGE_EXT.test(asset.file || '')) return 'image';
    return 'file';
  }

  function renderAssets() {
    const list = $('edAssetList');
    if (!list) return;
    const assets = S.assetsMode === 'library' ? S.libraryAssets : S.projectAssets;
    document.querySelectorAll('.ed-segbtn').forEach((b) => b.classList.toggle('active', b.dataset.assets === S.assetsMode));
    const count = $('edAssetCount');
    if (count) count.textContent = String(assets.length);
    if (!assets.length) {
      list.innerHTML = `<div class="ed-empty">${esc(S.assetsMode === 'library' ? 'No shared assets yet.' : 'No project assets yet.')} Import a workspace file below.</div>`;
      return;
    }
    list.innerHTML = assets.map((a) => {
      const kind = assetKind(a);
      const icon = kind === 'video' ? 'VID' : kind === 'audio' ? 'AUD' : kind === 'image' ? 'IMG' : 'FILE';
      return `<div class="ed-asset" data-file="${esc(a.file)}" title="${esc(a.file)}">
        <div class="ed-asset-thumb">${icon}</div>
        <div class="ed-asset-body">
          <div class="ed-asset-name">${esc(a.name || base(a.file))}</div>
          <div class="ed-asset-meta">${esc(kind)} · ${esc(formatBytes(a.size))}</div>
        </div>
        <button class="btn small" type="button" data-addasset="${esc(a.file)}" title="Add at the playhead">+ Add</button>
      </div>`;
    }).join('');
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  async function importAsset() {
    if (!S.project) { edStatus('open a project first', 'err'); return; }
    const source = $('edImportPath').value.trim();
    if (!source) { $('edImportPath').focus(); return; }
    const where = $('edImportWhere').value;
    const path = where === 'library'
      ? '/api/assets/import'
      : '/api/projects/' + encodeURIComponent(S.project.id) + '/assets/import';
    try {
      const data = await req(path, { method: 'POST', body: JSON.stringify({ source }) });
      $('edImportPath').value = '';
      await loadAssets();
      activity(`imported ${data.asset.name}`, 'ok');
      edStatus(`imported ${data.asset.name}`, 'ok');
    } catch (e) {
      edStatus(e.message, 'err');
      activity(e.message, 'err');
    }
  }

  function defaultTrackFor(kind) {
    if (!S.project) return null;
    const tracks = S.project.tracks;
    const pick = (types) => tracks.find((t) => types.includes(t.type));
    if (kind === 'audio') return pick(['music', 'voice']) || tracks[0];
    if (kind === 'image') return pick(['overlay', 'video']) || tracks[0];
    if (kind === 'video') return pick(['video', 'overlay']) || tracks[0];
    return pick(['video']) || tracks[0];
  }

  function probeDuration(file, kind) {
    if (kind === 'image' || kind === 'file') return Promise.resolve(5);
    return new Promise((resolve) => {
      const el = kind === 'audio' ? new Audio() : document.createElement('video');
      let done = false;
      const finish = (d) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { el.removeAttribute('src'); el.load && el.load(); } catch { /* ignore */ }
        resolve(clamp(Number(d) || 5, 0.2, 3600));
      };
      const timer = setTimeout(() => finish(5), 8000);
      el.preload = 'metadata';
      el.onloadedmetadata = () => finish(el.duration);
      el.onerror = () => finish(5);
      el.src = '/api/download?path=' + encodeURIComponent(file);
    });
  }

  async function addAsset(file) {
    if (!S.project) return;
    let asset = [...S.projectAssets, ...S.libraryAssets].find((a) => a.file === file);
    if (!asset) asset = { file, name: base(file), kind: assetKind({ file }) };
    const kind = assetKind(asset);
    const chosen = trackOf($('edAddTrack').value);
    const track = chosen || defaultTrackFor(kind);
    if (!track) { edStatus('no track available', 'err'); return; }
    edStatus('reading media…', 'busy');
    const duration = await probeDuration(asset.file, kind);
    const ok = await applyOps([{
      op: 'add_clip', trackId: track.id, start: round(S.currentTime), duration, file: asset.file,
      name: asset.name || base(asset.file), volume: track.type === 'music' ? 0.6 : 1,
    }], `added ${asset.name || base(asset.file)}`);
    if (ok) {
      const added = S.project.clips[S.project.clips.length - 1];
      if (added) selectClip(added.id);
    }
    edStatus(ok ? 'ready' : 'could not add the asset', ok ? 'ok' : 'err');
  }

  /* ---------------- project rendering ---------------- */

  function renderAll() {
    renderProjectPicker();
    renderTrackOptions();
    renderPreviewState();
    renderTracks();
    renderPlayhead();
    renderProps();
    renderHistory();
    renderActivity();
    renderRenders();
  }

  function renderPreviewState() {
    const empty = $('edPreviewEmpty');
    if (empty) {
      empty.hidden = !!S.project;
      if (!S.project) empty.innerHTML = '<b>No project open</b><span>Create a project or pick one above.</span>';
    }
    const mode = $('edMode');
    if (mode) {
      mode.textContent = S.project ? (S.project.settings.mode || 'direct') : 'direct';
      mode.title = 'Agent mode: direct applies edits, suggest adds ghost clips';
      mode.className = 'status' + (S.project && S.project.settings.mode === 'suggest' ? ' busy' : '');
    }
    const rev = $('edRev');
    if (rev) rev.textContent = S.project ? `rev ${S.project.revision}` : 'rev —';
    $('edVideo').hidden = !S.project;
    $('edOverlay').hidden = !S.project;
    if (!S.project) {
      try { $('edVideo').removeAttribute('src'); $('edVideo').load(); } catch { /* ignore */ }
    }
    const addText = $('edAddText');
    if (addText) addText.disabled = !S.project;
    const importBtn = $('edImportBtn');
    if (importBtn) importBtn.disabled = !S.project;
    const imp = $('edImportPath');
    if (imp) imp.disabled = !S.project;
  }

  function renderTrackOptions() {
    const sel = $('edAddTrack');
    if (!sel) return;
    const prev = sel.value;
    if (!S.project) { sel.innerHTML = '<option value="">No track</option>'; return; }
    sel.innerHTML = S.project.tracks.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (${esc(t.type)})</option>`).join('');
    if (S.project.tracks.some((t) => t.id === prev)) sel.value = prev;
    else {
      const def = defaultTrackFor('video');
      if (def) sel.value = def.id;
    }
  }

  function niceStep(pps) {
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
    return steps.find((s) => s * pps >= 74) || steps[steps.length - 1];
  }

  function timelineWidth() {
    const scroll = $('edTlScroll');
    const viewport = Math.max(320, (scroll && scroll.clientWidth ? scroll.clientWidth : 900) - LABEL_W);
    const duration = Math.max(projectDuration(), 10) + 2;
    return Math.max(viewport, Math.ceil(duration * S.pps));
  }

  function suggestionClips(suggestion, trackId) {
    const out = [];
    if (!suggestion || !suggestion.preview) return out;
    for (const clip of suggestion.preview.clips || []) {
      if (clip.trackId === trackId) out.push({ clip, removed: false });
    }
    for (const id of suggestion.preview.removed || []) {
      const old = clipOf(id);
      if (old && old.trackId === trackId) out.push({ clip: old, removed: true });
    }
    return out;
  }

  function suggestionHtml(trackId) {
    const suggestions = Array.isArray(S.project.suggestions) ? S.project.suggestions : [];
    return suggestions.map((suggestion) => suggestionClips(suggestion, trackId).map(({ clip, removed }) => {
      const dur = clipDur(clip);
      const left = Number(clip.start) * S.pps;
      const width = Math.max(4, dur * S.pps);
      const label = clip.name || (clip.type === 'text' ? clip.text : base(clip.file)) || clip.id;
      return `<div class="ed-clip ghost${removed ? ' remove' : ''}" data-suggestion="${esc(suggestion.id)}" data-type="${esc(clip.type)}" style="left:${left}px;width:${width}px" title="${esc(removed ? 'Suggested removal: ' : 'Suggested: ')}${esc(label)}">
        <span class="ed-clip-label">${removed ? '−' : '✦'} ${esc(String(label).slice(0, 70))}</span>
        <span class="ed-suggest-actions">
          <button type="button" data-suggest-accept="${esc(suggestion.id)}" title="Accept suggestion">✓</button>
          <button type="button" data-suggest-reject="${esc(suggestion.id)}" title="Reject suggestion">✕</button>
        </span>
      </div>`;
    }).join('')).join('');
  }

  function renderTracks() {
    const tracks = $('edTracks');
    const ruler = $('edRuler');
    if (!tracks || !ruler) return;
    if (!S.project) {
      tracks.innerHTML = '<div class="ed-empty" style="padding:12px">Create a project to start a timeline.</div>';
      ruler.innerHTML = '';
      $('edZoomLabel').textContent = '';
      return;
    }
    const laneW = timelineWidth();
    const content = $('edTlContent');
    if (content) content.style.width = (LABEL_W + laneW) + 'px';
    S.laneWidth = laneW;

    const step = niceStep(S.pps);
    const total = laneW / S.pps;
    let ticks = '';
    for (let t = 0; t <= total + step; t += step) {
      const x = t * S.pps;
      if (x > laneW + 2) break;
      ticks += `<span class="ed-tick" style="left:${x}px">${esc(fmtTime(t))}</span>`;
    }
    ruler.style.width = laneW + 'px';
    ruler.innerHTML = ticks;
    const zoom = $('edZoomLabel');
    if (zoom) zoom.textContent = `${Math.round(S.pps)} px/s`;

    tracks.innerHTML = S.project.tracks.map((t) => {
      const clips = S.project.clips.filter((c) => c.trackId === t.id).sort((a, b) => a.start - b.start);
      const clipHtml = clips.map((c) => {
        const dur = clipDur(c);
        const left = Number(c.start) * S.pps;
        const width = Math.max(4, dur * S.pps);
        const label = c.name || (c.type === 'text' ? c.text : base(c.file)) || c.id;
        return `<div class="ed-clip${S.selected === c.id ? ' selected' : ''}" data-id="${esc(c.id)}" data-type="${esc(c.type)}" style="left:${left}px;width:${width}px" title="${esc(label)}">
          <span class="ed-handle l" data-handle="l"></span>
          <span class="ed-clip-label">${esc(String(label).slice(0, 80))}</span>
          <span class="ed-handle r" data-handle="r"></span>
        </div>`;
      }).join('');
      return `<div class="ed-track-row${t.hidden ? ' hidden-track' : ''}" data-track="${esc(t.id)}" data-type="${esc(t.type)}">
        <div class="ed-track-label" title="${esc(t.name)} · ${esc(t.type)}">
          <span class="ed-tl-name">${esc(t.name)}</span>
          <span class="ed-track-btns">
            <button type="button" data-act="mute" class="${t.muted ? 'on' : ''}" title="Mute track">M</button>
            <button type="button" data-act="hide" class="${t.hidden ? 'on' : ''}" title="Hide track">H</button>
            <button type="button" data-act="lock" class="${t.locked ? 'on' : ''}" title="Lock track">L</button>
            <button type="button" data-act="remove-track" title="Remove track">✕</button>
          </span>
        </div>
        <div class="ed-lane" data-track="${esc(t.id)}" style="width:${laneW}px">${clipHtml}${suggestionHtml(t.id)}</div>
      </div>`;
    }).join('');
  }

  function renderPlayhead() {
    const ph = $('edPlayhead');
    if (!ph) return;
    const t = clamp(S.currentTime, 0, Math.max(projectDuration(), 0));
    ph.style.left = (LABEL_W + t * S.pps) + 'px';
    const time = $('edTime');
    if (time) time.textContent = fmtTime(t);
    const dur = $('edDuration');
    if (dur) dur.textContent = fmtTime(projectDuration());
    const seek = $('edSeek');
    if (seek) {
      const d = Math.max(projectDuration(), 0.01);
      seek.max = d;
      if (document.activeElement !== seek) seek.value = Math.min(d, t);
    }
    const play = $('edPlay');
    if (play) play.textContent = S.playing ? '❚❚' : '▶';
    if (S.playing) followPlayhead();
  }

  function followPlayhead() {
    const scroll = $('edTlScroll');
    if (!scroll) return;
    const x = LABEL_W + S.currentTime * S.pps;
    const left = scroll.scrollLeft;
    if (x < left + LABEL_W + 20) scroll.scrollLeft = Math.max(0, x - LABEL_W - 20);
    else if (x > left + scroll.clientWidth - 40) scroll.scrollLeft = x - scroll.clientWidth + 50;
  }

  function setCurrentTime(t, { sync = true } = {}) {
    S.currentTime = clamp(Number(t) || 0, 0, Math.max(projectDuration(), 0));
    renderPlayhead();
    if (sync) syncPreview(true);
  }

  /* ---------------- properties ---------------- */

  const propertyNumber = (clip, key) => (clip[key] == null ? '' : clip[key]);
  const escAttr = esc;

  function renderProps(force = false) {
    const box = $('edProps');
    if (!box) return;
    if (!S.project) {
      box.innerHTML = '<div class="ed-select-note">Open a project to see its settings and the selected clip.</div>';
      S.propsSig = '';
      return;
    }
    const clip = S.selected ? clipOf(S.selected) : null;
    const sig = `${S.project.revision}|${clip ? clip.id : 'none'}`;
    if (!force && sig === S.propsSig) return;
    S.propsSig = sig;
    let html = '';
    const pending = Array.isArray(S.project.suggestions) ? S.project.suggestions : [];
    if (pending.length) {
      html += `<div class="ed-props-group"><h4>Pending suggestions · ${pending.length}</h4>` + pending.map((sg) => {
        const pv = sg.preview || { clips: [], removed: [] };
        const parts = [];
        if ((pv.clips || []).length) parts.push(`${pv.clips.length} change${pv.clips.length === 1 ? '' : 's'}`);
        if ((pv.removed || []).length) parts.push(`${pv.removed.length} removal${pv.removed.length === 1 ? '' : 's'}`);
        return `<div class="ed-field" style="grid-template-columns:1fr auto;gap:6px">
          <span>${esc(sg.id)} · ${esc(sg.author || 'agent')}${parts.length ? ' · ' + esc(parts.join(', ')) : ''}</span>
          <span class="ed-prop-actions" style="margin:0;flex-wrap:nowrap">
            <button class="btn small primary" type="button" data-suggest-accept="${esc(sg.id)}">Accept</button>
            <button class="btn small ghost" type="button" data-suggest-reject="${esc(sg.id)}">Reject</button>
          </span>
        </div>`;
      }).join('') + '</div>';
    }
    if (clip) {
      const tr = trackOf(clip.trackId);
      const fx = clip.effects || {};
      const trans = clip.transition && typeof clip.transition === 'object' ? clip.transition : (typeof clip.transition === 'string' ? { type: clip.transition } : {});
      const trackOpts = S.project.tracks.map((t) => `<option value="${esc(t.id)}"${t.id === clip.trackId ? ' selected' : ''}>${esc(t.name)} (${esc(t.type)})</option>`).join('');
      const textField = (clip.type === 'text' || clip.type === 'captions')
        ? `<label class="ed-field"><span>Text</span><textarea data-clip-field="text" spellcheck="false">${esc(clip.text || '')}</textarea></label>` : '';
      const animationField = (clip.type === 'text' || clip.type === 'captions')
        ? `<label class="ed-field"><span>Animation</span><select data-fx="animation">
            <option value=""${!fx.animation ? ' selected' : ''}>none</option>
            ${TEXT_ANIMATIONS.map((x) => `<option value="${x}"${fx.animation === x ? ' selected' : ''}>${x}</option>`).join('')}
          </select></label>` : '';
      html += `<div class="ed-props-group">
        <h4>Selected clip · ${esc(clip.id)}</h4>
        <label class="ed-field"><span>Name</span><input type="text" data-clip-field="name" value="${escAttr(clip.name || '')}" /></label>
        <label class="ed-field"><span>Track</span><select data-clip-field="trackId">${trackOpts}</select></label>
        <label class="ed-field"><span>Start</span><input type="number" step="0.1" min="0" data-clip-field="start" value="${propertyNumber(clip, 'start')}" /></label>
        <label class="ed-field"><span>Source in</span><input type="number" step="0.1" min="0" data-clip-field="in" value="${propertyNumber(clip, 'in')}" /></label>
        <label class="ed-field"><span>Source out</span><input type="number" step="0.1" min="0" data-clip-field="out" value="${propertyNumber(clip, 'out')}" /></label>
        <label class="ed-field"><span>Duration</span><input type="number" step="0.1" min="${MIN_DUR}" data-clip-field="duration" value="${round(clipDur(clip))}" /></label>
        <label class="ed-field"><span>Speed</span><input type="number" step="0.05" min="0.1" max="8" data-clip-field="speed" value="${propertyNumber(clip, 'speed')}" /></label>
        <label class="ed-field"><span>Volume</span><input type="number" step="0.05" min="0" max="2" data-clip-field="volume" value="${propertyNumber(clip, 'volume')}" /></label>
        ${textField}
        <div class="ed-prop-actions">
          <button class="btn small ghost" type="button" data-clip-action="playhead">Go to clip</button>
          <button class="btn small ghost" type="button" data-clip-action="split">Split at playhead</button>
          <button class="btn small ghost" type="button" data-clip-action="duplicate">Duplicate</button>
          <button class="btn small ghost" type="button" data-clip-action="remove">Delete</button>
        </div>
      </div>
      <div class="ed-props-group">
        <h4>Text style</h4>
        <label class="ed-field"><span>Color</span><input type="color" data-fx="color" value="${escAttr(/^#[0-9a-f]{6}$/i.test(String(fx.color || '')) ? fx.color : '#ffffff')}" /></label>
        <label class="ed-field"><span>Size (px)</span><input type="number" min="8" max="400" data-fx="fontSize" value="${escAttr(fx.fontSize == null ? '' : fx.fontSize)}" placeholder="auto" /></label>
        <label class="ed-field"><span>Position X</span><input type="number" data-fx="x" value="${escAttr(fx.x == null ? '' : fx.x)}" placeholder="centre" /></label>
        <label class="ed-field"><span>Position Y</span><input type="number" data-fx="y" value="${escAttr(fx.y == null ? '' : fx.y)}" placeholder="bottom" /></label>
        <label class="ed-field"><span>Align</span><select data-fx="align">
          <option value="center"${fx.align === 'center' || !fx.align ? ' selected' : ''}>center</option>
          <option value="left"${fx.align === 'left' ? ' selected' : ''}>left</option>
          <option value="right"${fx.align === 'right' ? ' selected' : ''}>right</option>
        </select></label>
        <label class="ed-field"><span>Background</span><input type="text" data-fx="bg" value="${escAttr(fx.bg || '')}" placeholder="rgba(0,0,0,.45)" /></label>
        ${animationField}
      </div>
      <div class="ed-props-group">
        <h4>Transition in</h4>
        <label class="ed-field"><span>Type</span><select data-trans="type">
          ${['', 'fade', 'dissolve', 'wipeleft', 'wiperight', 'slideleft', 'slideright', 'circleopen', 'pixelize'].map((x) => `<option value="${x}"${String(trans.type || '') === x ? ' selected' : ''}>${x || 'none'}</option>`).join('')}
        </select></label>
        <label class="ed-field"><span>Seconds</span><input type="number" min="0" max="30" step="0.1" data-trans="duration" value="${escAttr(trans.duration == null ? 0.5 : trans.duration)}" /></label>
      </div>`;
    } else {
      html += `<div class="ed-select-note">Select a clip on the timeline to edit its timing, text and transition. Drag a clip to move it; drag its edges to trim.</div>`;
    }
    html += `<div class="ed-props-group"><h4>Project settings</h4>
      <label class="ed-field"><span>Name</span><input type="text" data-project-field="name" value="${escAttr(S.project.name)}" /></label>
      <label class="ed-field"><span>Mode</span><select data-project-field="mode">
        <option value="direct"${S.project.settings.mode !== 'suggest' ? ' selected' : ''}>direct</option>
        <option value="suggest"${S.project.settings.mode === 'suggest' ? ' selected' : ''}>suggest</option>
      </select></label>
      <label class="ed-field"><span>FPS</span><input type="number" min="1" max="120" data-project-field="fps" value="${escAttr(S.project.settings.fps)}" /></label>
      <label class="ed-field"><span>Width</span><input type="number" min="16" max="8192" data-project-field="width" value="${escAttr(S.project.settings.width)}" /></label>
      <label class="ed-field"><span>Height</span><input type="number" min="16" max="8192" data-project-field="height" value="${escAttr(S.project.settings.height)}" /></label>
      <label class="ed-field"><span>Aspect</span><input type="text" data-project-field="aspect" value="${escAttr(S.project.settings.aspect || '')}" /></label>
      <label class="ed-field"><span>Resolution</span><input type="number" min="144" max="4320" data-project-field="resolution" value="${escAttr(S.project.settings.resolution)}" /></label>
      <label class="ed-field"><span>Sample rate</span><input type="number" min="8000" max="192000" step="1000" data-project-field="sampleRate" value="${escAttr(S.project.settings.sampleRate)}" /></label>
    </div>`;
    box.innerHTML = html;
  }

  async function onPropsChange(e) {
    if (!S.project) return;
    const target = e.target;
    if (target.dataset.clipField && S.selected) {
      const field = target.dataset.clipField;
      const clip = clipOf(S.selected);
      if (!clip) return;
      let value = target.value;
      if (['start', 'in', 'out', 'duration', 'speed', 'volume'].includes(field)) {
        value = Number(value);
        if (!Number.isFinite(value)) return;
      }
      if (field === 'duration') await applyOps([{ op: 'trim_clip', id: clip.id, duration: value }], 'trim clip');
      else if (field === 'trackId') await applyOps([{ op: 'move_clip', id: clip.id, trackId: value }], 'move clip track');
      else await applyOps([{ op: 'set_clip', id: clip.id, patch: { [field]: value } }], `update ${field}`);
      return;
    }
    if (target.dataset.fx && S.selected) {
      const clip = clipOf(S.selected);
      if (!clip) return;
      const effects = { ...(clip.effects || {}) };
      const key = target.dataset.fx;
      if (target.value === '') delete effects[key];
      else if (['fontSize', 'x', 'y', 'opacity'].includes(key)) effects[key] = Number(target.value);
      else effects[key] = target.value;
      await applyOps([{ op: 'set_clip', id: clip.id, patch: { effects } }], 'text style');
      return;
    }
    if (target.dataset.trans && S.selected) {
      const clip = clipOf(S.selected);
      if (!clip) return;
      const current = clip.transition && typeof clip.transition === 'object' ? { ...clip.transition } : (typeof clip.transition === 'string' ? { type: clip.transition } : {});
      const key = target.dataset.trans;
      if (key === 'type') {
        if (!target.value) { await applyOps([{ op: 'set_clip', id: clip.id, patch: { transition: null } }], 'transition'); return; }
        current.type = target.value;
        if (current.duration == null) current.duration = 0.5;
      } else current.duration = Number(target.value) || 0;
      await applyOps([{ op: 'set_clip', id: clip.id, patch: { transition: current } }], 'transition');
      return;
    }
    if (target.dataset.projectField) {
      const key = target.dataset.projectField;
      const patch = {};
      const numeric = ['fps', 'width', 'height', 'resolution', 'sampleRate'];
      patch[key] = numeric.includes(key) ? Number(target.value) : target.value;
      if (numeric.includes(key) && !Number.isFinite(patch[key])) return;
      await applyOps([{ op: 'settings', patch }], `project ${key}`);
    }
  }

  async function onPropsClick(e) {
    const sb = e.target.closest('[data-suggest-accept], [data-suggest-reject]');
    if (sb) {
      const accepting = sb.hasAttribute('data-suggest-accept');
      return decideSuggestion(accepting ? sb.dataset.suggestAccept : sb.dataset.suggestReject, accepting);
    }
    const btn = e.target.closest('[data-clip-action]');
    if (!btn || !S.selected) return;
    const clip = clipOf(S.selected);
    if (!clip) return;
    const action = btn.dataset.clipAction;
    if (action === 'playhead') return setCurrentTime(clip.start);
    if (action === 'remove') { S.selected = null; return applyOps([{ op: 'remove_clip', id: clip.id }], 'remove clip'); }
    if (action === 'duplicate') {
      const dur = clipDur(clip);
      const op = { op: 'add_clip', trackId: clip.trackId, start: round(clip.start + dur), duration: dur, file: clip.file || undefined, text: clip.text == null ? undefined : clip.text, name: clip.name, speed: clip.speed, volume: clip.volume, effects: clip.effects, transition: clip.transition };
      const ok = await applyOps([op], 'duplicate clip');
      if (ok) { const last = S.project.clips[S.project.clips.length - 1]; if (last) selectClip(last.id); }
      return;
    }
    if (action === 'split') {
      const at = S.currentTime - Number(clip.start);
      if (at < MIN_DUR || at > clipDur(clip) - MIN_DUR) { edStatus('move the playhead inside the clip to split', 'err'); return; }
      await applyOps([{ op: 'split_clip', id: clip.id, at: round(at) }], 'split clip');
    }
  }

  /* ---------------- history + activity ---------------- */

  async function loadHistory() {
    if (!S.project) return;
    try {
      const data = await req('/api/projects/' + encodeURIComponent(S.project.id) + '/history?limit=120');
      S.history = data.history || [];
      renderHistory();
    } catch { /* history is helpful, not critical */ }
  }

  function renderHistory() {
    const box = $('edHistory');
    if (!box) return;
    if (!S.project) { box.innerHTML = '<div class="ed-select-note">Open a project to see its edit history.</div>'; return; }
    const items = [...S.history].reverse();
    if (!items.length) { box.innerHTML = '<div class="ed-select-note">No edits yet.</div>'; return; }
    const historyHtml = items.map((r) => {
      const op = r.op || {};
      const name = op.op || 'edit';
      const detail = name === 'ops' ? '' : (op.id ? ` · ${op.id}` : '');
      const when = r.timestamp ? new Date(r.timestamp).toLocaleTimeString() : '';
      return `<li class="${r.author === 'agent' ? 'agent' : ''}">
        <div class="ed-h-top"><span class="ed-h-op">${esc(name)}${esc(detail)}</span><span class="ed-h-meta">rev ${esc(r.revision)}</span></div>
        <div class="ed-h-meta"><b>${esc(r.author || 'user')}</b> · ${esc(when)}</div>
        ${Number(r.revision) < Number(S.project.revision) ? `<button class="btn small ghost" type="button" data-revert="${esc(r.revision)}">Revert to this</button>` : ''}
      </li>`;
    }).join('');
    box.innerHTML = `<ul class="ed-history">${historyHtml}</ul>`;
  }

  function renderActivity() {
    const box = $('edActivityList');
    if (!box) return;
    if (!S.activity.length) { box.innerHTML = '<li>Nothing yet.</li>'; return; }
    box.innerHTML = S.activity.map((a) => `<li class="${esc(a.cls)}"><time>${esc(new Date(a.at).toLocaleTimeString())}</time>${esc(a.text)}</li>`).join('');
  }

  async function revertTo(rev) {
    if (!S.project) return;
    if (!window.confirm(`Revert the project to revision ${rev}? This adds a new revision and can be undone.`)) return;
    try {
      const data = await req('/api/projects/' + encodeURIComponent(S.project.id) + '/revert', { method: 'POST', body: JSON.stringify({ revision: Number(rev), author: 'user' }) });
      adopt(data.project);
      await loadHistory();
      activity(`reverted to revision ${rev}`, 'ok');
    } catch (e) { edStatus(e.message, 'err'); activity(e.message, 'err'); }
  }

  async function undoRedo(kind) {
    if (!S.project) return;
    try {
      const data = await req('/api/projects/' + encodeURIComponent(S.project.id) + '/' + kind, { method: 'POST', body: JSON.stringify({ author: 'user' }) });
      adopt(data.project);
      await loadHistory();
      activity(kind, 'ok');
      edStatus(kind, 'ok');
    } catch (e) { edStatus(e.message, 'err'); activity(e.message, 'err'); }
  }

  /* ---------------- timeline interaction ---------------- */

  function selectClip(id) {
    if (S.selected === id) return;
    S.selected = id;
    document.querySelectorAll('.ed-clip').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
    renderProps(true);
  }

  function snapTime(t, ignoreId, trackId) {
    if (!S.snap || !S.project) return round(Math.max(0, t));
    const threshold = 8 / S.pps;
    const candidates = [0, S.currentTime];
    for (const c of S.project.clips) {
      if (c.id === ignoreId) continue;
      if (trackId && c.trackId !== trackId) continue;
      candidates.push(Number(c.start), Number(c.start) + clipDur(c));
    }
    let best = t;
    let dist = threshold;
    for (const c of candidates) {
      const d = Math.abs(c - t);
      if (d <= dist) { best = c; dist = d; }
    }
    return round(Math.max(0, best));
  }

  function laneTime(e, lane) {
    const rect = lane.getBoundingClientRect();
    return clamp((e.clientX - rect.left) / S.pps, 0, Math.max(projectDuration(), 0));
  }

  let drag = null;

  function onTlPointerDown(e) {
    if (!S.project || e.button !== 0) return;
    if (e.target.closest('[data-suggest-accept], [data-suggest-reject]')) return;
    const clipEl = e.target.closest('.ed-clip');
    const lane = e.target.closest('.ed-lane') || e.target.closest('.ed-ruler');
    if (!lane) return;
    if (clipEl && e.target.closest('.ed-track-label')) return;
    e.preventDefault();
    if (clipEl) {
      if (clipEl.classList.contains('ghost')) return;
      const clip = clipOf(clipEl.dataset.id);
      if (!clip) return;
      const tr = trackOf(clip.trackId);
      if (tr && tr.locked) { edStatus('track is locked', 'err'); return; }
      selectClip(clip.id);
      const handle = e.target.closest('.ed-handle');
      drag = {
        kind: handle ? (handle.dataset.handle === 'l' ? 'trim-l' : 'trim-r') : 'move',
        clip, orig: { ...clip, dur: clipDur(clip) }, startX: e.clientX, pps: S.pps,
        lane, targetTrackId: clip.trackId, moved: false, newStart: Number(clip.start), newIn: Number(clip.in), newOut: Number(clip.out),
      };
      clipEl.setPointerCapture && clipEl.setPointerCapture(e.pointerId);
      window.addEventListener('pointermove', onDragMove);
      window.addEventListener('pointerup', onDragUp, { once: true });
      return;
    }
    if (e.target.closest('.ed-track-label')) return;
    setCurrentTime(laneTime(e, lane === $('edRuler') ? lane : lane));
  }

  function onDragMove(e) {
    if (!drag) return;
    const dt = (e.clientX - drag.startX) / drag.pps;
    const clipEl = document.querySelector(`.ed-clip[data-id="${CSS.escape(drag.clip.id)}"]`);
    if (!clipEl) return;
    drag.moved = Math.abs(e.clientX - drag.startX) > 2;
    if (drag.kind === 'move') {
      let start = snapTime(drag.orig.start + dt, drag.clip.id, drag.clip.trackId);
      start = Math.max(0, start);
      drag.newStart = start;
      clipEl.style.left = (start * drag.pps) + 'px';
      const rows = [...document.querySelectorAll('.ed-track-row')];
      const row = rows.find((r) => { const b = r.getBoundingClientRect(); return e.clientY >= b.top && e.clientY <= b.bottom; });
      if (row) drag.targetTrackId = row.dataset.track;
    } else if (drag.kind === 'trim-l') {
      const maxStart = drag.orig.start + drag.orig.dur - MIN_DUR;
      let start = clamp(snapTime(drag.orig.start + dt, drag.clip.id, drag.clip.trackId), 0, maxStart);
      let delta = start - drag.orig.start;
      let nextIn = drag.orig.in + delta * drag.orig.speed;
      if (nextIn < 0) { nextIn = 0; delta = -drag.orig.in / drag.orig.speed; start = drag.orig.start + delta; }
      drag.newStart = round(start);
      drag.newIn = round(nextIn);
      clipEl.style.left = (start * drag.pps) + 'px';
      clipEl.style.width = Math.max(4, (drag.orig.dur - delta) * drag.pps) + 'px';
    } else {
      const maxOut = drag.orig.in + (3600 - drag.orig.start) * drag.orig.speed;
      let end = snapTime(drag.orig.start + drag.orig.dur + dt, drag.clip.id, drag.clip.trackId);
      end = clamp(end, drag.orig.start + MIN_DUR, Math.max(drag.orig.start + MIN_DUR, drag.orig.start + (maxOut - drag.orig.in) / drag.orig.speed));
      const nextOut = drag.orig.in + (end - drag.orig.start) * drag.orig.speed;
      drag.newOut = round(nextOut);
      clipEl.style.width = Math.max(4, (end - drag.orig.start) * drag.pps) + 'px';
    }
  }

  async function onDragUp() {
    window.removeEventListener('pointermove', onDragMove);
    const d = drag;
    drag = null;
    if (!d || !d.moved) return;
    if (d.kind === 'move') {
      const ops = [{ op: 'move_clip', id: d.clip.id, start: d.newStart }];
      if (d.targetTrackId && d.targetTrackId !== d.clip.trackId) ops[0].trackId = d.targetTrackId;
      if (Math.abs(d.newStart - d.orig.start) < 0.001 && !ops[0].trackId) return;
      await applyOps(ops, 'move clip');
      selectClip(d.clip.id);
    } else if (d.kind === 'trim-l') {
      if (Math.abs(d.newIn - d.orig.in) < 0.001 && Math.abs(d.newStart - d.orig.start) < 0.001) return;
      await applyOps([{ op: 'trim_clip', id: d.clip.id, start: d.newStart, in: d.newIn, out: d.orig.out }], 'trim clip');
      selectClip(d.clip.id);
    } else {
      if (Math.abs(d.newOut - d.orig.out) < 0.001) return;
      await applyOps([{ op: 'trim_clip', id: d.clip.id, in: d.orig.in, out: d.newOut }], 'trim clip');
      selectClip(d.clip.id);
    }
  }

  async function onTrackClick(e) {
    const btn = e.target.closest('.ed-track-btns button');
    if (!btn) return;
    const row = btn.closest('.ed-track-row');
    const track = row && trackOf(row.dataset.track);
    if (!track) return;
    const act = btn.dataset.act;
    if (act === 'remove-track') {
      if (!window.confirm(`Remove track "${track.name}" and any clips on it?`)) return;
      await applyOps([{ op: 'remove_track', id: track.id, cascade: true }], 'remove track');
      return;
    }
    const key = act === 'mute' ? 'muted' : act === 'hide' ? 'hidden' : 'locked';
    await applyOps([{ op: 'set_track', id: track.id, patch: { [key]: !track[key] } }], `${act} track`);
  }

  async function addTrack() {
    const type = $('edNewTrackType').value;
    await applyOps([{ op: 'add_track', type }], `add ${type} track`);
  }

  async function addText() {
    if (!S.project) return;
    const text = window.prompt('Text for the new clip:', 'New text');
    if (!text || !text.trim()) return;
    const track = S.project.tracks.find((t) => t.type === 'text') || S.project.tracks[0];
    if (!track) return;
    const ok = await applyOps([{ op: 'add_clip', trackId: track.id, start: round(S.currentTime), duration: 4, text: text.trim() }], 'add text clip');
    if (ok) {
      const added = S.project.clips[S.project.clips.length - 1];
      if (added) selectClip(added.id);
    }
  }

  /* ---------------- playback + preview ---------------- */

  function ensureProxy(file) {
    if (!S.project || !VIDEO_EXT.test(file)) return;
    if (S.proxyCache.has(file) || S.pendingProxy.has(file)) return;
    S.pendingProxy.add(file);
    const url = '/api/projects/' + encodeURIComponent(S.project.id) + '/proxy';
    req(url, { method: 'POST', body: JSON.stringify({ file, shortSide: 360 }) })
      .then((data) => {
        S.proxyCache.set(file, { path: data.file, ready: true });
        $('edProxyStatus').textContent = 'proxy ready';
        if (activeVisualClip() && activeVisualClip().file === file) syncPreview(true);
      })
      .catch(() => {
        S.proxyCache.set(file, { path: file, ready: true, fallback: true });
        $('edProxyStatus').textContent = 'proxy unavailable — original';
      })
      .finally(() => S.pendingProxy.delete(file));
  }

  function activeVisualClip() {
    if (!S.project) return null;
    const visual = new Set(['video', 'overlay']);
    const active = activeAt(S.currentTime, visual).filter((c) => {
      const tr = trackOf(c.trackId);
      return tr && !tr.hidden && VIDEO_EXT.test(c.file || '');
    });
    if (!active.length) return null;
    active.sort((a, b) => {
      const ta = S.project.tracks.findIndex((t) => t.id === a.trackId);
      const tb = S.project.tracks.findIndex((t) => t.id === b.trackId);
      return ta - tb;
    });
    return active[active.length - 1];
  }

  function activeAudioClips() {
    return activeAt(S.currentTime, new Set(['voice', 'music'])).filter((c) => {
      const tr = trackOf(c.trackId);
      return tr && !tr.hidden && !tr.muted;
    });
  }

  function ensureAudioReady() {
    if (!S.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      S.audioCtx = new Ctx();
      S.master = S.audioCtx.createGain();
      S.master.gain.value = Number($('edVolume').value) || 0.85;
      S.master.connect(S.audioCtx.destination);
    }
    if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
    return S.audioCtx;
  }

  function routeMedia(el, key) {
    const ctx = ensureAudioReady();
    if (!ctx) return;
    if (el.__edNode) return;
    try {
      const src = ctx.createMediaElementSource(el);
      src.connect(S.master);
      el.__edNode = src;
    } catch { /* element may already be connected */ }
  }

  function syncPreview(force = false) {
    if (!S.project) return;
    const clip = activeVisualClip();
    const video = $('edVideo');
    const loading = $('edPreviewLoading');
    if (!clip || !clip.file || !VIDEO_EXT.test(clip.file)) {
      if (S.videoKey) {
        try { video.pause(); } catch { /* ignore */ }
        S.videoKey = '';
        S.videoClipId = null;
        try { video.removeAttribute('src'); video.load(); } catch { /* ignore */ }
      }
      if (loading) loading.hidden = true;
      syncAudio();
      drawOverlay();
      return;
    }
    const entry = S.proxyCache.get(clip.file);
    const srcPath = entry && entry.ready ? entry.path : clip.file;
    if (!entry && !S.pendingProxy.has(clip.file)) ensureProxy(clip.file);
    if (loading) loading.hidden = !!entry;
    if (!entry) {
      $('edProxyStatus').textContent = 'using original until proxy is ready';
    } else if (entry.ready && !entry.fallback) {
      $('edProxyStatus').textContent = 'proxy 360p';
    }
    const key = clip.id + '|' + srcPath;
    if (key !== S.videoKey) {
      S.videoKey = key;
      S.videoClipId = clip.id;
      video.src = '/api/download?path=' + encodeURIComponent(srcPath);
      routeMedia(video, key);
      const at = Number(clip.in) + Math.max(0, S.currentTime - Number(clip.start)) * (Number(clip.speed) || 1);
      try { video.currentTime = clamp(at, 0, Math.max(0, video.duration || at)); } catch { /* metadata not ready */ }
      video.addEventListener('loadedmetadata', () => {
        const a = Number(clip.in) + Math.max(0, S.currentTime - Number(clip.start)) * (Number(clip.speed) || 1);
        try { video.currentTime = clamp(a, 0, video.duration || a); } catch { /* ignore */ }
      }, { once: true });
    }
    const tr = trackOf(clip.trackId);
    const target = Number(clip.in) + Math.max(0, S.currentTime - Number(clip.start)) * (Number(clip.speed) || 1);
    if (force || Math.abs((video.currentTime || 0) - target) > 0.35) {
      try { video.currentTime = clamp(target, 0, Math.max(0, video.duration || target)); } catch { /* ignore */ }
    }
    video.playbackRate = clamp(Number(clip.speed) || 1, 0.1, 8);
    video.volume = clamp((Number(clip.volume) == null ? 1 : Number(clip.volume)) * (tr ? Number(tr.volume) : 1) * (Number($('edVolume').value) || 0.85), 0, 1);
    video.muted = !!(tr && tr.muted);
    if (S.playing) video.play().catch(() => {});
    else { try { video.pause(); } catch { /* ignore */ } }
    syncAudio();
    drawOverlay();
  }

  function syncAudio() {
    if (!S.project) return;
    const active = activeAudioClips();
    const ids = new Set(active.map((c) => c.id));
    for (const [id, item] of S.audio) {
      if (!ids.has(id)) {
        try { item.el.pause(); } catch { /* ignore */ }
      }
    }
    for (const clip of active) {
      let item = S.audio.get(clip.id);
      if (!item) {
        const el = new Audio();
        el.preload = 'auto';
        el.src = '/api/download?path=' + encodeURIComponent(clip.file);
        item = { el, file: clip.file };
        S.audio.set(clip.id, item);
        routeMedia(el, clip.id);
      }
      const tr = trackOf(clip.trackId);
      item.el.volume = clamp((Number(clip.volume) == null ? 1 : Number(clip.volume)) * (tr ? Number(tr.volume) : 1) * (Number($('edVolume').value) || 0.85), 0, 1);
      const target = Number(clip.in) + Math.max(0, S.currentTime - Number(clip.start)) * (Number(clip.speed) || 1);
      if (Math.abs((item.el.currentTime || 0) - target) > 0.35) {
        try { item.el.currentTime = clamp(target, 0, Math.max(0, item.el.duration || target)); } catch { /* ignore */ }
      }
      item.el.playbackRate = clamp(Number(clip.speed) || 1, 0.1, 8);
      if (S.playing) item.el.play().catch(() => {});
      else { try { item.el.pause(); } catch { /* ignore */ } }
    }
  }

  function projectFrameRect() {
    const stage = $('edStage');
    const sw = stage.clientWidth || 1;
    const sh = stage.clientHeight || 1;
    const pw = (S.project && Number(S.project.settings.width)) || 1920;
    const ar = projectAspect();
    let w = sw, h = sw / ar;
    if (h > sh) { h = sh; w = sh * ar; }
    return { x: (sw - w) / 2, y: (sh - h) / 2, w, h, scale: w / pw, sw, sh };
  }

  function drawOverlay() {
    const canvas = $('edOverlay');
    const stage = $('edStage');
    if (!canvas || !stage) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const sw = stage.clientWidth || 1;
    const sh = stage.clientHeight || 1;
    if (canvas.width !== Math.round(sw * dpr) || canvas.height !== Math.round(sh * dpr)) {
      canvas.width = Math.round(sw * dpr);
      canvas.height = Math.round(sh * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, sw, sh);
    if (!S.project) return;
    const rect = projectFrameRect();
    const visual = new Set(['video', 'overlay', 'text', 'captions']);
    const active = activeAt(S.currentTime, visual);
    active.sort((a, b) => {
      const ta = S.project.tracks.findIndex((t) => t.id === a.trackId);
      const tb = S.project.tracks.findIndex((t) => t.id === b.trackId);
      return ta - tb;
    });
    for (const clip of active) {
      const tr = trackOf(clip.trackId);
      if (!tr || tr.hidden) continue;
      if (IMAGE_EXT.test(clip.file || '') && (clip.type === 'overlay' || clip.type === 'video')) {
        drawImageClip(ctx, rect, clip);
      } else if (clip.type === 'text' || clip.type === 'captions') {
        drawTextClip(ctx, rect, clip);
      }
    }
  }

  function drawImageClip(ctx, rect, clip) {
    let img = S.imgCache.get(clip.file);
    if (!img) {
      img = new Image();
      img.onload = () => drawOverlay();
      img.onerror = () => {};
      img.src = '/api/download?path=' + encodeURIComponent(clip.file);
      S.imgCache.set(clip.file, img);
    }
    if (!img.complete || !img.naturalWidth) return;
    const fx = clip.effects || {};
    ctx.globalAlpha = fx.opacity == null ? 1 : clamp(Number(fx.opacity), 0, 1);
    const iw = img.naturalWidth, ih = img.naturalHeight;
    const scale = Math.max(rect.w / iw, rect.h / ih);
    const w = iw * scale, h = ih * scale;
    ctx.drawImage(img, rect.x + (rect.w - w) / 2, rect.y + (rect.h - h) / 2, w, h);
    ctx.globalAlpha = 1;
  }

  function drawTextClip(ctx, rect, clip) {
    const text = String(clip.text || '').trim();
    if (!text) return;
    const fx = clip.effects || {};
    const pw = Number(S.project.settings.width) || 1920;
    const ph = Number(S.project.settings.height) || 1080;
    const anim = String(fx.animation || '');
    const size = (Number(fx.fontSize) || Math.round(ph * (anim === 'caption' ? 0.105 : 1 / 13))) * rect.scale;
    const color = /^#[0-9a-f]{6}$/i.test(String(fx.color || '')) ? fx.color : '#ffffff';
    const align = fx.align === 'left' || fx.align === 'right' ? fx.align : 'center';
    const x = fx.x == null ? rect.x + rect.w / 2 : rect.x + Number(fx.x) * rect.scale;
    const y = fx.y == null ? rect.y + rect.h * (anim === 'caption' ? 0.66 : 0.84) : rect.y + Number(fx.y) * rect.scale;
    ctx.font = `${fx.fontWeight || 700} ${Math.max(10, size)}px ${fx.fontFamily || 'system-ui, sans-serif'}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = align;
    const lines = text.split(/\n/);
    const lh = Math.max(12, size * 1.18);
    const widths = lines.map((line) => ctx.measureText(line).width);
    const maxW = Math.max(...widths, 0);
    const pad = size * 0.18;
    let bx = align === 'center' ? x - maxW / 2 : align === 'right' ? x - maxW : x;
    bx = clamp(bx, rect.x, rect.x + rect.w);
    const cy = clamp(y, rect.y + lh / 2, rect.y + rect.h - lh * (lines.length - 0.5));
    const totalH = lh * lines.length;
    const dur = Math.max(MIN_DUR, clipDur(clip));
    const local = clamp(S.currentTime - Number(clip.start || 0), 0, dur);
    const t = clamp(local / 0.45, 0, 1);
    const e = 1 - Math.pow(1 - t, 3);
    let alpha = anim ? clamp((dur - local) / 0.25, 0, 1) : 1;
    let scale = 1, dx = 0, dy = 0, rot = 0;
    if (anim === 'pop') scale = 0.4 + 0.6 * e;
    else if (anim === 'slideUp') dy = 70 * (1 - e);
    else if (anim === 'slideSide') dx = (rect.w * 0.45) * (1 - e) * (clip.id && clip.id.length % 2 ? 1 : -1);
    else if (anim === 'zoomBlur') scale = 1.5 - 0.5 * e;
    else if (anim === 'stamp') { scale = 2.6 - 1.6 * e; rot = (-6 + 3 * e) * Math.PI / 180; }
    else if (anim === 'bounce') dy = -260 * (1 - e) * rect.scale;
    else if (anim === 'caption') {
      if (local < 0.09) scale = 0.72 + 0.36 * clamp(local / 0.09, 0, 1);
      else if (local < 0.17) scale = 1.08 - 0.08 * clamp((local - 0.09) / 0.08, 0, 1);
    }
    if (alpha <= 0.01) return;
    ctx.save();
    ctx.translate(x, cy);
    ctx.rotate(rot);
    ctx.scale(scale, scale);
    ctx.translate(-x, -cy);
    ctx.globalAlpha *= alpha;
    if (fx.bg !== '' ) {
      ctx.fillStyle = fx.bg || 'rgba(0,0,0,0.45)';
      ctx.fillRect(bx - pad, cy - totalH / 2 - pad * 0.45, maxW + pad * 2, totalH + pad * 0.9);
    }
    ctx.fillStyle = color;
    ctx.shadowColor = 'rgba(0,0,0,.65)';
    ctx.shadowBlur = Math.max(2, size * 0.08);
    lines.forEach((line, i) => ctx.fillText(line, x + dx, cy - totalH / 2 + lh / 2 + i * lh + dy));
    ctx.shadowBlur = 0;
    ctx.restore();
  }

  function play() {
    if (!S.project) return;
    if (!projectDuration()) { edStatus('add a clip first', 'err'); return; }
    ensureAudioReady();
    if (S.currentTime >= projectDuration() - 0.01) S.currentTime = 0;
    S.playing = true;
    S.lastTick = performance.now();
    renderPlayhead();
    syncPreview(true);
    cancelAnimationFrame(S.raf);
    S.raf = requestAnimationFrame(tick);
  }

  function tick(now) {
    if (!S.playing) return;
    const dt = Math.min(0.25, Math.max(0, (now - S.lastTick) / 1000));
    S.lastTick = now;
    S.currentTime += dt;
    const end = projectDuration();
    if (S.currentTime >= end) {
      S.currentTime = end;
      S.playing = false;
      renderPlayhead();
      syncPreview(true);
      return;
    }
    renderPlayhead();
    syncPreview();
    S.raf = requestAnimationFrame(tick);
  }

  function pause() {
    S.playing = false;
    cancelAnimationFrame(S.raf);
    S.raf = 0;
    renderPlayhead();
    syncPreview(true);
  }

  function stop() {
    pause();
    S.currentTime = 0;
    renderPlayhead();
  }

  async function togglePlay() { if (S.playing) pause(); else play(); }

  function onKeyDown(e) {
    if ($('editorView').hidden) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'Escape') { selectClip(null); }
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!S.selected) return;
      e.preventDefault();
      const id = S.selected;
      S.selected = null;
      applyOps([{ op: 'remove_clip', id }], 'remove clip');
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const step = (e.shiftKey ? 1 : 0.1) * dir;
      if (S.selected) {
        const clip = clipOf(S.selected);
        if (clip) applyOps([{ op: 'move_clip', id: clip.id, start: round(Math.max(0, clip.start + step)) }], 'nudge clip');
      } else setCurrentTime(S.currentTime + step);
    } else if ((e.key === 's' || e.key === 'S') && S.selected) {
      const clip = clipOf(S.selected);
      if (!clip) return;
      const at = S.currentTime - Number(clip.start);
      if (at > MIN_DUR && at < clipDur(clip) - MIN_DUR) {
        e.preventDefault();
        applyOps([{ op: 'split_clip', id: clip.id, at: round(at) }], 'split clip');
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      undoRedo(e.shiftKey ? 'redo' : 'undo');
    }
  }

  /* ---------------- render/export ---------------- */

  function setRenderStatus(text, cls = '') {
    const el = $('edRenderStatus');
    if (!el) return;
    el.hidden = !text;
    el.className = 'status' + (cls ? ' ' + cls : '');
    el.textContent = text || '';
  }

  function renderJobLabel(job) {
    if (!job) return '';
    if (job.status === 'queued') return 'render queued…';
    if (job.status === 'failed') return job.error || 'render failed';
    if (job.status === 'succeeded') return 'render ready';
    const pct = Math.round(Math.max(0, Math.min(100, Number(job.progress) || 0)) * 100);
    const stage = job.stage ? String(job.stage) : 'rendering';
    return `${stage} ${pct}%${job.detail ? ' · ' + job.detail : ''}`;
  }

  function stopRenderPoll() {
    if (S.renderTimer) clearInterval(S.renderTimer);
    S.renderTimer = 0;
  }

  function renderRenders() {
    const box = $('edExportList');
    if (!box) return;
    const busy = !!S.renderJob;
    for (const id of ['edRenderBtn', 'edRenderStart']) {
      const btn = $(id);
      if (btn) btn.disabled = busy || !S.project;
    }
    const job = S.renderJobState;
    let html = '';
    if (job) {
      const pct = Math.round(Math.max(0, Math.min(1, Number(job.progress) || 0)) * 100);
      html += `<div class="ed-export-job">
        <div class="ed-export-head"><b>${esc(renderJobLabel(job))}</b><span>${job.progress == null ? '' : pct + '%'}</span></div>
        <div class="ed-render-bar"><i style="width:${pct}%"></i></div>
        <button class="btn small ghost" type="button" data-render-cancel="1">Cancel</button>
      </div>`;
    }
    const renders = S.renders || [];
    if (!renders.length) {
      html += '<div class="ed-empty">No exports yet. Render a project to create an MP4.</div>';
    } else {
      html += renders.map((r) => `<div class="ed-export">
        <video class="ed-export-video" src="${esc(r.url)}" controls preload="metadata"></video>
        <div class="ed-export-head"><b>${esc(r.name)}</b><span>${esc(new Date(r.mtime).toLocaleString())}</span></div>
        <div class="ed-export-meta">${esc(formatBytes(r.size))}</div>
        <a class="btn small" href="${esc(r.download)}" download>Download</a>
      </div>`).join('');
    }
    box.innerHTML = html;
  }

  async function loadRenders() {
    if (!S.project) { S.renders = []; renderRenders(); return; }
    try {
      const data = await req('/api/projects/' + encodeURIComponent(S.project.id) + '/renders');
      S.renders = data.renders || [];
    } catch {
      S.renders = [];
    }
    renderRenders();
  }

  async function pollRender() {
    if (!S.renderJob || !S.project) return;
    const projectId = S.project.id;
    const jobId = S.renderJob;
    try {
      const job = await req('/api/projects/' + encodeURIComponent(projectId) + '/render/' + encodeURIComponent(jobId));
      if (!S.renderJob || S.renderJob !== jobId) return;
      S.renderJobState = job;
      if (job.file) S.renderFile = job.file;
      if (job.status === 'succeeded') {
        S.renderJob = null;
        S.renderJobState = null;
        stopRenderPoll();
        setRenderStatus('render ready', 'ok');
        activity('render finished', 'ok');
        renderRenders();
        await loadRenders();
        return;
      }
      if (job.status === 'failed') {
        S.renderJob = null;
        S.renderJobState = null;
        stopRenderPoll();
        setRenderStatus(job.error || 'render failed', 'err');
        activity(job.error || 'render failed', 'err');
        renderRenders();
        return;
      }
      setRenderStatus(renderJobLabel(job), 'busy');
      renderRenders();
    } catch (e) {
      stopRenderPoll();
      S.renderJob = null;
      S.renderJobState = null;
      setRenderStatus(e.message, 'err');
      activity(e.message, 'err');
      renderRenders();
    }
  }

  async function startRender() {
    if (!S.project || S.renderJob) return;
    if (!S.project.clips.length) { setRenderStatus('add a clip first', 'err'); return; }
    const resolution = Number(($('edRenderRes') || {}).value) || 720;
    try {
      const data = await req('/api/projects/' + encodeURIComponent(S.project.id) + '/render', {
        method: 'POST', body: JSON.stringify({ resolution }),
      });
      S.renderJob = data.jobId;
      S.renderJobState = { status: data.status || 'queued', progress: 0, stage: 'queued' };
      setRenderStatus('render queued…', 'busy');
      activity(`render started · ${data.name || 'export'}`, 'ok');
      renderRenders();
      stopRenderPoll();
      S.renderTimer = setInterval(() => { pollRender().catch(() => {}); }, 1000);
      pollRender().catch(() => {});
    } catch (e) {
      setRenderStatus(e.message, 'err');
      activity(e.message, 'err');
    }
  }

  async function cancelRender() {
    if (!S.renderJob || !S.project) return;
    const projectId = S.project.id;
    const jobId = S.renderJob;
    try {
      await req('/api/projects/' + encodeURIComponent(projectId) + '/render/' + encodeURIComponent(jobId) + '/cancel', {
        method: 'POST', body: '{}',
      });
      if (S.renderJob === jobId) {
        S.renderJobState = { ...(S.renderJobState || {}), status: 'running', detail: 'cancelling…' };
        setRenderStatus('cancelling…', 'busy');
        renderRenders();
      }
    } catch (e) {
      setRenderStatus(e.message, 'err');
      activity(e.message, 'err');
    }
  }

  /* ---------------- editor chat ---------------- */

  function chatHint(text, cls = '') {
    const el = $('edChatHint');
    if (!el) return;
    el.textContent = text;
    el.className = 'ed-chat-hint' + (cls ? ' ' + cls : '');
  }

  function updateChatControls() {
    const input = $('edChatInput');
    const send = $('edChatSend');
    const off = !S.project || S.chatStreaming;
    if (input) input.disabled = off;
    if (send) { send.disabled = off; send.textContent = S.chatStreaming ? '…' : 'Send'; }
    if (S.chatStreaming) agentLive('🤖 agent is working…', 0);
    else if (S.liveSticky) agentLive('', 0);
  }

  /* ---------------- page chrome: sheets, dock, live indicator ---------------- */

  function agentLive(text, ttl) {
    const el = $('edAgentLive');
    if (!el) return;
    clearTimeout(S.liveTimer);
    S.liveSticky = !text ? false : ttl === 0;
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('busy', !!text && ttl === 0);
    if (text && ttl > 0) S.liveTimer = setTimeout(() => { el.hidden = true; }, ttl);
  }

  function closeSheet() {
    const v = $('editorView');
    if (!v) return;
    v.classList.remove('sheet-left', 'sheet-right');
    $('edSheetScrim').hidden = true;
    document.querySelectorAll('#edDock [data-dock]').forEach((b) => b.classList.remove('active'));
    S.dock = null;
  }

  function selectTab(tab) {
    const btn = document.querySelector(`.ed-tab[data-edtab="${tab}"]`);
    if (btn) btn.click();
  }

  function openSheet(name) {
    const v = $('editorView');
    if (S.dock === name) { closeSheet(); return; }
    closeSheet();
    S.dock = name;
    if (name === 'media') v.classList.add('sheet-left');
    else { selectTab(name); v.classList.add('sheet-right'); }
    $('edSheetScrim').hidden = false;
    document.querySelectorAll('#edDock [data-dock]').forEach((b) => b.classList.toggle('active', b.dataset.dock === name));
  }

  function splitSelected() {
    const clip = S.selected ? clipOf(S.selected) : null;
    if (!clip) { edStatus('Select a clip first', 'err'); return; }
    const at = S.currentTime - Number(clip.start);
    if (!(at > MIN_DUR && at < clipDur(clip) - MIN_DUR)) { edStatus('Move the playhead inside the clip to split it', 'err'); return; }
    applyOps([{ op: 'split_clip', id: clip.id, at: round(at) }], 'split clip');
  }

  function deleteSelected() {
    if (!S.selected) { edStatus('Select a clip first', 'err'); return; }
    const id = S.selected;
    S.selected = null;
    applyOps([{ op: 'remove_clip', id }], 'remove clip');
  }

  function askAboutSelected() {
    const clip = S.selected ? clipOf(S.selected) : null;
    openSheet('chat');
    const input = $('edChatInput');
    if (!input) return;
    const label = clip ? (clip.name || clip.text || clip.file || clip.id) : '';
    input.value = clip ? `About clip "${label}" (${clip.id}) at ${Number(clip.start).toFixed(1)}s: ` : '';
    input.focus();
  }

  async function runAuto() {
    const idea = String(($('edAutoIdea') || {}).value || '').trim();
    if (!idea) { edStatus('Write a video idea first', 'err'); return; }
    if (typeof startAutoForge !== 'function') { edStatus('Auto is not available', 'err'); return; }
    $('edAutoRun').disabled = true;
    try { await startAutoForge(idea, { toEditor: true }); }
    finally { $('edAutoRun').disabled = false; }
  }

  function renderChat() {
    const log = $('edChatLog');
    if (!log) return;
    if (!S.project) {
      log.innerHTML = '<div class="ed-msg note">Open a project to use editor chat.</div>';
      updateChatControls();
      return;
    }
    log.innerHTML = S.chatMessages.length ? S.chatMessages.map((m) => {
      if (m.role === 'permission') {
        return `<div class="ed-perm${m.done ? ' done' : ''}" data-perm-card="${esc(m.id)}">
          <b>Permission needed</b> — the agent wants to run <b>${esc(m.tool || 'tool')}</b>:
          <code>${esc(m.summary || '')}</code>
          <div class="row">
            <button class="btn small primary" type="button" data-perm-id="${esc(m.id)}" data-perm-reply="once">Allow once</button>
            <button class="btn small" type="button" data-perm-id="${esc(m.id)}" data-perm-reply="always">Always</button>
            <button class="btn small ghost" type="button" data-perm-id="${esc(m.id)}" data-perm-reply="reject">Reject</button>
          </div>
        </div>`;
      }
      const cls = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'agent' : 'note';
      return `<div class="ed-msg ${cls}">${esc(m.text || '')}</div>`;
    }).join('') : '<div class="ed-msg note">No editor chat yet. Ask the agent for a cut, an overlay or a change to this project.</div>';
    log.scrollTop = log.scrollHeight;
    updateChatControls();
  }

  function scheduleChatRender() {
    if (S.chatRenderQueued) return;
    S.chatRenderQueued = true;
    requestAnimationFrame(() => { S.chatRenderQueued = false; renderChat(); });
  }

  function chatPush(role, text, extra = {}) {
    S.chatMessages.push({ role, text: String(text || ''), ...extra });
    renderChat();
  }

  async function loadEditorChat() {
    if (!S.project) return;
    const projectId = S.project.id;
    S.chatSession = null;
    S.chatMessages = [];
    renderChat();
    chatHint('Loading editor chat…');
    try {
      const data = await req('/api/sessions?projectId=' + encodeURIComponent(projectId));
      if (!S.project || S.project.id !== projectId) return;
      const rows = (data.sessions || []).filter((x) => !x.parentId).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (!rows.length) {
        chatHint('No editor chat yet. Send a message to start one; the agent can read and edit this project but cannot render.');
        return;
      }
      const full = await req('/api/sessions/' + encodeURIComponent(rows[0].id));
      if (!S.project || S.project.id !== projectId) return;
      S.chatSession = rows[0].id;
      const all = [...(full.history || []), ...(full.messages || [])];
      S.chatMessages = all
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.summary && String(m.display || m.content || '').trim())
        .map((m) => ({ role: m.role, text: String(m.display || m.content || '') }));
      renderChat();
      chatHint(`Editor chat · ${rows[0].title || rows[0].id}`);
    } catch (e) {
      if (S.project && S.project.id === projectId) chatHint('Editor chat unavailable: ' + e.message, 'err');
    }
  }

  async function sendEditorChat(text) {
    if (!S.project || S.chatStreaming) return;
    const projectId = S.project.id;
    chatPush('user', text);
    S.chatStreaming = true;
    updateChatControls();
    chatHint('Editor agent · generating…', 'busy');
    const body = { text, projectId };
    const agentSel = $('agent');
    const modelSel = $('model');
    if (agentSel && agentSel.value) body.agent = agentSel.value;
    if (modelSel && modelSel.value) body.model = modelSel.value;
    if (S.chatSession) body.sessionId = S.chatSession;
    let assistantIndex = -1;
    let finished = false;

    const handle = (event) => {
      if (!S.project || S.project.id !== projectId) return;
      switch (event.type) {
        case 'attach':
          if (event.sessionId) S.chatSession = event.sessionId;
          if (Array.isArray(event.messages)) {
            S.chatMessages = event.messages
              .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.summary && String(m.display || m.content || '').trim())
              .map((m) => ({ role: m.role, text: String(m.display || m.content || '') }));
            assistantIndex = -1;
            renderChat();
          }
          break;
        case 'start':
          if (event.sessionId) S.chatSession = event.sessionId;
          break;
        case 'token':
          if (assistantIndex < 0) {
            S.chatMessages.push({ role: 'assistant', text: '' });
            assistantIndex = S.chatMessages.length - 1;
          }
          S.chatMessages[assistantIndex].text += event.text || '';
          scheduleChatRender();
          break;
        case 'tool_call':
          if (event.name && (String(event.name).startsWith('project_') || event.name === 'todo_write')) chatPush('note', `⚙ ${event.name}`);
          break;
        case 'tool_result':
          if (!event.ok) {
            const msg = (event.result && (event.result.error || event.result.message)) || 'tool failed';
            chatPush('note', `✖ ${event.name}: ${msg}`);
          }
          break;
        case 'permission_request':
          chatPush('permission', '', { id: event.id, tool: event.tool, summary: event.summary });
          break;
        case 'permission_resolved': {
          const card = S.chatMessages.find((m) => m.role === 'permission' && m.id === event.id);
          if (card) { card.done = true; renderChat(); }
          break;
        }
        case 'question':
          chatPush('note', `❓ ${event.question || 'The agent has a question.'}`);
          setTimeout(() => {
            const answer = window.prompt(event.question || 'Answer the agent:', '');
            if (answer != null) req('/api/answer', { method: 'POST', body: JSON.stringify({ id: event.id, answer }) }).catch((err) => chatPush('note', '✖ ' + err.message));
          }, 0);
          break;
        case 'info':
          if (event.text) chatPush('note', event.text);
          break;
        case 'warning':
          chatPush('note', '⚠ ' + (event.message || ''));
          break;
        case 'error':
          finished = true;
          chatPush('note', '✖ ' + (event.message || 'agent error'));
          chatHint('Editor chat error', 'err');
          break;
        case 'aborted':
          finished = true;
          chatPush('note', '■ stopped — completed edits are saved.');
          break;
        case 'done':
          finished = true;
          break;
      }
    };

    try {
      const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok || !res.body) {
        let msg = `HTTP ${res.status}`;
        try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            let ev;
            try { ev = JSON.parse(line.slice(6)); } catch { continue; }
            try { handle(ev); } catch (err) { console.error('editor chat event failed', err); }
          }
        }
      }
      if (assistantIndex >= 0 && !S.chatMessages[assistantIndex].text.trim()) S.chatMessages.splice(assistantIndex, 1);
      if (!finished) chatHint('Editor chat ready');
    } catch (e) {
      chatPush('note', '✖ ' + e.message);
      chatHint('Editor chat error', 'err');
    } finally {
      if (S.project && S.project.id === projectId) {
        S.chatStreaming = false;
        renderChat();
        if (!$('edChatHint').classList.contains('err')) chatHint('Editor chat ready');
        if (S.chatSession) loadHistory().catch(() => {});
      }
    }
  }

  async function decideSuggestion(id, accepting) {
    if (!S.project || !id) return;
    try {
      const data = await req('/api/projects/' + encodeURIComponent(S.project.id) + '/suggestions/' + encodeURIComponent(id) + '/' + (accepting ? 'accept' : 'reject'), {
        method: 'POST', body: JSON.stringify({ author: 'user' }),
      });
      if (data.project) adopt(data.project);
      activity(`${accepting ? 'accepted' : 'rejected'} suggestion ${id}`, 'ok');
    } catch (e) {
      if (e.project) adopt(e.project);
      edStatus(e.message, 'err');
      activity(e.message, 'err');
    }
  }

  /* ---------------- wiring ---------------- */

  function bind() {
    $('viewAgentTab').addEventListener('click', () => showView('agent'));
    $('viewEditorTab').addEventListener('click', () => showView('editor'));
    if ($('viewWorkersTab')) $('viewWorkersTab').addEventListener('click', () => showView('workers'));
    if ($('openEditorBtn')) $('openEditorBtn').addEventListener('click', () => showView('editor'));
    $('edBack').addEventListener('click', () => showView('agent'));
    $('edSplit').addEventListener('click', splitSelected);
    $('edDelete').addEventListener('click', deleteSelected);
    $('edAsk').addEventListener('click', askAboutSelected);
    $('edAutoRun').addEventListener('click', () => { runAuto().catch((e) => edStatus(e.message, 'err')); });
    $('edSheetScrim').addEventListener('click', closeSheet);
    $('edDock').addEventListener('click', (e) => {
      const b = e.target.closest('[data-dock]');
      if (!b) return;
      if (b.dataset.dock === 'text') { closeSheet(); addText(); return; }
      openSheet(b.dataset.dock);
    });
    $('edProject').addEventListener('change', () => openProject($('edProject').value));
    $('edNewProject').addEventListener('click', newProject);
    $('edRefresh').addEventListener('click', () => {
      loadProjects().then(() => openProject(S.project && S.project.id)).catch((e) => { edStatus(e.message, 'err'); });
      loadAssets().catch(() => {});
      loadHistory().catch(() => {});
    });
    $('edUndo').addEventListener('click', () => undoRedo('undo'));
    $('edRedo').addEventListener('click', () => undoRedo('redo'));
    $('edMode').addEventListener('click', () => {
      if (!S.project) return;
      applyOps([{ op: 'settings', patch: { mode: S.project.settings.mode === 'suggest' ? 'direct' : 'suggest' } }], 'agent mode');
    });

    document.querySelectorAll('.ed-segbtn').forEach((b) => b.addEventListener('click', () => { S.assetsMode = b.dataset.assets; renderAssets(); }));
    $('edAssetList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-addasset]');
      if (b) addAsset(b.dataset.addasset).catch((err) => { edStatus(err.message, 'err'); activity(err.message, 'err'); });
    });
    $('edImportBtn').addEventListener('click', () => importAsset());
    $('edImportPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); importAsset(); } });

    $('edPlay').addEventListener('click', () => togglePlay());
    $('edSeek').addEventListener('input', () => setCurrentTime(Number($('edSeek').value)));
    $('edVolume').addEventListener('input', () => {
      if (S.master) S.master.gain.value = Number($('edVolume').value) || 0;
      syncPreview(true);
    });

    $('edTlScroll').addEventListener('pointerdown', onTlPointerDown);
    $('edTracks').addEventListener('click', (e) => {
      const sb = e.target.closest('[data-suggest-accept], [data-suggest-reject]');
      if (sb) {
        const accepting = sb.hasAttribute('data-suggest-accept');
        decideSuggestion(accepting ? sb.dataset.suggestAccept : sb.dataset.suggestReject, accepting);
        return;
      }
      onTrackClick(e).catch((err) => { activity(err.message, 'err'); edStatus(err.message, 'err'); });
    });
    $('edChatLog').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-perm-id]');
      if (!b) return;
      const card = S.chatMessages.find((m) => m.role === 'permission' && m.id === b.dataset.permId);
      if (card) { card.done = true; renderChat(); }
      try { await req('/api/permission', { method: 'POST', body: JSON.stringify({ id: b.dataset.permId, reply: b.dataset.permReply }) }); }
      catch (err) { chatPush('note', '✖ ' + err.message); }
    });
    $('edChatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('edChatInput');
      const text = String(input.value || '').trim();
      if (!text || !S.project || S.chatStreaming) return;
      input.value = '';
      sendEditorChat(text);
    });
    $('edZoomIn').addEventListener('click', () => { S.pps = clamp(S.pps * 1.25, 4, 500); renderTracks(); renderPlayhead(); });
    $('edZoomOut').addEventListener('click', () => { S.pps = clamp(S.pps / 1.25, 4, 500); renderTracks(); renderPlayhead(); });
    $('edFit').addEventListener('click', () => {
      const scroll = $('edTlScroll');
      const w = Math.max(320, (scroll.clientWidth || 900) - LABEL_W - 4);
      S.pps = clamp(w / Math.max(10, projectDuration() || 10), 4, 500);
      renderTracks();
      renderPlayhead();
    });
    $('edSnap').addEventListener('change', () => { S.snap = $('edSnap').checked; });
    $('edAddTrackBtn').addEventListener('click', () => addTrack());
    $('edAddText').addEventListener('click', () => addText());

    $('edRenderBtn').addEventListener('click', () => { startRender().catch(() => {}); });
    $('edRenderStart').addEventListener('click', () => { startRender().catch(() => {}); });
    $('edExportList').addEventListener('click', (e) => {
      if (e.target.closest('[data-render-cancel]')) cancelRender().catch(() => {});
    });
    $('edProps').addEventListener('change', (e) => onPropsChange(e).catch((err) => { activity(err.message, 'err'); edStatus(err.message, 'err'); }));
    $('edProps').addEventListener('click', (e) => onPropsClick(e).catch((err) => { activity(err.message, 'err'); edStatus(err.message, 'err'); }));
    $('edHistory').addEventListener('click', (e) => {
      const b = e.target.closest('[data-revert]');
      if (b) revertTo(Number(b.dataset.revert));
    });

    document.querySelectorAll('.ed-tab').forEach((b) => b.addEventListener('click', () => {
      const tab = b.dataset.edtab;
      S.tab = tab;
      document.querySelectorAll('.ed-tab').forEach((x) => x.classList.toggle('active', x === b));
      for (const [id, name] of [['edProps', 'props'], ['edHistory', 'history'], ['edChat', 'chat'], ['edAuto', 'auto'], ['edRenders', 'renders'], ['edActivity', 'activity']]) {
        const el = $(id);
        if (el) el.hidden = name !== tab;
      }
      if (tab === 'history') loadHistory().catch(() => {});
      if (tab === 'renders') loadRenders().catch(() => {});
    }));

    $('edPreviewEmpty').addEventListener('click', newProject);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', () => {
      if (!$('editorView').hidden) { renderTracks(); renderPlayhead(); drawOverlay(); }
    });
  }

  function init() {
    if (!$('editorView')) return;
    bind();
    renderActivity();
    renderAssets();
    renderChat();
    S.loaded = false;
  }

  window.editorStudio = {
    show: () => showView('editor'),
    open: async (id) => {
      showView('editor');
      for (let i = 0; i < 40 && S.loadingProject; i++) await new Promise((r) => setTimeout(r, 100));
      await loadProjects().catch(() => {});
      for (let i = 0; i < 40 && S.loadingProject; i++) await new Promise((r) => setTimeout(r, 100));
      return openProject(id);
    },
    refresh: () => loadProjects(),
    get project() { return S.project; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
