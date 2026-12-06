'use strict';
/**
 * Dependency-free PDF text extractor (used to turn quiz PDFs into editable quizzes).
 * Supports: classic and compressed (object stream) PDFs, Flate / ASCII85 / ASCIIHex filters,
 * simple fonts (WinAnsi / Differences), Type0/CID fonts with ToUnicode maps, form XObjects,
 * text colour (so "correct answers in green" can be detected) and layout (line reconstruction).
 * Not supported: scanned/image-only PDFs (no OCR), encrypted PDFs.
 * extractPdf(buffer) -> { pages: [[{text, green}]], warnings: [] }
 */
const zlib = require('zlib');

const MAX_INFLATE = 40e6;
const MAX_PAGES = 300;

class Name { constructor(n) { this.n = n; } }
class Ref { constructor(n, g) { this.n = n; this.g = g; } }
class PStr { constructor(b) { this.b = b; } }

const isWs = (c) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelim = (c) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

function skipWs(b, i) {
  for (;;) {
    while (i < b.length && isWs(b[i])) i++;
    if (b[i] === 0x25) { while (i < b.length && b[i] !== 0x0a && b[i] !== 0x0d) i++; } else break;
  }
  return i;
}
function parseName(b, i) {
  let j = i + 1, s = '';
  while (j < b.length && !isWs(b[j]) && !isDelim(b[j])) {
    if (b[j] === 0x23 && j + 2 < b.length && /^[0-9A-Fa-f]{2}$/.test(b.toString('latin1', j + 1, j + 3))) { s += String.fromCharCode(parseInt(b.toString('latin1', j + 1, j + 3), 16)); j += 3; }
    else s += String.fromCharCode(b[j++]);
  }
  return { v: new Name(s), i: j };
}
function parseLiteral(b, i) {
  const out = [];
  let depth = 1; i++;
  while (i < b.length && depth > 0) {
    const c = b[i++];
    if (c === 0x5c) {
      const e = b[i++];
      if (e === 0x6e) out.push(10); else if (e === 0x72) out.push(13); else if (e === 0x74) out.push(9);
      else if (e === 0x62) out.push(8); else if (e === 0x66) out.push(12);
      else if (e >= 0x30 && e <= 0x37) {
        let v = e - 0x30, n = 1;
        while (n < 3 && b[i] >= 0x30 && b[i] <= 0x37) { v = v * 8 + (b[i++] - 0x30); n++; }
        out.push(v & 255);
      } else if (e === 0x0d) { if (b[i] === 0x0a) i++; } else if (e === 0x0a) { /* continuation */ } else out.push(e);
    } else if (c === 0x28) { depth++; out.push(c); } else if (c === 0x29) { depth--; if (depth > 0) out.push(c); } else out.push(c);
  }
  return { v: new PStr(Buffer.from(out)), i };
}
function parseHex(b, i) {
  let j = i + 1, hex = '';
  while (j < b.length && b[j] !== 0x3e) { const ch = String.fromCharCode(b[j]); if (/[0-9A-Fa-f]/.test(ch)) hex += ch; j++; }
  if (hex.length % 2) hex += '0';
  return { v: new PStr(Buffer.from(hex, 'hex')), i: j + 1 };
}
function parseValue(b, i, allowRef = true, depth = 0) {
  if (depth > 40) throw new Error('nesting too deep');
  i = skipWs(b, i);
  if (i >= b.length) throw new Error('unexpected end');
  const c = b[i];
  if (c === 0x3c && b[i + 1] === 0x3c) {
    i += 2;
    const d = new Map();
    for (;;) {
      i = skipWs(b, i);
      if (i >= b.length) throw new Error('unterminated dict');
      if (b[i] === 0x3e && b[i + 1] === 0x3e) { i += 2; break; }
      if (b[i] !== 0x2f) { i++; continue; }
      const k = parseName(b, i);
      const v = parseValue(b, k.i, allowRef, depth + 1);
      d.set(k.v.n, v.v); i = v.i;
    }
    return { v: d, i };
  }
  if (c === 0x5b) {
    i++;
    const a = [];
    for (;;) {
      i = skipWs(b, i);
      if (i >= b.length) throw new Error('unterminated array');
      if (b[i] === 0x5d) { i++; break; }
      const v = parseValue(b, i, allowRef, depth + 1);
      a.push(v.v); i = v.i;
    }
    return { v: a, i };
  }
  if (c === 0x2f) return parseName(b, i);
  if (c === 0x28) return parseLiteral(b, i);
  if (c === 0x3c) return parseHex(b, i);
  let j = i;
  while (j < b.length && !isWs(b[j]) && !isDelim(b[j])) j++;
  if (j === i) j = i + 1;
  const tok = b.toString('latin1', i, j);
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
    if (allowRef && /^\d+$/.test(tok)) {
      const m = /^\s+(\d+)\s+R(?![A-Za-z0-9])/.exec(b.toString('latin1', j, Math.min(b.length, j + 24)));
      if (m) return { v: new Ref(+tok, +m[1]), i: j + m[0].length };
    }
    return { v: parseFloat(tok), i: j };
  }
  if (tok === 'true') return { v: true, i: j };
  if (tok === 'false') return { v: false, i: j };
  if (tok === 'null') return { v: null, i: j };
  return { v: { kw: tok }, i: j };
}

