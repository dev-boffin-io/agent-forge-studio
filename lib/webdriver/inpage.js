'use strict';

// In-page helper: selector engine + actionability probes. `install` is serialized with
// Function#toString and evaluated inside the page, so it must stay fully self-contained
// (no references to Node variables). It defines a non-enumerable `globalThis.__afs`.
//
// Selector forms (all pierce open shadow roots and same-origin iframes, chain with ` >> `):
//   css            "ytcp-button#upload button", "#id", "input[type=file]", "a:has-text(\"Next\")"
//   text=          text=Create (case-insensitive substring)  |  text="Create" (exact)  |  text=/re/i
//   role=          role=button[name="Create"]  (name is exact-first, then substring, case-insensitive)
//   aria-label=    aria-label=Upload videos  |  aria-label="Upload videos"
//   id= / data-testid=
//   xpath          //button[.='Create']  |  xpath=//button
//   nth=N / visible=true   — list filters usable after ` >> `
function install() {
  if (globalThis.__afs) return;
  const isEl = (n) => !!n && n.nodeType === 1;
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  // ---------- tree walking ----------
  function collectRoots(node, out) {
    let els;
    try { els = node.querySelectorAll('*'); } catch (e) { return out; }
    for (const el of els) {
      if (el.shadowRoot) { out.push(el.shadowRoot); collectRoots(el.shadowRoot, out); }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try { d = el.contentDocument; } catch (e) { d = null; }
        if (d && d.documentElement) { out.push(d); collectRoots(d, out); }
      }
    }
    return out;
  }
  function descendantRoots(node) {
    const out = [node];
    if (isEl(node)) {
      if (node.shadowRoot) { out.push(node.shadowRoot); collectRoots(node.shadowRoot, out); }
      if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
        let d = null;
        try { d = node.contentDocument; } catch (e) { d = null; }
        if (d && d.documentElement) { out.push(d); collectRoots(d, out); }
      }
    }
    collectRoots(node, out);
    return out;
  }
  function allElements(scope) {
    const out = [];
    for (const root of descendantRoots(scope)) {
      let list;
      try { list = root.querySelectorAll('*'); } catch (e) { continue; }
      for (const el of list) out.push(el);
    }
    return out;
  }
  const parentOf = (n) => n.parentNode || n.host || null;

  // ---------- visibility / geometry ----------
  function isVisible(el) {
    if (!isEl(el)) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (!view) return false;
    const cs = view.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    for (const r of el.getClientRects()) if (r.width > 0 && r.height > 0) return true;
    return false;
  }
  function frameOffset(el) {
    let x = 0, y = 0;
    let win = el.ownerDocument.defaultView;
    for (let i = 0; i < 12 && win && win !== win.top; i++) {
      let fe = null;
      try { fe = win.frameElement; } catch (e) { fe = null; }
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      x += fr.left + (fe.clientLeft || 0);
      y += fr.top + (fe.clientTop || 0);
      win = win.parent;
    }
    return { x, y };
  }
  function firstRect(el) {
    for (const r of el.getClientRects()) if (r.width > 0 && r.height > 0) return r;
    return el.getBoundingClientRect();
  }
  function boxOf(el) {
    const r = el.getBoundingClientRect();
    const o = frameOffset(el);
    return { x: r.left + o.x, y: r.top + o.y, width: r.width, height: r.height };
  }
  function deepFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }
  function composedContains(a, b) {
    for (let n = b; n; n = parentOf(n)) if (n === a) return true;
    return false;
  }
  function describe(el) {
    if (!isEl(el)) return '';
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return el.tagName.toLowerCase() + id + cls;
  }

  // ---------- text / role / name ----------
  function textOf(el, cache) {
    if (cache.has(el)) return cache.get(el);
    const tag = el.tagName;
    let t = '';
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') { cache.set(el, ''); return ''; }
    if (tag === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) t = el.value || '';
    else {
      for (let n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) t += n.nodeValue;
        else if (n.nodeType === 1) t += textOf(n, cache);
      }
      if (el.shadowRoot) {
        for (let n = el.shadowRoot.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === 3) t += n.nodeValue;
          else if (n.nodeType === 1 && n.tagName !== 'SLOT' && n.tagName !== 'STYLE') t += textOf(n, cache);
        }
      }
    }
    cache.set(el, t);
    return t;
  }
  function unq(v) {
    v = String(v).trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.length >= 2 && v[v.length - 1] === q) {
      const inner = v.slice(1, -1);
      if (q === '"') { try { return JSON.parse('"' + inner + '"'); } catch (e) { return inner.replace(/\\"/g, '"'); } }
      return inner.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    }
    return v;
  }
  function parseTextSpec(v) {
    v = String(v).trim();
    let m = /^\/([\s\S]*)\/([a-z]*)$/.exec(v);
    if (m) { const re = new RegExp(m[1], m[2]); return (t) => re.test(t); }
    m = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(i|s)?$/.exec(v);
    if (m) {
      const want = norm(unq(m[1]));
      if (m[2] === 'i') { const w = want.toLowerCase(); return (t) => t.toLowerCase() === w; }
      return (t) => t === want;
    }
    const w = norm(v).toLowerCase();
    return (t) => t.toLowerCase().includes(w);
  }
  function pruneAncestors(matches) {
    const bad = new Set();
    for (const el of matches) for (let n = parentOf(el); n; n = parentOf(n)) bad.add(n);
    return matches.filter((e) => !bad.has(e));
  }
  function byText(test, scope) {
    const cache = new Map();
    const hits = [];
    for (const el of allElements(scope)) {
      if (el.tagName === 'HTML' || el.tagName === 'HEAD' || el.tagName === 'BODY') continue;
      if (test(norm(textOf(el, cache)))) hits.push(el);
    }
    return pruneAncestors(hits);
  }
  function roleOf(el) {
    const r = (el.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase();
    if (r) return r === 'presentation' || r === 'none' ? '' : r;
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case 'button': case 'summary': return 'button';
      case 'a': case 'area': return el.hasAttribute('href') ? 'link' : '';
      case 'input': {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'hidden') return '';
        if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
        return el.hasAttribute('list') ? 'combobox' : 'textbox';
      }
      case 'textarea': return 'textbox';
      case 'select': return (el.multiple || el.size > 1) ? 'listbox' : 'combobox';
      case 'option': return 'option';
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'heading';
      case 'img': return el.getAttribute('alt') === '' ? '' : 'img';
      case 'nav': return 'navigation';
      case 'ul': case 'ol': return 'list';
      case 'li': return 'listitem';
      case 'dialog': return 'dialog';
      case 'table': return 'table';
      case 'tr': return 'row';
      case 'td': return 'cell';
      case 'th': return 'columnheader';
      case 'main': return 'main';
      case 'header': return 'banner';
      case 'footer': return 'contentinfo';
      case 'aside': return 'complementary';
      case 'form': return 'form';
      case 'progress': return 'progressbar';
      case 'hr': return 'separator';
      default: return '';
    }
  }
  function nameCandidates(el) {
    const out = [];
    const add = (s) => { s = norm(s); if (s) out.push(s); };
    add(el.getAttribute('aria-label'));
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const root = el.getRootNode();
      add(lb.split(/\s+/).map((id) => {
        const n = (root && root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
        return n ? textOf(n, new Map()) : '';
      }).join(' '));
    }
    if (el.labels && el.labels.length) add(Array.from(el.labels).map((l) => textOf(l, new Map())).join(' '));
    if (el.tagName === 'IMG') add(el.getAttribute('alt'));
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) add(el.value);
    add(textOf(el, new Map()));
    add(el.getAttribute('title'));
    add(el.getAttribute('placeholder'));
    add(el.getAttribute('name'));
    return out;
  }
  function nameFilter(els, spec, exactOnly) {
    if (spec instanceof RegExp) return els.filter((e) => nameCandidates(e).some((c) => spec.test(c)));
    const want = norm(spec);
    const lw = want.toLowerCase();
    const exact = els.filter((e) => nameCandidates(e).some((c) => (exactOnly ? c === want : c.toLowerCase() === lw)));
    if (exact.length || exactOnly) return exact;
    return els.filter((e) => nameCandidates(e).some((c) => c.toLowerCase().includes(lw)));
  }
  function byRole(role, attrSrc, scope) {
    const attrs = {};
    const rx = /\[\s*([A-Za-z-]+)\s*(?:=\s*("(?:[^"\\]|\\.)*"i?|'(?:[^'\\]|\\.)*'i?|\/(?:[^\/\\]|\\.)*\/[a-z]*|[^\]\s]+))?\s*\]/g;
    let m;
    while ((m = rx.exec(attrSrc || ''))) attrs[m[1].toLowerCase()] = m[2] == null ? true : m[2];
    let els = allElements(scope).filter((e) => roleOf(e) === role && isVisible(e));
    if (attrs.name != null) {
      let spec = attrs.name;
      const exact = attrs.exact === true || attrs.exact === 'true';
      if (typeof spec === 'string') {
        const rm = /^\/([\s\S]*)\/([a-z]*)$/.exec(spec);
        if (rm) spec = new RegExp(rm[1], rm[2]);
        else {
          const ci = /["']i$/.test(spec);
          spec = unq(ci ? spec.slice(0, -1) : spec);
        }
      }
      els = nameFilter(els, spec, exact);
    }
    const bool = (k, fn) => { if (attrs[k] != null) { const want = attrs[k] === true || attrs[k] === 'true'; els = els.filter((e) => !!fn(e) === want); } };
    bool('disabled', (e) => e.disabled || e.getAttribute('aria-disabled') === 'true');
    bool('checked', (e) => e.checked || e.getAttribute('aria-checked') === 'true');
    bool('selected', (e) => e.selected || e.getAttribute('aria-selected') === 'true');
    bool('expanded', (e) => e.getAttribute('aria-expanded') === 'true');
    bool('pressed', (e) => e.getAttribute('aria-pressed') === 'true');
    return els;
  }

  // ---------- css (descendant combinators pierce shadow DOM) ----------
  function parseCss(css) {
    const alts = [];
    let cur = [], buf = '', comb = ' ', b = 0, p = 0, q = '', complex = false;
    const flush = () => { if (buf.trim()) cur.push({ comb, sel: buf.trim() }); buf = ''; comb = ' '; };
    for (let i = 0; i < css.length; i++) {
      const c = css[i];
      if (q) { buf += c; if (c === '\\') buf += css[++i] || ''; else if (c === q) q = ''; continue; }
      if (c === '"' || c === "'") { q = c; buf += c; continue; }
      if (c === '\\') { buf += c + (css[++i] || ''); continue; }
      if (c === '[') b++; else if (c === ']') b--; else if (c === '(') p++; else if (c === ')') p--;
      if (!b && !p) {
        if (c === ',') { flush(); if (cur.length) alts.push(cur); cur = []; continue; }
        if (c === '>') { flush(); comb = '>'; continue; }
        if (c === '+' || c === '~') { complex = true; buf += c; continue; }
        if (/\s/.test(c)) { if (buf.trim()) flush(); continue; }
      }
      buf += c;
    }
    flush();
    if (cur.length) alts.push(cur);
    return { alts, complex };
  }
  function matchStep(scope, sel, comb) {
    const out = [];
    try {
      if (comb === '>') {
        const kids = Array.from(scope.children || []);
        if (isEl(scope) && scope.shadowRoot) kids.push(...scope.shadowRoot.children);
        for (const k of kids) if (k.matches(sel)) out.push(k);
        return out;
      }
      for (const root of descendantRoots(scope)) for (const el of root.querySelectorAll(sel)) out.push(el);
    } catch (e) {
      throw new Error('invalid selector: ' + sel);
    }
    return out;
  }
  function cssDeep(css, scope) {
    const { alts, complex } = parseCss(css);
    const out = [];
    const seen = new Set();
    const add = (e) => { if (!seen.has(e)) { seen.add(e); out.push(e); } };
    if (complex) {
      try { for (const root of descendantRoots(scope)) for (const el of root.querySelectorAll(css)) add(el); }
      catch (e) { throw new Error('invalid selector: ' + css); }
      return out;
    }
    for (const alt of alts) {
      let cands = [scope];
      for (const step of alt) {
        const next = [];
        const s2 = new Set();
        for (const c of cands) for (const e of matchStep(c, step.sel, step.comb)) if (!s2.has(e)) { s2.add(e); next.push(e); }
        cands = next;
        if (!cands.length) break;
      }
      for (const e of cands) add(e);
    }
    return out;
  }
  function extractPseudos(sel) {
    const filters = [];
    const rx = /:(text-matches|text-is|has-text|text|visible)(?:\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*(?:,\s*(?:"([^"]*)"|'([^']*)'))?\s*\))?/g;
    const css = sel.replace(rx, (m, name, d, s, fd, fs) => {
      filters.push({ name, arg: d != null ? unq('"' + d + '"') : (s != null ? unq("'" + s + "'") : ''), flags: fd != null ? fd : (fs != null ? fs : '') });
      return '';
    });
    return { css: css.trim() || '*', filters };
  }
  function applyFilters(list, filters) {
    let cur = list;
    const cache = new Map();
    for (const f of filters) {
      if (f.name === 'visible') { cur = cur.filter(isVisible); continue; }
      const text = (e) => norm(textOf(e, cache));
      if (f.name === 'has-text') { const w = norm(f.arg).toLowerCase(); cur = cur.filter((e) => text(e).toLowerCase().includes(w)); }
      else if (f.name === 'text') { const w = norm(f.arg).toLowerCase(); cur = pruneAncestors(cur.filter((e) => text(e).toLowerCase().includes(w))); }
      else if (f.name === 'text-is') { const w = norm(f.arg); cur = pruneAncestors(cur.filter((e) => text(e) === w)); }
      else if (f.name === 'text-matches') { const re = new RegExp(f.arg, f.flags); cur = cur.filter((e) => re.test(text(e))); }
    }
    return cur;
  }

  function xpath(expr, scope) {
    const doc = scope.nodeType === 9 ? scope : scope.ownerDocument || document;
    let e = String(expr).trim();
    if (scope.nodeType !== 9 && e.startsWith('/')) e = '.' + e;
    const res = doc.evaluate(e, scope, null, 7, null);
    const out = [];
    for (let i = 0; i < res.snapshotLength; i++) { const n = res.snapshotItem(i); if (isEl(n)) out.push(n); }
    return out;
  }
  function attrMatch(name, want, scope) {
    const els = matchStep(scope, '[' + name + ']', ' ');
    const w = norm(want).toLowerCase();
    const exact = els.filter((e) => norm(e.getAttribute(name)).toLowerCase() === w);
    return exact.length ? exact : els.filter((e) => norm(e.getAttribute(name)).toLowerCase().includes(w));
  }

  // ---------- selector entry points ----------
  function splitChain(sel) {
    const parts = [];
    let buf = '', q = '', b = 0, p = 0;
    for (let i = 0; i < sel.length; i++) {
      const c = sel[i];
      if (q) { buf += c; if (c === '\\') buf += sel[++i] || ''; else if (c === q) q = ''; continue; }
      if (c === '"' || c === "'") { q = c; buf += c; continue; }
      if (c === '[') b++; else if (c === ']') b--; else if (c === '(') p++; else if (c === ')') p--;
      if (!b && !p && c === '>' && sel[i + 1] === '>') { parts.push(buf.trim()); buf = ''; i++; continue; }
      buf += c;
    }
    parts.push(buf.trim());
    return parts.filter(Boolean);
  }
  function evalSingle(part, scope) {
    let m;
    if (/^\(?\/\//.test(part) || /^xpath=/i.test(part)) return xpath(part.replace(/^xpath=/i, ''), scope);
    if ((m = /^text=([\s\S]*)$/i.exec(part))) return byText(parseTextSpec(m[1]), scope);
    if ((m = /^role=([A-Za-z-]+)([\s\S]*)$/i.exec(part))) return byRole(m[1].toLowerCase(), m[2], scope);
    if ((m = /^aria-label=([\s\S]*)$/i.exec(part))) return attrMatch('aria-label', unq(m[1]), scope);
    if ((m = /^(id|data-testid|data-test-id|data-test)=([\s\S]*)$/i.exec(part))) {
      const name = m[1].toLowerCase(), want = unq(m[2]);
      return matchStep(scope, '[' + name + ']', ' ').filter((e) => e.getAttribute(name) === want);
    }
    const { css, filters } = extractPseudos(part);
    return applyFilters(cssDeep(css, scope), filters);
  }
  function queryAll(selector, root) {
    const parts = splitChain(String(selector));
    let current = [root || document];
    for (const part of parts) {
      let m;
      if ((m = /^nth=(-?\d+)$/.exec(part))) {
        const i = +m[1];
        const el = i < 0 ? current[current.length + i] : current[i];
        current = el ? [el] : [];
        continue;
      }
      if ((m = /^visible=(true|false)$/.exec(part))) { const want = m[1] === 'true'; current = current.filter((e) => isEl(e) && isVisible(e) === want); continue; }
      const next = [];
      const seen = new Set();
      for (const scope of current) for (const e of evalSingle(part, scope)) if (!seen.has(e)) { seen.add(e); next.push(e); }
      current = next;
      if (!current.length) break;
    }
    return current.filter(isEl);
  }
  // idx: 'first' → first *visible* match (else first match) · n → n-th match · negative → from the end
  function pick(selector, idx) {
    const list = queryAll(selector);
    let el;
    if (idx === 'first' || idx == null) el = list.find(isVisible) || list[0] || null;
    else if (idx < 0) el = list[list.length + idx] || null;
    else el = list[idx] || null;
    return { el, count: list.length };
  }
  function info(selector, idx) {
    const { el, count } = pick(selector, idx);
    if (!el) return { count, found: false, visible: false };
    return { count, found: true, visible: isVisible(el), box: boxOf(el), tag: el.tagName.toLowerCase() };
  }
  function prepClick(selector, idx) {
    const { el } = pick(selector, idx);
    if (!el) return { state: 'notfound' };
    if (!isVisible(el)) return { state: 'hidden' };
    const vw = window.innerWidth, vh = window.innerHeight;
    let b = boxOf(el);
    if (b.y < 0 || b.x < 0 || b.y + b.height > vh || b.x + b.width > vw) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      b = boxOf(el);
    }
    const r = firstRect(el);
    const o = frameOffset(el);
    const rx = r.left + o.x, ry = r.top + o.y;
    const x1 = Math.max(rx, 0), x2 = Math.min(rx + r.width, vw);
    const y1 = Math.max(ry, 0), y2 = Math.min(ry + r.height, vh);
    if (x2 <= x1 || y2 <= y1) return { state: 'hidden' };
    const x = (x1 + x2) / 2, y = (y1 + y2) / 2;
    if (el.ownerDocument === document) {
      const hit = deepFromPoint(x, y);
      if (!hit || !composedContains(el, hit)) return { state: 'obscured', by: describe(hit), x, y, box: b };
    }
    return { state: 'ok', x, y, box: b };
  }
  function selectOption(el, spec) {
    if (!el || el.tagName !== 'SELECT') throw new Error('element is not a <select>');
    const opts = Array.from(el.options);
    const want = Array.isArray(spec) ? spec : [spec];
    const chosen = [];
    for (const w of want) {
      let o = null;
      if (typeof w === 'string') o = opts.find((x) => x.value === w) || opts.find((x) => norm(x.label || x.textContent) === norm(w));
      else if (w && w.label != null) o = opts.find((x) => norm(x.label || x.textContent) === norm(w.label));
      else if (w && w.value != null) o = opts.find((x) => x.value === w.value);
      else if (w && w.index != null) o = opts[w.index];
      if (!o) throw new Error('did not find some options');
      chosen.push(o);
    }
    if (el.multiple) for (const o of opts) o.selected = chosen.includes(o);
    else el.selectedIndex = chosen[0].index;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return chosen.map((o) => o.value);
  }

  Object.defineProperty(globalThis, '__afs', {
    value: { queryAll, pick, info, prepClick, selectOption, isVisible, textOf, norm, describe },
    enumerable: false, configurable: true,
  });
}

/** Source that (re)installs the helper when the page does not have it yet. */
const INSTALL_SNIPPET = `if(!globalThis.__afs){(${install.toString()})();}`;

module.exports = { install, INSTALL_SNIPPET };
