'use strict';

// Blender presets — ready-made 3D shots for models that cannot be trusted to write a long scene JSON.
// The model picks a preset and 3-6 simple options; this module returns the full `scene` that workers/blender
// understands (validated by workers/blender/core.py validate_scene: the test-suite checks that every preset
// passes it). Z is up, units are metres, rotations are degrees.

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;
const SHAPES = ['sphere', 'cube', 'torus', 'monkey', 'cone', 'cylinder'];

function hex(value, fallback, label) {
  if (value == null || value === '') return fallback;
  const v = String(value).trim();
  if (!HEX.test(v)) throw new Error(`${label} "${value}" is not a colour. Fix: use a hex string like "#ff8800".`);
  return v.startsWith('#') ? v : '#' + v;
}

function shapeOf(value, fallback) {
  const v = String(value || fallback).toLowerCase();
  if (!SHAPES.includes(v)) throw new Error(`shape "${value}" is not one of ${SHAPES.join(', ')}. Fix: pick one of them, or pass \`file\` (a .glb) for your own model.`);
  return v;
}

/** frames of a shot: 1-based, `end` is the last frame. */
function frames(o) { return { start: 1, end: Math.max(2, Math.round(o.duration * o.fps)) }; }

/** A mid-brightness ground colour that keeps the subject readable on any background. */
const floorFor = (bg) => (bg === '#ffffff' ? '#d8d8d8' : '#1b2238');

function subject(o, extra = {}) {
  if (o.file) return { type: 'import', name: 'subject', file: o.file, location: [0, 0, 0], ...extra };
  return { type: shapeOf(o.shape, 'sphere'), name: 'subject', location: [0, 0, 1], color: o.color, metallic: 0.2, roughness: 0.25, ...extra };
}

