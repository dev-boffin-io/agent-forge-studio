'use strict';

// Auto-Forge → Editor hand-off. Instead of rendering straight away, the pipeline can lay its output
// (cuts, voiceover, music, a title card) out as a project of the multi-layer editor, so the person and the
// chat agent finish the video together on the same timeline (see lib/project.js, public/editor.js).

const projectLib = require('./project');

const MIN = 0.1;
const r3 = (n) => Math.round(Number(n) * 1000) / 1000;

// Editor text clips only carry a flat fill colour; map the kinetic look to its fill so words-mode
// captions (look "comic") stay yellow instead of turning white.
const LOOK_COLORS = { clean: '#ffffff', neon: '#ffffff', comic: '#ffe500', gold: '#d4af37', retro: '#ffffff' };
function overlayColor(ov) {
  const explicit = String((ov && ov.color) || '');
  if (/^#[0-9a-f]{6}$/i.test(explicit)) return explicit;
  return LOOK_COLORS[String((ov && ov.look) || 'clean')] || '';
}

/** project ids: lowercase, [a-z0-9_-], at most 64 chars */
function projectId(slug) {
  const stamp = Date.now().toString(36);
  const base = String(slug || 'video').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'video';
  return `af-${base}-${stamp}`.slice(0, 64);
}

/**
 * Build (and store) the editor project.
 * @param {object} o
 * @param {string} o.idea
 * @param {string} [o.slug]
 * @param {string} [o.script]
 * @param {{cuts?:Array<{file:string,start?:number,dur:number}>,total?:number,fps?:number}|null} [o.plan]
 * @param {string|null} [o.audio]          workspace-relative voiceover file
 * @param {number} [o.voiceDuration]
 * @param {{file?:string,volume?:number}|null} [o.music]
 * @param {Array<{text:string,start:number,end:number,style?:string}>} [o.overlays]
 *                                         animated phrases from lib/kinetic-text.js
 * @param {object} [o.cfg]
 * @param {object} [o.projects]            injectable project store (tests)
 * @returns the stored project snapshot
 */
function buildEditorProject({ id, idea, slug, script = '', plan = null, audio = null, voiceDuration = 0, music = null, overlays = [], cfg = {}, projects = projectLib } = {}) {
  const title = ((String(script).match(/^#\s+(.+)$/m) || [])[1] || String(idea || 'Video')).trim().slice(0, 100);
  const clips = [];
  let t = 0;
  for (const cut of (plan && Array.isArray(plan.cuts) ? plan.cuts : [])) {
    const dur = Number(cut.dur);
    if (!cut || !cut.file || !(dur >= MIN)) continue;
    const start = Math.max(0, Number(cut.start) || 0);
    clips.push({ trackId: 'video', file: cut.file, start: r3(t), in: r3(start), out: r3(start + dur), volume: 0, name: String(cut.file).split('/').pop() });
    t += dur;
  }
  const total = Math.max(t, Number(plan && plan.total) || 0, Number(voiceDuration) || 0, 3);
  if (audio) clips.push({ trackId: 'voice', file: audio, start: 0, in: 0, out: r3(Number(voiceDuration) > 0 ? voiceDuration : total), name: 'Voiceover' });
  if (music && music.file) clips.push({ trackId: 'music', file: music.file, start: 0, in: 0, out: r3(total), volume: music.volume != null ? Math.min(2, Math.max(0, Number(music.volume))) : 0.12, name: 'Music' });
  const phrases = (Array.isArray(overlays) ? overlays : []).filter((ov) => {
    const dur = Number(ov && ov.end) - Number(ov && ov.start);
    return ov && ov.text && dur >= MIN;
  });
  if (phrases.length) {
    // The auto plan already has the hook phrase at the top; a separate title card would overlap it.
    for (const ov of phrases) {
      const start = Math.max(0, Number(ov.start) || 0);
      const dur = r3(Number(ov.end) - start);
      const effects = { animation: String(ov.style || 'pop'), bg: '' };
      const color = overlayColor(ov);
      if (color) effects.color = color;
      clips.push({
        trackId: 'text', text: String(ov.text), start: r3(start), in: 0, out: dur,
        name: String(ov.style || 'Text'), effects,
      });
    }
  } else {
    clips.push({ trackId: 'text', text: title, start: 0, in: 0, out: 3, name: 'Title' });
  }

  const settings = { mode: 'direct' };
  if (cfg.videoAspect) settings.aspect = String(cfg.videoAspect);
  if (Number(cfg.videoResolution)) settings.resolution = Number(cfg.videoResolution);
  if (plan && Number(plan.fps)) settings.fps = Number(plan.fps);

  return projects.create({
    id: id || projectId(slug),
    name: `Auto: ${title}`.slice(0, 120),
    settings,
    clips,
    author: 'agent',
  });
}

module.exports = { buildEditorProject, projectId };
