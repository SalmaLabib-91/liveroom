'use strict';
// Shared helpers. All UI text goes through textContent / text nodes, never innerHTML (prevents XSS).
const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  const deferred = [];
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') deferred.push([k, v]);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  for (const [k, v] of deferred) el[k] = v;
  return el;
}

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await r.json(); } catch { /* no body */ }
  if (!r.ok) throw Object.assign(new Error((data && data.error) || 'Request failed (' + r.status + ')'), { status: r.status });
  return data;
}

function toast(msg, isError) {
  let box = $('#toasts');
  if (!box) { box = h('div', { id: 'toasts' }); document.body.append(box); }
  const t = h('div', { class: 'toast' + (isError ? ' err' : '') }, msg);
  box.append(t);
  setTimeout(() => t.remove(), 3500);
}
async function guard(fn) {
  try { return await fn(); } catch (e) { toast(e.message, true); return null; }
}

function getPid() {
  let p = localStorage.getItem('lr_pid');
  if (!p || !/^[A-Za-z0-9_-]{8,40}$/.test(p)) {
    const raw = (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    p = raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
    localStorage.setItem('lr_pid', p);
  }
  return p;
}

// Countdown driven by server time so skewed device clocks do not matter.
let skew = 0;
function setServerNow(serverNow) { skew = serverNow - Date.now(); }
const serverTime = () => Date.now() + skew;

function codeFromPath() {
  const m = location.pathname.match(/^\/[jp]\/([A-Za-z0-9]+)/);
  return m ? m[1].toUpperCase() : '';
}
const joinUrl = (code, base) => (base || location.origin) + '/j/' + code;

// The address phones should use. On "localhost" that is useless to other devices, so ask the server for
// its LAN address (or PUBLIC_URL). Host/presenter only. Resolves to location.origin if nothing better is known.
let _base = null;
async function getBaseUrl() {
  if (_base) return _base;
  let base = location.origin;
  try {
    const info = await api('GET', '/api/server-info');
    if (info.publicUrl) base = info.publicUrl;
    else if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && info.lan.length) base = info.lan[0];
  } catch { /* keep location.origin */ }
  _base = base;
  return base;
}

// replaceChildren that accepts arrays, strings and ignores null/false (the native one would print "null").
Element.prototype.setKids = function (...kids) {
  this.replaceChildren(...kids.flat(Infinity).filter((x) => x != null && x !== false).map((x) => (x.nodeType ? x : document.createTextNode(String(x)))));
};