// ---------- filters
function ascii85(buf) {
  let t = buf.toString('latin1').replace(/\s+/g, '');
  if (t.startsWith('<~')) t = t.slice(2);
  const end = t.indexOf('~>'); if (end >= 0) t = t.slice(0, end);
  const out = [];
  let grp = [];
  for (const ch of t) {
    if (ch === 'z' && grp.length === 0) { out.push(0, 0, 0, 0); continue; }
    const v = ch.charCodeAt(0) - 33;
    if (v < 0 || v > 84) continue;
    grp.push(v);
    if (grp.length === 5) {
      let n = 0; for (const d of grp) n = n * 85 + d;
      out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
      grp = [];
    }
  }
  if (grp.length > 1) {
    const k = grp.length;
    while (grp.length < 5) grp.push(84);
    let n = 0; for (const d of grp) n = n * 85 + d;
    const bytes = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    for (let i = 0; i < k - 1; i++) out.push(bytes[i]);
  }
  return Buffer.from(out);
}
function asciiHex(buf) {
  let h = buf.toString('latin1').replace(/[^0-9A-Fa-f>]/g, '');
  const e = h.indexOf('>'); if (e >= 0) h = h.slice(0, e);
  if (h.length % 2) h += '0';
  return Buffer.from(h, 'hex');
}
function inflate(buf) {
  const opts = { maxOutputLength: MAX_INFLATE, finishFlush: zlib.constants.Z_SYNC_FLUSH };
  try { return zlib.inflateSync(buf, opts); } catch { /* try raw */ }
  try { return zlib.inflateRawSync(buf.subarray(2), opts); } catch { return null; }
}

