'use strict';

// Key tables shared by the CDP and BiDi back-ends.
//   vk  = Windows virtual-key code (CDP), wd = WebDriver key code point (BiDi), text = char typed.

const NAMED = {
  Enter:      { key: 'Enter',      code: 'Enter',      vk: 13,  text: '\r', wd: '\uE007' },
  Tab:        { key: 'Tab',        code: 'Tab',        vk: 9,   wd: '\uE004' },
  Escape:     { key: 'Escape',     code: 'Escape',     vk: 27,  wd: '\uE00C' },
  Backspace:  { key: 'Backspace',  code: 'Backspace',  vk: 8,   wd: '\uE003' },
  Delete:     { key: 'Delete',     code: 'Delete',     vk: 46,  wd: '\uE017' },
  Insert:     { key: 'Insert',     code: 'Insert',     vk: 45,  wd: '\uE016' },
  ArrowLeft:  { key: 'ArrowLeft',  code: 'ArrowLeft',  vk: 37,  wd: '\uE012' },
  ArrowUp:    { key: 'ArrowUp',    code: 'ArrowUp',    vk: 38,  wd: '\uE013' },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39,  wd: '\uE014' },
  ArrowDown:  { key: 'ArrowDown',  code: 'ArrowDown',  vk: 40,  wd: '\uE015' },
  Home:       { key: 'Home',       code: 'Home',       vk: 36,  wd: '\uE011' },
  End:        { key: 'End',        code: 'End',        vk: 35,  wd: '\uE010' },
  PageUp:     { key: 'PageUp',     code: 'PageUp',     vk: 33,  wd: '\uE00E' },
  PageDown:   { key: 'PageDown',   code: 'PageDown',   vk: 34,  wd: '\uE00F' },
  Space:      { key: ' ',          code: 'Space',      vk: 32,  text: ' ', wd: ' ' },
};
for (let i = 1; i <= 12; i++) NAMED['F' + i] = { key: 'F' + i, code: 'F' + i, vk: 111 + i, wd: String.fromCharCode(0xE030 + i) };

const MODIFIERS = {
  Alt:     { key: 'Alt',     code: 'AltLeft',     vk: 18, location: 1, wd: '\uE00A', bit: 1 },
  Control: { key: 'Control', code: 'ControlLeft', vk: 17, location: 1, wd: '\uE009', bit: 2 },
  Meta:    { key: 'Meta',    code: 'MetaLeft',    vk: 91, location: 1, wd: '\uE03D', bit: 4 },
  Shift:   { key: 'Shift',   code: 'ShiftLeft',   vk: 16, location: 1, wd: '\uE008', bit: 8 },
};

const ALIASES = {
  esc: 'Escape', return: 'Enter', enter: 'Enter', del: 'Delete', delete: 'Delete', backspace: 'Backspace',
  tab: 'Tab', space: 'Space', ' ': 'Space', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert', escape: 'Escape',
};
const MOD_ALIASES = {
  control: 'Control', ctrl: 'Control', alt: 'Alt', option: 'Alt', shift: 'Shift',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', win: 'Meta', windows: 'Meta',
  controlormeta: process.platform === 'darwin' ? 'Meta' : 'Control',
};

const PUNCT = {
  ' ': ['Space', 32], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], ';': ['Semicolon', 186],
  "'": ['Quote', 222], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  '-': ['Minus', 189], '=': ['Equal', 187], '`': ['Backquote', 192],
};

/** Definition for one typed character. */
function charDef(ch) {
  const def = { key: ch, code: '', vk: 0, text: ch, wd: ch };
  if (/^[a-z]$/i.test(ch)) { def.code = 'Key' + ch.toUpperCase(); def.vk = ch.toUpperCase().charCodeAt(0); }
  else if (/^[0-9]$/.test(ch)) { def.code = 'Digit' + ch; def.vk = ch.charCodeAt(0); }
  else if (PUNCT[ch]) { def.code = PUNCT[ch][0]; def.vk = PUNCT[ch][1]; }
  return def;
}

/**
 * "ControlOrMeta+a" → { mods: ['Control'], main: def }.
 * A lone modifier ("Shift") is allowed: it becomes the main key.
 */
function parseChord(spec) {
  const raw = String(spec == null ? '' : spec);
  if (!raw) throw new Error('empty key');
  // split on '+' but keep a literal '+' key ("Control++")
  const parts = [];
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '+' && cur !== '') { parts.push(cur); cur = ''; continue; }
    cur += raw[i];
  }
  if (cur !== '') parts.push(cur);
  const mainName = parts.pop();
  const mods = [];
  for (const p of parts) {
    const m = MOD_ALIASES[p.toLowerCase()];
    if (!m) throw new Error(`unknown modifier "${p}" in key "${raw}"`);
    if (!mods.includes(m)) mods.push(m);
  }
  const lower = mainName.toLowerCase();
  let main;
  if (ALIASES[lower] || ALIASES[mainName]) main = NAMED[ALIASES[lower] || ALIASES[mainName]];
  else if (NAMED[mainName]) main = NAMED[mainName];
  else if (/^f([1-9]|1[0-2])$/i.test(mainName)) main = NAMED[mainName.toUpperCase()];
  else if (MOD_ALIASES[lower] && !parts.length) { const m = MOD_ALIASES[lower]; return { mods: [], main: { ...MODIFIERS[m], text: undefined }, isModifier: true }; }
  else if (Array.from(mainName).length === 1) main = charDef(mainName);
  else throw new Error(`unknown key "${mainName}"`);
  return { mods, main };
}

/** Edit commands Chrome needs for shortcuts sent through CDP (it will not run them from raw key events). */
const SHORTCUT_COMMANDS = { a: ['selectAll'], c: ['copy'], x: ['cut'], v: ['paste'], z: ['undo'], y: ['redo'] };

/** Split text into user-perceived characters (emoji / combining marks stay together). */
function graphemes(text) {
  const s = String(text);
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s), (x) => x.segment);
  }
  return Array.from(s);
}

module.exports = { NAMED, MODIFIERS, parseChord, charDef, SHORTCUT_COMMANDS, graphemes };
