'use strict';

// Tool-call arguments arrive as a JSON string from most providers, but models occasionally emit
// a near-JSON payload (code fence, trailing comma, Python literal, misspelled boolean). Repair the
// common cases here so a tiny formatting slip does not waste a whole turn. Anything that is still
// ambiguous is rejected with a short hint instead of being guessed at.

const LITERALS = {
  true: 'true', false: 'false', null: 'null',
  True: 'true', False: 'false', None: 'null', TRUE: 'true', FALSE: 'false', NULL: 'null',
  ture: 'true', treu: 'true', tru: 'true',
  folse: 'false', falsoe: 'false', fasle: 'false', flase: 'false', fales: 'false',
  nul: 'null', nill: 'null', nil: 'null',
};

function stripFence(text) {
  const s = String(text).trim();
  const m = s.match(/^```(?:json|javascript|js)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1].trim() : s;
}

function scanValue(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function extractJson(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' || text[i] === '[') {
      const value = scanValue(text, i);
      if (value) return value;
    }
  }
  return null;
}

function repairTokens(text) {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i++; continue; }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      const word = text.slice(i, j);
      out += Object.prototype.hasOwnProperty.call(LITERALS, word) ? LITERALS[word] : word;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function repairJsonText(raw) {
  let text = stripFence(String(raw == null ? '' : raw));
  text = text.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/^\uFEFF/, '');
  text = repairTokens(text);
  text = stripTrailingCommas(text);
  return text;
}

function parseToolArguments(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') {
    if (Array.isArray(raw)) throw new Error('tool arguments must be a JSON object, not an array');
    if (Object.keys(raw).length === 1 && typeof raw._raw === 'string') return parseToolArguments(raw._raw);
    return raw;
  }
  if (typeof raw !== 'string') throw new Error('tool arguments must be a JSON object');
  const text = raw.trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch (first) {
    let repaired = repairJsonText(text);
    try { return JSON.parse(repaired); } catch { /* try extracting one value */ }
    const value = extractJson(repaired);
    if (value) {
      try { return JSON.parse(value); } catch { /* fall through */ }
    }
    const hint = 'Use a small/valid JSON object, or write it to a file and pass the path (scene_render supports "sceneFile").';
    throw new Error(`arguments are not valid JSON: ${first.message}. ${hint}`);
  }
}

function validateToolArguments(schema, value) {
  if (!schema || typeof schema !== 'object') return '';
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'arguments must be a JSON object';
  const missing = (schema.required || []).filter((key) => value[key] === undefined || value[key] === null);
  if (missing.length) return `missing required ${missing.length === 1 ? 'field' : 'fields'}: ${missing.join(', ')}`;
  const typeOk = (type, v) => {
    if (type === 'object') return v && typeof v === 'object' && !Array.isArray(v);
    if (type === 'array') return Array.isArray(v);
    if (type === 'integer') return Number.isInteger(v);
    if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
    if (type === 'string') return typeof v === 'string';
    if (type === 'boolean') return typeof v === 'boolean';
    return true;
  };
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    if (value[key] === undefined || value[key] === null || !prop || !prop.type) continue;
    if (!typeOk(prop.type, value[key])) return `field "${key}" must be ${prop.type}`;
  }
  return '';
}

module.exports = { parseToolArguments, validateToolArguments, repairJsonText };