// ---------- document
function loadDocument(buf) {
  const s = buf.toString('latin1');
  if (/\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(s)) { const e = new Error('This PDF is password-protected. Remove the protection (or export an unprotected copy) and try again.'); e.code = 'ENCRYPTED'; throw e; }
  const objs = new Map();
  const re = /(\d+)[ \t\r\n]+(\d+)[ \t\r\n]+obj\b/g;
  let m;
  while ((m = re.exec(s))) {
    const num = +m[1];
    let i = m.index + m[0].length, val;
    try { const r = parseValue(buf, i); val = r.v; i = r.i; } catch { continue; }
    let stream = null;
    if (val instanceof Map) {
      let j = skipWs(buf, i);
      if (buf.toString('latin1', j, j + 6) === 'stream') {
        j += 6;
        if (buf[j] === 0x0d) j++;
        if (buf[j] === 0x0a) j++;
        const len = val.get('Length');
        let end = -1;
        if (typeof len === 'number' && len >= 0 && j + len <= buf.length && /^\s*endstream/.test(buf.toString('latin1', j + len, j + len + 12))) end = j + len;
        if (end < 0) {
          end = s.indexOf('endstream', j);
          if (end < 0) end = buf.length; else { if (buf[end - 1] === 0x0a) end--; if (buf[end - 1] === 0x0d) end--; }
        }
        stream = buf.subarray(j, end);
        re.lastIndex = Math.max(re.lastIndex, end);
      }
    }
    objs.set(num, { value: val, stream });
  }
  const doc = { objs };
  doc.resolve = (x) => { let n = 0; while (x instanceof Ref && n++ < 20) { const o = objs.get(x.n); x = o ? o.value : null; } return x; };
  doc.get = (d, k) => (d instanceof Map ? doc.resolve(d.get(k)) : null);
  doc.nameOf = (x) => { x = doc.resolve(x); return x instanceof Name ? x.n : null; };
  doc.decode = (obj) => {
    if (!obj || !obj.stream) return null;
    let data = obj.stream;
    let filters = doc.resolve(obj.value.get('Filter'));
    if (filters == null) return data;
    if (!Array.isArray(filters)) filters = [filters];
    for (const f of filters) {
      const n = doc.nameOf(f);
      if (n === 'FlateDecode' || n === 'Fl') data = inflate(data);
      else if (n === 'ASCII85Decode' || n === 'A85') data = ascii85(data);
      else if (n === 'ASCIIHexDecode' || n === 'AHx') data = asciiHex(data);
      else return null; // image / unsupported codec
      if (!data) return null;
    }
    return data;
  };
  // expand object streams
  for (const [, o] of [...objs]) {
    if (o.value instanceof Map && doc.nameOf(o.value.get('Type')) === 'ObjStm') {
      const data = doc.decode(o);
      if (!data) continue;
      const n = doc.resolve(o.value.get('N')), first = doc.resolve(o.value.get('First'));
      if (!Number.isInteger(n) || !Number.isInteger(first)) continue;
      const header = data.toString('latin1', 0, first).trim().split(/\s+/).map(Number);
      for (let k = 0; k < n; k++) {
        const on = header[k * 2], off = header[k * 2 + 1];
        if (!Number.isInteger(on) || !Number.isInteger(off)) continue;
        try { objs.set(on, { value: parseValue(data, first + off).v, stream: null }); } catch { /* skip */ }
      }
    }
  }
  return doc;
}

function collectPages(doc) {
  let root = null;
  for (const [, o] of doc.objs) if (o.value instanceof Map && doc.nameOf(o.value.get('Type')) === 'Catalog') { root = o.value; break; }
  const pages = [];
  const seen = new Set();
  const walk = (node, inherited, depth) => {
    node = doc.resolve(node);
    if (!(node instanceof Map) || depth > 30 || seen.has(node) || pages.length >= MAX_PAGES) return;
    seen.add(node);
    const res = node.has('Resources') ? doc.resolve(node.get('Resources')) : inherited;
    const kids = doc.resolve(node.get('Kids'));
    if (Array.isArray(kids) && doc.nameOf(node.get('Type')) !== 'Page') kids.forEach((k) => walk(k, res, depth + 1));
    else pages.push({ dict: node, resources: res });
  };
  if (root) walk(root.get('Pages'), null, 0);
  if (!pages.length) {
    [...doc.objs.entries()].filter(([, o]) => o.value instanceof Map && doc.nameOf(o.value.get('Type')) === 'Page').sort((a, b) => a[0] - b[0])
      .forEach(([, o]) => pages.push({ dict: o.value, resources: doc.resolve(o.value.get('Resources')) }));
  }
  return pages;
}