const PRESETS = {
  'orb-reveal': {
    summary: 'A glowing sphere on a dark floor; the camera pushes in with a shallow depth of field. Good opener / teaser. Options: color, background.',
    build(o) {
      const f = frames(o);
      return {
        background: o.background, ground: { color: floorFor(o.background), roughness: 0.3 },
        objects: [{ type: 'sphere', name: 'orb', location: [0, 0, 1], size: 1, color: o.color, emission: o.color, emissionStrength: 6 }],
        lights: [{ type: 'area', location: [3, -3, 5], lookAt: [0, 0, 1], energy: 600 }],
        camera: { lens: 40, lookAt: [0, 0, 1], dof: { fstop: 2.2, focusObject: 'orb' },
          animate: [{ frame: f.start, location: [9, -9, 4] }, { frame: f.end, location: [4, -4, 2] }] },
      };
    },
  },
  turntable: {
    summary: 'One object (shape: sphere|cube|torus|monkey|cone|cylinder, or file: a .glb) on a floor while the camera circles it once. Good for a product / subject. Options: shape, file, color, background.',
    build(o) {
      const f = frames(o);
      return {
        background: o.background, ground: { color: floorFor(o.background), roughness: 0.4 },
        objects: [subject(o)],
        lights: [{ type: 'area', name: 'key', location: [4, -4, 6], lookAt: [0, 0, 1], energy: 700 },
          { type: 'point', name: 'rim', location: [-4, 4, 3], energy: 400, color: o.accent }],
        camera: { lens: 45, lookAt: [0, 0, 1], orbit: { center: [0, 0, 1], radius: 7, height: 3, startDeg: 0, endDeg: 360, startFrame: f.start, endFrame: f.end } },
      };
    },
  },
  'title-3d': {
    summary: 'Extruded 3D text with a slow push-in. `text` is required. Latin letters only unless `font` (a .ttf with that script) is given; for Bengali/Hindi prefer layer_render. Options: text, color, accent, background, font.',
    build(o) {
      if (!o.text) throw new Error('title-3d needs `text` (a short title). Fix: pass text:"My Title".');
      if ([...o.text].some((c) => c.charCodeAt(0) > 127) && !o.font) {
        throw new Error('title-3d: this text has non-Latin letters and Blender\'s default font cannot draw them. Fix: pass `font` (a .ttf file that has the script), or use another preset and add the words with layer_render.');
      }
      const f = frames(o);
      const len = [...o.text].length;
      const size = Math.max(0.6, Math.min(1.6, 9 / Math.max(6, len)));
      return {
        background: o.background, ground: { color: floorFor(o.background), roughness: 0.2, metallic: 0.3 },
        objects: [{ type: 'text', name: 'title', text: o.text, size, extrude: 0.18, location: [0, 0, size * 0.6], rotation: [90, 0, 0], color: o.color, metallic: 0.8, roughness: 0.2, ...(o.font ? { font: o.font } : {}) }],
        lights: [{ type: 'area', name: 'key', location: [0, -6, 6], lookAt: [0, 0, 1], energy: 900 },
          { type: 'point', name: 'accent', location: [-5, -3, 2], energy: 500, color: o.accent }],
        camera: { lens: 35, lookAt: [0, 0, size * 0.6], animate: [{ frame: f.start, location: [2, -12, 3] }, { frame: f.end, location: [0, -7, 2] }] },
      };
    },
  },
  'pillars-flythrough': {
    summary: 'A corridor of glowing pillars; the camera flies straight through. Good for "journey / tech / tunnel" moments. Options: color, accent, background.',
    build(o) {
      const f = frames(o);
      const objects = [];
      for (let i = 0; i < 8; i += 1) {
        const y = i * 6;
        objects.push({ type: 'cylinder', name: `pl-${i}`, size: 0.5, depth: 6, location: [-3, y, 3], color: i % 2 ? o.color : o.accent, emission: i % 2 ? o.color : o.accent, emissionStrength: 3 });
        objects.push({ type: 'cylinder', name: `pr-${i}`, size: 0.5, depth: 6, location: [3, y, 3], color: i % 2 ? o.accent : o.color, emission: i % 2 ? o.accent : o.color, emissionStrength: 3 });
      }
      return {
        background: o.background, ground: { color: floorFor(o.background), roughness: 0.15, metallic: 0.4 },
        objects,
        lights: [{ type: 'sun', rotation: [60, 0, 20], energy: 1.5 }],
        camera: { lens: 28, lookAt: [0, 40, 2], animate: [{ frame: f.start, location: [0, -4, 2], lookAt: [0, 20, 2] }, { frame: f.end, location: [0, 38, 2], lookAt: [0, 60, 2] }] },
      };
    },
  },
  'floating-shapes': {
    summary: 'Five coloured shapes bobbing in the air while the camera drifts around them. Good for abstract / calm backgrounds under narration. Options: color, accent, background.',
    build(o) {
      const f = frames(o);
      const mid = Math.round((f.start + f.end) / 2);
      const kinds = ['sphere', 'torus', 'cube', 'cone', 'monkey'];
      const objects = kinds.map((type, i) => {
        const x = (i - 2) * 2.4;
        const z = 1.5 + (i % 2) * 0.8;
        return { type, name: `s${i}`, location: [x, 0, z], size: 0.8, color: i % 2 ? o.accent : o.color, metallic: 0.3, roughness: 0.3,
          rotation: [0, 0, i * 20], animate: [{ frame: f.start, location: [x, 0, z] }, { frame: mid, location: [x, 0, z + 0.9] }, { frame: f.end, location: [x, 0, z] }], interpolation: 'BEZIER' };
      });
      return {
        background: o.background, ground: { color: floorFor(o.background), roughness: 0.5 },
        objects,
        lights: [{ type: 'area', location: [0, -6, 7], lookAt: [0, 0, 1.5], energy: 900 }, { type: 'point', location: [-6, 3, 3], energy: 400, color: o.accent }],
        camera: { lens: 35, lookAt: [0, 0, 1.8], orbit: { center: [0, 0, 1.8], radius: 11, height: 3.5, startDeg: -25, endDeg: 25, startFrame: f.start, endFrame: f.end } },
      };
    },
  },
  'spotlight-stage': {
    summary: 'A dark stage with one spotlight on a single subject (shape or .glb file) and a slow camera drift. Good for a reveal or a dramatic product moment. Options: shape, file, color, background.',
    build(o) {
      const f = frames(o);
      return {
        background: o.background === '#0b1020' ? '#05060a' : o.background, ground: { color: '#14161f', roughness: 0.25, metallic: 0.2 },
        objects: [subject(o)],
        lights: [{ type: 'spot', name: 'beam', location: [0, -2, 8], lookAt: [0, 0, 1], energy: 3000, spotSize: 40, color: '#fff4e0' },
          { type: 'point', name: 'fill', location: [-5, -5, 2], energy: 80, color: o.accent }],
        camera: { lens: 50, lookAt: [0, 0, 1], dof: { fstop: 2.8, focusObject: 'subject' },
          animate: [{ frame: f.start, location: [-4, -9, 2.5] }, { frame: f.end, location: [4, -8, 2.0] }] },
      };
    },
  },
};

function listPresets() {
  return Object.entries(PRESETS).map(([name, p]) => ({ name, summary: p.summary }));
}

/**
 * @param {string} name preset name
 * @param {{duration?:number, fps?:number, color?:string, accent?:string, background?:string, shape?:string, file?:string, font?:string, text?:string}} [opts]
 *        `file` / `font` must already be absolute paths.
 * @returns {{scene:object, duration:number, fps:number, preset:string}}
 */
function buildPreset(name, opts = {}) {
  const key = String(name || '').toLowerCase().trim();
  const p = PRESETS[key];
  if (!p) throw new Error(`unknown preset "${name}". Fix: use one of ${Object.keys(PRESETS).join(', ')} (preset "list" shows what each does).`);
  const duration = Number(opts.duration) > 0 ? Math.min(120, Number(opts.duration)) : 4;
  const fps = Number(opts.fps) > 0 ? Math.min(60, Math.round(Number(opts.fps))) : 24;
  const o = {
    duration, fps,
    color: hex(opts.color, '#ffb347', 'color'),
    accent: hex(opts.accent, '#4aa3ff', 'accent'),
    background: hex(opts.background, '#0b1020', 'background'),
    shape: opts.shape, file: opts.file || undefined, font: opts.font || undefined,
    text: opts.text != null ? String(opts.text).trim() : '',
  };
  if (o.shape != null) shapeOf(o.shape, 'sphere');
  return { scene: p.build(o), duration, fps, preset: key };
}

module.exports = { PRESETS, SHAPES, listPresets, buildPreset };