// ---------- fonts
const GLYPHS = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'", quoteright: '’', quoteleft: '‘',
  parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-', minus: '-', period: '.', slash: '/', colon: ':', semicolon: ';',
  less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', underscore: '_', grave: '`',
  braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', bullet: '•', endash: '–', emdash: '—', quotedblleft: '“', quotedblright: '”',
  ellipsis: '…', fi: 'fi', fl: 'fl', periodcentered: '·', degree: '°', copyright: '©', registered: '®', trademark: '™',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', nbspace: ' ', nonbreakingspace: ' ',
};
function glyphToChar(name) {
  if (GLYPHS[name] !== undefined) return GLYPHS[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  let m = /^uni([0-9A-Fa-f]{4})$/.exec(name); if (m) return String.fromCharCode(parseInt(m[1], 16));
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name); if (m) return String.fromCodePoint(parseInt(m[1], 16));
  return '';
}
const cp1252 = new TextDecoder('windows-1252');

function utf16be(hex) {
  let s = '';
  for (let i = 0; i + 3 < hex.length + 1; i += 4) s += String.fromCharCode(parseInt(hex.substr(i, 4).padEnd(4, '0'), 16));
  return s;
}
function parseCMap(text) {
  const map = new Map();
  let codeLen = 0;
  const cs = /begincodespacerange\s*<([0-9A-Fa-f]+)>/.exec(text);
  if (cs) codeLen = Math.max(1, Math.round(cs[1].length / 2));
  for (const blk of text.matchAll(/beginbfchar\s*([\s\S]*?)endbfchar/g)) {
    for (const p of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) map.set(parseInt(p[1], 16), utf16be(p[2]));
  }
  for (const blk of text.matchAll(/beginbfrange\s*([\s\S]*?)endbfrange/g)) {
    for (const p of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(p[1], 16), hi = Math.min(parseInt(p[2], 16), lo + 65535);
      if (p[3][0] === '<') {
        const dst = utf16be(p[3].slice(1, -1));
        for (let c = lo; c <= hi; c++) map.set(c, dst.slice(0, -1) + String.fromCharCode(dst.charCodeAt(dst.length - 1) + (c - lo)));
      } else {
        const arr = [...p[3].matchAll(/<([0-9A-Fa-f]*)>/g)].map((x) => utf16be(x[1]));
        for (let c = lo; c <= hi && c - lo < arr.length; c++) map.set(c, arr[c - lo]);
      }
    }
  }
  return { map, codeLen };
}

function buildFont(doc, fd) {
  const f = { type0: false, cmap: null, codeLen: 1, widths: null, first: 0, missing: 500, dw: 1000, W: null, diffs: null, unmappable: false };
  if (!(fd instanceof Map)) return f;
  const subtype = doc.nameOf(fd.get('Subtype'));
  f.type0 = subtype === 'Type0';
  const tu = doc.resolve(fd.get('ToUnicode'));
  const tuObj = fd.get('ToUnicode') instanceof Ref ? doc.objs.get(fd.get('ToUnicode').n) : null;
  if (tuObj && tuObj.stream) {
    const data = doc.decode(tuObj);
    if (data) { const c = parseCMap(data.toString('latin1')); f.cmap = c.map; if (c.codeLen) f.codeLen = c.codeLen; }
  }
  void tu;
  if (f.type0) {
    if (!f.cmap) f.unmappable = true;
    if (!f.cmap || !f.codeLen || f.codeLen < 1) f.codeLen = 2;
    if (f.cmap && f.codeLen === 1) f.codeLen = 2 > 1 && [...f.cmap.keys()].some((k) => k > 255) ? 2 : 1;
    const desc = doc.resolve((doc.resolve(fd.get('DescendantFonts')) || [])[0]);
    if (desc instanceof Map) {
      const dw = doc.resolve(desc.get('DW')); if (typeof dw === 'number') f.dw = dw;
      const W = doc.resolve(desc.get('W'));
      if (Array.isArray(W)) {
        f.W = new Map();
        for (let i = 0; i < W.length;) {
          const a = doc.resolve(W[i]), b = doc.resolve(W[i + 1]);
          if (Array.isArray(b)) { b.forEach((w, k) => f.W.set(a + k, doc.resolve(w))); i += 2; }
          else { const w = doc.resolve(W[i + 2]); for (let c = a; c <= b && c - a < 70000; c++) f.W.set(c, w); i += 3; }
        }
      }
    }
  } else {
    const first = doc.resolve(fd.get('FirstChar')); if (typeof first === 'number') f.first = first;
    const w = doc.resolve(fd.get('Widths')); if (Array.isArray(w)) f.widths = w.map((x) => doc.resolve(x));
    const desc = doc.resolve(fd.get('FontDescriptor'));
    if (desc instanceof Map) { const mw = doc.resolve(desc.get('MissingWidth')); if (typeof mw === 'number' && mw > 0) f.missing = mw; }
    const enc = doc.resolve(fd.get('Encoding'));
    if (enc instanceof Map) {
      const d = doc.resolve(enc.get('Differences'));
      if (Array.isArray(d)) {
        f.diffs = new Map();
        let code = 0;
        for (const it of d) { const x = doc.resolve(it); if (typeof x === 'number') code = x; else if (x instanceof Name) f.diffs.set(code++, glyphToChar(x.n)); }
      }
    }
  }
  return f;
}
function decodeString(f, bytes) {
  let out = '';
  if (f.cmap) {
    const n = f.type0 ? f.codeLen : 1;
    for (let i = 0; i + n <= bytes.length; i += n) {
      let code = 0; for (let k = 0; k < n; k++) code = code * 256 + bytes[i + k];
      const ch = f.cmap.get(code);
      out += ch !== undefined ? ch : (f.type0 ? '' : cp1252.decode(Buffer.from([bytes[i]])));
    }
    return out;
  }
  if (f.type0) return '';
  for (let i = 0; i < bytes.length; i++) {
    const d = f.diffs ? f.diffs.get(bytes[i]) : undefined;
    out += d !== undefined && d !== '' ? d : cp1252.decode(Buffer.from([bytes[i]]));
  }
  return out;
}
function glyphWidth(f, code) {
  if (f.type0) { const w = f.W && f.W.get(code); return typeof w === 'number' ? w : f.dw; }
  if (f.widths) { const w = f.widths[code - f.first]; if (typeof w === 'number') return w; }
  return f.missing;
}

// ---------- content stream interpreter
const mulM = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const isGreen = ([r, g, b]) => g > 0.35 && g > r * 1.4 && g > b * 1.4;

function interpret(doc, content, resources, runs, fontCache, depth) {
  if (depth > 6) return;
  let st = { ctm: [1, 0, 0, 1, 0, 0], fill: [0, 0, 0], font: null, size: 0, tc: 0, tw: 0, th: 1, leading: 0, tm: [1, 0, 0, 1, 0, 0], tlm: [1, 0, 0, 1, 0, 0] };
  const stack = [];
  let newRun = true;
  const fonts = doc.get(resources, 'Font');
  const xobjs = doc.get(resources, 'XObject');
  const getFont = (name) => {
    const raw = fonts instanceof Map ? fonts.get(name) : null;
    const key = raw instanceof Ref ? 'r' + raw.n : null;
    if (key && fontCache.has(key)) return fontCache.get(key);
    const f = buildFont(doc, doc.resolve(raw));
    if (key) fontCache.set(key, f);
    return f;
  };
  const place = () => {
    const [a, b, c, d, e, f] = mulM(st.tm, st.ctm);
    return { x: e, y: f, size: Math.abs(st.size * Math.hypot(c, d)) || Math.abs(st.size) || 10, a };
  };
  const advance = (tx) => { st.tm = [st.tm[0], st.tm[1], st.tm[2], st.tm[3], st.tm[4] + tx * st.tm[0], st.tm[5] + tx * st.tm[1]]; };
  const show = (bytes) => {
    const f = st.font; if (!f) return;
    const text = decodeString(f, bytes);
    const p0 = place();
    let adv = 0;
    const n = f.type0 ? f.codeLen : 1;
    for (let i = 0; i + n <= bytes.length; i += n) {
      let code = 0; for (let k = 0; k < n; k++) code = code * 256 + bytes[i + k];
      adv += (glyphWidth(f, code) / 1000 * st.size + st.tc + (n === 1 && code === 32 ? st.tw : 0)) * st.th;
    }
    advance(adv);
    const p1 = place();
    const green = isGreen(st.fill);
    const last = runs[runs.length - 1];
    if (!newRun && last && Math.abs(last.y - p0.y) < 0.5) { last.text += text; last.x1 = p1.x; if (green && text.trim()) last.gtext += text.trim().length; last.len += text.trim().length; }
    else runs.push({ x0: p0.x, x1: p1.x, y: p0.y, size: p0.size, text, gtext: green ? text.trim().length : 0, len: text.trim().length });
    newRun = false;
  };
  const operands = [];
  let i = 0;
  const b = content;
  while (i < b.length) {
    let tok;
    try { tok = parseValue(b, i, false); } catch { break; }
    i = tok.i;
    const v = tok.v;
    if (!(v && typeof v === 'object' && 'kw' in v)) { operands.push(v); if (operands.length > 200) operands.shift(); continue; }
    const op = v.kw;
    const num = (k) => (typeof operands[k] === 'number' ? operands[k] : 0);
    switch (op) {
      case 'q': stack.push({ ...st, ctm: [...st.ctm], fill: [...st.fill] }); if (stack.length > 100) stack.shift(); break;
      case 'Q': if (stack.length) st = { ...st, ...stack.pop(), tm: st.tm, tlm: st.tlm }; break;
      case 'cm': st.ctm = mulM([num(0), num(1), num(2), num(3), num(4), num(5)], st.ctm); break;
      case 'BT': st.tm = [1, 0, 0, 1, 0, 0]; st.tlm = [1, 0, 0, 1, 0, 0]; newRun = true; break;
      case 'ET': newRun = true; break;
      case 'Tf': { const nm = operands[operands.length - 2]; st.size = num(operands.length - 1); st.font = nm instanceof Name ? getFont(nm.n) : st.font; break; }
      case 'Tc': st.tc = num(0); break;
      case 'Tw': st.tw = num(0); break;
      case 'Tz': st.th = num(0) / 100; break;
      case 'TL': st.leading = num(0); break;
      case 'Td': case 'TD': {
        if (op === 'TD') st.leading = -num(1);
        st.tlm = mulM([1, 0, 0, 1, num(0), num(1)], st.tlm); st.tm = [...st.tlm]; newRun = true; break;
      }
      case 'Tm': st.tm = [num(0), num(1), num(2), num(3), num(4), num(5)]; st.tlm = [...st.tm]; newRun = true; break;
      case 'T*': st.tlm = mulM([1, 0, 0, 1, 0, -st.leading], st.tlm); st.tm = [...st.tlm]; newRun = true; break;
      case 'Tj': if (operands[0] instanceof PStr) show(operands[0].b); break;
      case "'": st.tlm = mulM([1, 0, 0, 1, 0, -st.leading], st.tlm); st.tm = [...st.tlm]; newRun = true; if (operands[0] instanceof PStr) show(operands[0].b); break;
      case '"': st.tw = num(0); st.tc = num(1); st.tlm = mulM([1, 0, 0, 1, 0, -st.leading], st.tlm); st.tm = [...st.tlm]; newRun = true; if (operands[2] instanceof PStr) show(operands[2].b); break;
      case 'TJ': {
        const arr = operands[0];
        if (Array.isArray(arr)) {
          for (const it of arr) {
            if (it instanceof PStr) show(it.b);
            else if (typeof it === 'number') {
              advance(-it / 1000 * st.size * st.th);
              const last = runs[runs.length - 1];
              if (it < -200 && last && !/\s$/.test(last.text)) last.text += ' ';
            }
          }
        }
        break;
      }
      case 'rg': st.fill = [num(0), num(1), num(2)]; break;
      case 'g': st.fill = [num(0), num(0), num(0)]; break;
      case 'k': { const [c, m, y, k] = [num(0), num(1), num(2), num(3)]; st.fill = [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]; break; }
      case 'sc': case 'scn': {
        const nums = operands.filter((x) => typeof x === 'number');
        if (nums.length === 3) st.fill = nums; else if (nums.length === 1) st.fill = [nums[0], nums[0], nums[0]];
        else if (nums.length === 4) st.fill = [(1 - nums[0]) * (1 - nums[3]), (1 - nums[1]) * (1 - nums[3]), (1 - nums[2]) * (1 - nums[3])];
        break;
      }
      case 'Do': {
        const nm = operands[0];
        const x = nm instanceof Name && xobjs instanceof Map ? xobjs.get(nm.n) : null;
        const xo = x instanceof Ref ? doc.objs.get(x.n) : null;
        if (xo && xo.value instanceof Map && doc.nameOf(xo.value.get('Subtype')) === 'Form') {
          const data = doc.decode(xo);
          if (data) {
            const mat = doc.resolve(xo.value.get('Matrix'));
            const saved = st;
            st = { ...st, ctm: Array.isArray(mat) && mat.length === 6 ? mulM(mat.map((q) => doc.resolve(q)), st.ctm) : [...st.ctm] };
            interpret(doc, data, doc.resolve(xo.value.get('Resources')) || resources, runs, fontCache, depth + 1);
            st = saved;
            newRun = true;
          }
        }
        break;
      }
      case 'BI': {
        const m = /[\s]ID[\s]/.exec(b.toString('latin1', i, Math.min(b.length, i + 4096)));
        if (m) { const from = i + m.index + m[0].length; const e = b.indexOf('EI', from); i = e >= 0 ? e + 2 : b.length; }
        break;
      }
      default: break;
    }
    operands.length = 0;
  }
}

function runsToLines(runs) {
  runs = runs.filter((r) => r.text.length);
  runs.sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const lines = [];
  let group = [];
  const flush = () => {
    if (!group.length) return;
    group.sort((a, b) => a.x0 - b.x0);
    let text = '', prev = null, g = 0, total = 0;
    for (const r of group) {
      if (prev) {
        const gap = r.x0 - prev.x1;
        if (gap > 0.2 * r.size && !/\s$/.test(text) && !/^\s/.test(r.text)) text += ' ';
      }
      text += r.text; g += r.gtext; total += r.len; prev = r;
    }
    const clean = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (clean) lines.push({ text: clean, green: total > 0 && g / total >= 0.6 });
    group = [];
  };
  for (const r of runs) {
    if (group.length && Math.abs(r.y - group[0].y) > Math.max(1.5, 0.45 * group[0].size)) flush();
    group.push(r);
  }
  flush();
  return lines;
}

function extractPdf(buf) {
  const start = buf.indexOf('%PDF-');
  if (start < 0) throw new Error('That file is not a PDF.');
  const doc = loadDocument(start > 0 ? buf.subarray(start) : buf);
  const pageList = collectPages(doc);
  if (!pageList.length) throw new Error('No pages could be read from this PDF.');
  const warnings = [];
  const fontCache = new Map();
  const pages = [];
  let unmappable = false;
  for (const pg of pageList) {
    const runs = [];
    let contents = doc.resolve(pg.dict.get('Contents'));
    const refs = pg.dict.get('Contents');
    const parts = [];
    const pushStream = (r) => { const o = r instanceof Ref ? doc.objs.get(r.n) : null; const d = o && doc.decode(o); if (d) parts.push(d, Buffer.from('\n')); };
    if (refs instanceof Ref && Array.isArray(contents)) contents.forEach(pushStream);
    else if (Array.isArray(refs)) refs.forEach(pushStream);
    else pushStream(refs);
    try { interpret(doc, Buffer.concat(parts), pg.resources, runs, fontCache, 0); } catch { warnings.push('Part of a page could not be read.'); }
    pages.push(runsToLines(runs));
  }
  for (const f of fontCache.values()) if (f.unmappable) unmappable = true;
  const chars = pages.reduce((n, p) => n + p.reduce((m, l) => m + l.text.length, 0), 0);
  if (chars < 20) {
    const e = new Error(unmappable
      ? 'This PDF uses fonts without text information, so the words cannot be read. Export it again from the original app (not "print to image"), or paste the text instead.'
      : 'No selectable text found. This looks like a scanned/image PDF, which needs OCR. Export a text-based PDF, or paste the text instead.');
    e.code = 'NO_TEXT';
    throw e;
  }
  if (unmappable) warnings.push('Some text in this PDF could not be decoded and may be missing.');
  return { pages, warnings };
}

module.exports = { extractPdf };
