'use strict';
/**
 * LiveRoom - a small self-hosted audience-interaction server (live polls, Q&A, quizzes).
 * Zero npm dependencies: only Node.js built-ins. Realtime updates use Server-Sent Events.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { extractPdf } = require('./lib/pdftext');
const { parseQuiz } = require('./lib/quizparse');

const PORT = Number(process.env.PORT) || 3000;
const BIND = process.env.BIND || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TEMPLATE_DIR = path.join(__dirname, 'templates');
const DB_FILE = path.join(DATA_DIR, 'events.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- secrets
function readOrCreate(file, make) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* create below */ }
  const v = make();
  fs.writeFileSync(file, v + '\n', { mode: 0o600 });
  return v;
}
const SECRET = readOrCreate(path.join(DATA_DIR, 'secret.txt'), () => crypto.randomBytes(32).toString('hex'));
let HOST_PASSWORD = process.env.HOST_PASSWORD;
let passwordSource = 'HOST_PASSWORD environment variable';
if (!HOST_PASSWORD) {
  HOST_PASSWORD = readOrCreate(path.join(DATA_DIR, 'host-password.txt'), () => crypto.randomBytes(6).toString('base64url'));
  passwordSource = 'data/host-password.txt';
}

// ---------------------------------------------------------------- helpers
const TYPES = ['mc', 'wordcloud', 'rating', 'text', 'ranking', 'quiz'];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const uid = () => crypto.randomBytes(5).toString('hex');
const clamp = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

// ---------------------------------------------------------------- storage
let db = { events: {} };
try {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!db.events) db.events = {};
} catch { /* first run */ }

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(save, 500);
}
function save() {
  clearTimeout(saveTimer); saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { save(); } finally { process.exit(0); } });

// ---------------------------------------------------------------- auth
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeToken() { const exp = String(Date.now() + 12 * 3600e3); return exp + '.' + sign(exp); }
function validToken(t) {
  if (!t) return false;
  const [v, s] = String(t).split('.');
  if (!v || !s) return false;
  const a = Buffer.from(s), b = Buffer.from(sign(v));
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(v) > Date.now();
}
function parseCookies(req) {
  const o = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { o[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore */ } }
  }
  return o;
}
const isHost = (req) => validToken(parseCookies(req).lr_host);
const failures = new Map(); // ip -> {n, until}
function ipOf(req) { return req.socket.remoteAddress || 'unknown'; }

// ---------------------------------------------------------------- domain
function newCode() {
  for (;;) {
    const b = crypto.randomBytes(5);
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_CHARS[b[i] % CODE_CHARS.length];
    if (!db.events[c]) return c;
  }
}
function getEvent(code) {
  const ev = db.events[String(code || '').toUpperCase()];
  if (!ev) throw err('Event not found', 404);
  return ev;
}
function createEvent(title) {
  const code = newCode();
  const ev = {
    code, title: clamp(title, 120) || 'Untitled event', createdAt: Date.now(),
    moderation: false, qaOpen: true, currentItemId: null, spotlightId: null,
    items: [], questions: [], people: {},
  };
  db.events[code] = ev;
  scheduleSave();
  return ev;
}

function cleanItem(inp) {
  if (!inp || typeof inp !== 'object') throw err('Invalid activity');
  const type = TYPES.includes(inp.type) ? inp.type : null;
  if (!type) throw err('Invalid activity type');
  const title = clamp(inp.title, 300);
  if (!title) throw err('Question text is required');
  const item = { type, title, options: [], multi: false, timeLimit: 0, points: 1000, correctIdx: null, explanation: '' };
  if (['mc', 'ranking', 'quiz'].includes(type)) {
    const opts = (Array.isArray(inp.options) ? inp.options : []).map((o) => clamp(o, 150)).filter(Boolean).slice(0, 10);
    if (opts.length < 2) throw err('Add at least 2 options');
    item.options = opts;
  }
  if (type === 'mc') item.multi = !!inp.multi;
  if (type === 'quiz') {
    const ci = Number(inp.correctIdx);
    if (!Number.isInteger(ci) || ci < 0 || ci >= item.options.length) throw err('Choose the correct option');
    item.correctIdx = ci;
    item.timeLimit = Math.min(300, Math.max(0, Math.round(Number(inp.timeLimit) || 0)));
    item.points = Math.min(5000, Math.max(100, Math.round(Number(inp.points) || 1000)));
    item.explanation = clamp(inp.explanation, 500);
  }
  return item;
}
function addItem(ev, inp) {
  if (ev.items.length >= 200) throw err('Too many activities in this event');
  const it = { id: uid(), ...cleanItem(inp), status: 'draft', showResults: true, responses: {}, startedAt: null, endsAt: null, closedAt: null };
  ev.items.push(it);
  return it;
}

const timers = new Map();
function clearTimer(id) { const t = timers.get(id); if (t) { clearTimeout(t); timers.delete(id); } }
function closeItem(ev, it) {
  clearTimer(it.id);
  it.status = 'closed';
  it.closedAt = Date.now();
}
function launchItem(ev, it) {
  for (const o of ev.items) if (o.status === 'open' && o !== it) closeItem(ev, o);
  if (it.type === 'quiz') it.responses = {};
  it.status = 'open';
  it.startedAt = Date.now();
  it.endsAt = null;
  clearTimer(it.id);
  if (it.type === 'quiz' && it.timeLimit > 0) {
    it.endsAt = it.startedAt + it.timeLimit * 1000;
    timers.set(it.id, setTimeout(() => { if (it.status === 'open') { closeItem(ev, it); changed(ev); } }, it.timeLimit * 1000 + 600));
  }
  ev.currentItemId = it.id;
  ev.spotlightId = null; // a newly launched activity takes over the screen
}
// restore timers after a restart
for (const ev of Object.values(db.events)) {
  for (const it of ev.items) {
    if (it.status === 'open' && it.endsAt) {
      const left = it.endsAt - Date.now();
      if (left <= 0) closeItem(ev, it);
      else timers.set(it.id, setTimeout(() => { if (it.status === 'open') { closeItem(ev, it); changed(ev); } }, left + 600));
    }
  }
}

function aggregate(it) {
  const resp = it.responses;
  const pids = Object.keys(resp);
  const total = pids.length;
  switch (it.type) {
    case 'mc': {
      const counts = it.options.map(() => 0);
      for (const p of pids) for (const i of resp[p]) counts[i]++;
      return { total, counts };
    }
    case 'quiz': {
      const counts = it.options.map(() => 0);
      for (const p of pids) counts[resp[p].idx]++;
      return { total, counts };
    }
    case 'rating': {
      const dist = [0, 0, 0, 0, 0];
      let sum = 0;
      for (const p of pids) { dist[resp[p] - 1]++; sum += resp[p]; }
      return { total, avg: total ? sum / total : 0, dist };
    }
    case 'wordcloud': {
      const map = new Map();
      for (const p of pids) for (const w of resp[p]) map.set(w, (map.get(w) || 0) + 1);
      const words = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 80).map(([w, c]) => ({ w, c }));
      return { total, words };
    }
    case 'text': {
      const texts = [];
      for (const p of pids) for (const t of resp[p]) texts.push(t);
      return { total, texts: texts.reverse().slice(0, 300) };
    }
    case 'ranking': {
      const n = it.options.length;
      const scores = it.options.map(() => 0);
      for (const p of pids) resp[p].forEach((optIdx, pos) => { scores[optIdx] += n - pos; });
      return { total, scores };
    }
    default: return { total };
  }
}

function leaderboardAll(ev) {
  const scores = {};
  for (const it of ev.items) {
    if (it.type !== 'quiz' || it.status !== 'closed') continue;
    for (const [pid, r] of Object.entries(it.responses)) scores[pid] = (scores[pid] || 0) + r.points;
  }
  const rows = Object.entries(scores).map(([pid, score]) => ({ pid, name: (ev.people[pid] && ev.people[pid].name) || 'Anonymous', score }));
  rows.sort((a, b) => b.score - a.score);
  let rank = 0, prev = null;
  rows.forEach((r, i) => { if (r.score !== prev) { rank = i + 1; prev = r.score; } r.rank = rank; });
  return rows;
}

function itemView(it, role) {
  const host = role === 'host';
  const v = {
    id: it.id, type: it.type, title: it.title, options: it.options, multi: it.multi,
    timeLimit: it.timeLimit, points: it.points, status: it.status, showResults: it.showResults,
    startedAt: it.startedAt, endsAt: it.endsAt,
  };
  if (it.type === 'quiz') {
    const revealed = it.status === 'closed';
    if (host || revealed) v.correctIdx = it.correctIdx;
    if (host || revealed) v.explanation = it.explanation;
    if (host || revealed) v.results = aggregate(it);
    else v.results = { total: Object.keys(it.responses).length }; // count only while a quiz is running
  } else if (host || it.showResults || it.status === 'closed') {
    v.results = aggregate(it);
  } else {
    v.results = { total: Object.keys(it.responses).length, hidden: true };
  }
  return v;
}

function buildState(ev, role) {
  const host = role === 'host';
  const cur = ev.items.find((i) => i.id === ev.currentItemId) || null;
  const lb = leaderboardAll(ev);
  const st = {
    now: Date.now(), code: ev.code, title: ev.title, qaOpen: ev.qaOpen, moderation: ev.moderation,
    online: onlineCount(ev.code), joined: Object.keys(ev.people).length,
    spotlight: ev.spotlightId || null, // id of the question being shown on the presenter screen
    current: cur ? itemView(cur, role) : null,
    questions: ev.questions
      .filter((q) => host || q.status === 'approved' || q.status === 'answered')
      .map((q) => ({ id: q.id, text: q.text, author: q.author, votes: q.votes.length, status: q.status, pinned: q.pinned, createdAt: q.createdAt })),
    leaderboard: lb.slice(0, host ? 100 : 10).map(({ name, score, rank }) => ({ name, score, rank })),
    quizPlayers: lb.length,
  };
  if (host) st.items = ev.items.map((i) => itemView(i, 'host'));
  return st;
}
function buildMe(ev, pid) {
  const person = ev.people[pid] || {};
  const cur = ev.items.find((i) => i.id === ev.currentItemId) || null;
  let mine = null;
  if (cur && cur.responses[pid] !== undefined) {
    const r = cur.responses[pid];
    mine = cur.type === 'quiz' ? (cur.status === 'closed' ? { idx: r.idx, points: r.points } : { idx: r.idx }) : r;
  }
  const lb = leaderboardAll(ev);
  const row = lb.find((r) => r.pid === pid);
  return {
    name: person.name || '',
    mine,
    voted: ev.questions.filter((q) => q.votes.includes(pid)).map((q) => q.id),
    pending: ev.questions.filter((q) => q.pid === pid && q.status === 'pending').map((q) => ({ id: q.id, text: q.text })),
    score: row ? row.score : 0,
    rank: row ? row.rank : null,
  };
}

// ---------------------------------------------------------------- realtime (SSE)
const conns = new Map(); // code -> Set<{res, role, pid}>
function onlineCount(code) {
  const set = conns.get(code);
  if (!set) return 0;
  const pids = new Set();
  for (const c of set) if (c.role === 'participant') pids.add(c.pid);
  return pids.size;
}
const sse = (res, event, data) => res.write('event: ' + event + '\ndata: ' + data + '\n\n');
const pending = new Map();
function changed(ev) {
  scheduleSave();
  if (pending.has(ev.code)) return;
  pending.set(ev.code, setTimeout(() => { pending.delete(ev.code); broadcast(ev); }, 150));
}
function broadcast(ev) {
  const set = conns.get(ev.code);
  if (!set || !set.size) return;
  const cache = {};
  for (const c of set) {
    try {
      if (!cache[c.role]) cache[c.role] = JSON.stringify(buildState(ev, c.role));
      sse(c.res, 'state', cache[c.role]);
      if (c.role === 'participant') sse(c.res, 'me', JSON.stringify(buildMe(ev, c.pid)));
    } catch { /* connection is closing */ }
  }
}
setInterval(() => {
  for (const set of conns.values()) for (const c of set) { try { c.res.write(': ping\n\n'); } catch { /* ignore */ } }
}, 25000).unref();

// ---------------------------------------------------------------- routing
const routes = [];
function route(method, pattern, handler, opts = {}) {
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, ...opts });
}
const needPid = (pid) => { if (!PID_RE.test(String(pid || ''))) throw err('Invalid session, please reload the page'); return pid; };
function person(ev, pid) {
  if (!ev.people[pid]) {
    if (Object.keys(ev.people).length >= 5000) throw err('This event is full', 403);
    ev.people[pid] = { name: '', joinedAt: Date.now() };
  }
  return ev.people[pid];
}

// ----- public API
route('POST', '/api/login', async (req, res, p, body) => {
  const ip = ipOf(req);
  const f = failures.get(ip);
  if (f && f.until > Date.now()) throw err('Too many attempts. Try again in a few minutes.', 429);
  if (!safeEq(body.password || '', HOST_PASSWORD)) {
    const n = (f ? f.n : 0) + 1;
    failures.set(ip, { n, until: n >= 8 ? Date.now() + 10 * 60e3 : 0 });
    throw err('Wrong password', 401);
  }
  failures.delete(ip);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `lr_host=${encodeURIComponent(makeToken())}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${12 * 3600}${secure}`);
  return { ok: true };
});
route('POST', '/api/logout', async (req, res) => {
  res.setHeader('Set-Cookie', 'lr_host=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return { ok: true };
});
route('GET', '/api/me', async (req) => ({ host: isHost(req) }));
route('GET', '/api/events/:code/public', async (req, res, p) => { const ev = getEvent(p.code); return { code: ev.code, title: ev.title }; });

route('POST', '/api/events/:code/join', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const pid = needPid(body.pid);
  person(ev, pid).name = clamp(body.name, 40);
  changed(ev);
  return { ok: true };
});

route('POST', '/api/events/:code/items/:id/respond', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const it = ev.items.find((i) => i.id === p.id);
  if (!it) throw err('Activity not found', 404);
  if (it.status !== 'open') throw err('This activity is closed');
  const pid = needPid(body.pid);
  const me = person(ev, pid);
  const v = body.value;
  const resp = it.responses;
  const nOpts = it.options.length;
  const isIdx = (x) => Number.isInteger(x) && x >= 0 && x < nOpts;
  switch (it.type) {
    case 'mc': {
      const arr = Array.isArray(v) ? v : [v];
      const set = [...new Set(arr)];
      if (!set.length || !set.every(isIdx)) throw err('Invalid choice');
      if (!it.multi && set.length > 1) throw err('Choose one option');
      resp[pid] = set;
      break;
    }
    case 'quiz': {
      if (!me.name) throw err('Enter your name to play the quiz');
      if (resp[pid]) throw err('You already answered');
      if (!isIdx(v)) throw err('Invalid choice');
      const t = Date.now();
      if (it.endsAt && t > it.endsAt + 1500) throw err('Time is up');
      const elapsed = Math.max(0, t - it.startedAt);
      const limit = it.timeLimit * 1000;
      let points = 0;
      if (v === it.correctIdx) points = limit > 0 ? Math.round(it.points * (1 - 0.5 * Math.min(1, elapsed / limit))) : it.points;
      resp[pid] = { idx: v, points, ms: elapsed };
      break;
    }
    case 'rating': {
      if (!Number.isInteger(v) || v < 1 || v > 5) throw err('Rate from 1 to 5');
      resp[pid] = v;
      break;
    }
    case 'wordcloud': {
      const w = clamp(v, 30).toLowerCase();
      if (!w) throw err('Type a word or short phrase');
      const mine = resp[pid] || (resp[pid] = []);
      if (mine.length >= 3) throw err('You can add up to 3 words');
      mine.push(w);
      break;
    }
    case 'text': {
      const t = clamp(v, 300);
      if (!t) throw err('Type your answer');
      const mine = resp[pid] || (resp[pid] = []);
      if (mine.length >= 3) throw err('You can send up to 3 answers');
      mine.push(t);
      break;
    }
    case 'ranking': {
      if (!Array.isArray(v) || v.length !== nOpts || !v.every(isIdx) || new Set(v).size !== nOpts) throw err('Invalid ranking');
      resp[pid] = v;
      break;
    }
  }
  changed(ev);
  return { ok: true };
});

route('POST', '/api/events/:code/questions', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  if (!ev.qaOpen) throw err('Q&A is closed', 403);
  const pid = needPid(body.pid);
  const me = person(ev, pid);
  const text = clamp(body.text, 400);
  if (text.length < 3) throw err('Question is too short');
  if (ev.questions.length >= 2000) throw err('Too many questions');
  const recent = ev.questions.filter((q) => q.pid === pid && Date.now() - q.createdAt < 60000).length;
  if (recent >= 3) throw err('Slow down, you can post 3 questions per minute', 429);
  ev.questions.push({
    id: uid(), pid, text, author: body.anonymous || !me.name ? null : me.name,
    status: ev.moderation ? 'pending' : 'approved', pinned: false, votes: [], createdAt: Date.now(),
  });
  changed(ev);
  return { ok: true, pending: ev.moderation };
});
route('POST', '/api/events/:code/questions/:qid/vote', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const pid = needPid(body.pid);
  person(ev, pid);
  const q = ev.questions.find((x) => x.id === p.qid);
  if (!q || (q.status !== 'approved' && q.status !== 'answered')) throw err('Question not found', 404);
  const i = q.votes.indexOf(pid);
  if (i >= 0) q.votes.splice(i, 1); else q.votes.push(pid);
  changed(ev);
  return { ok: true };
});

route('GET', '/api/events/:code/stream', (req, res, p, body, url) => {
  const ev = getEvent(p.code);
  const role = url.searchParams.get('role') || 'participant';
  let pid = null;
  if (role === 'host' || role === 'present') {
    if (!isHost(req)) throw err('Host login required', 401);
  } else {
    pid = needPid(url.searchParams.get('pid'));
    person(ev, pid);
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const c = { res, role: role === 'participant' ? 'participant' : role, pid };
  if (!conns.has(ev.code)) conns.set(ev.code, new Set());
  conns.get(ev.code).add(c);
  sse(res, 'state', JSON.stringify(buildState(ev, c.role)));
  if (pid) sse(res, 'me', JSON.stringify(buildMe(ev, pid)));
  req.on('close', () => { const set = conns.get(ev.code); if (set) { set.delete(c); if (!set.size) conns.delete(ev.code); } changed(ev); });
}, { raw: true });

// ----- host API
const H = { host: true };
// Where phones should connect: PUBLIC_URL if set, otherwise this machine's LAN addresses.
route('GET', '/api/server-info', async () => {
  const lan = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) lan.push(`http://${a.address}:${PORT}`);
    }
  }
  const rank = (u) => (/\/\/(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(u) ? 0 : 1);
  lan.sort((a, b) => rank(a) - rank(b));
  return { publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, '') || null, lan };
}, H);

route('GET', '/api/templates', async () => {
  let files = [];
  try { files = fs.readdirSync(TEMPLATE_DIR).filter((f) => f.endsWith('.json')); } catch { /* none */ }
  return files.map((f) => {
    try { const t = JSON.parse(fs.readFileSync(path.join(TEMPLATE_DIR, f), 'utf8')); return { name: f.replace(/\.json$/, ''), title: t.title || f, count: (t.items || []).length }; }
    catch { return null; }
  }).filter(Boolean);
}, H);

route('GET', '/api/events', async () => Object.values(db.events)
  .sort((a, b) => b.createdAt - a.createdAt)
  .map((e) => ({ code: e.code, title: e.title, createdAt: e.createdAt, items: e.items.length, questions: e.questions.length, joined: Object.keys(e.people).length })), H);
route('POST', '/api/events', async (req, res, p, body) => ({ code: createEvent(body.title).code }), H);
route('DELETE', '/api/events/:code', async (req, res, p) => {
  const ev = getEvent(p.code);
  for (const it of ev.items) clearTimer(it.id);
  delete db.events[ev.code];
  const set = conns.get(ev.code);
  if (set) { for (const c of set) { try { c.res.end(); } catch { /* ignore */ } } conns.delete(ev.code); }
  scheduleSave();
  return { ok: true };
}, H);
route('POST', '/api/events/:code/settings', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  if (body.title !== undefined) ev.title = clamp(body.title, 120) || ev.title;
  if (body.moderation !== undefined) ev.moderation = !!body.moderation;
  if (body.qaOpen !== undefined) ev.qaOpen = !!body.qaOpen;
  changed(ev);
  return { ok: true };
}, H);

route('POST', '/api/events/:code/items', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const it = addItem(ev, body);
  changed(ev);
  return { id: it.id };
}, H);
route('PUT', '/api/events/:code/items/:id', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const it = ev.items.find((i) => i.id === p.id);
  if (!it) throw err('Activity not found', 404);
  if (it.status === 'open') throw err('Close the activity before editing it');
  if (Object.keys(it.responses).length) throw err('This activity already has responses. Reset it first, then edit.');
  Object.assign(it, cleanItem({ ...body, type: it.type }));
  changed(ev);
  return { ok: true };
}, H);
route('DELETE', '/api/events/:code/items/:id', async (req, res, p) => {
  const ev = getEvent(p.code);
  const i = ev.items.findIndex((x) => x.id === p.id);
  if (i < 0) throw err('Activity not found', 404);
  clearTimer(ev.items[i].id);
  if (ev.currentItemId === ev.items[i].id) ev.currentItemId = null;
  ev.items.splice(i, 1);
  changed(ev);
  return { ok: true };
}, H);
route('POST', '/api/events/:code/items/:id/:action', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const i = ev.items.findIndex((x) => x.id === p.id);
  if (i < 0) throw err('Activity not found', 404);
  const it = ev.items[i];
  switch (p.action) {
    case 'launch': launchItem(ev, it); break;
    case 'close': if (it.status === 'open') closeItem(ev, it); break;
    case 'reset':
      clearTimer(it.id);
      it.responses = {}; it.status = 'draft'; it.startedAt = it.endsAt = it.closedAt = null;
      if (ev.currentItemId === it.id) ev.currentItemId = null;
      break;
    case 'show-results': it.showResults = !!body.show; break;
    case 'move': {
      const j = i + (body.dir === 'up' ? -1 : 1);
      if (j >= 0 && j < ev.items.length) { ev.items.splice(i, 1); ev.items.splice(j, 0, it); }
      break;
    }
    default: throw err('Unknown action', 404);
  }
  changed(ev);
  return { ok: true };
}, H);

route('POST', '/api/events/:code/questions-approve-all', async (req, res, p) => {
  const ev = getEvent(p.code);
  for (const q of ev.questions) if (q.status === 'pending') q.status = 'approved';
  changed(ev);
  return { ok: true };
}, H);
route('POST', '/api/events/:code/questions/:qid/action', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  const i = ev.questions.findIndex((x) => x.id === p.qid);
  if (i < 0) throw err('Question not found', 404);
  const q = ev.questions[i];
  switch (body.action) {
    case 'approve': q.status = 'approved'; break;
    case 'reject': q.status = 'rejected'; if (ev.spotlightId === q.id) ev.spotlightId = null; break;
    case 'answer': q.status = 'answered'; break;
    case 'unanswer': q.status = 'approved'; break;
    case 'pin': q.pinned = true; break;
    case 'unpin': q.pinned = false; break;
    case 'show':
      if (q.status === 'pending' || q.status === 'rejected') q.status = 'approved'; // showing implies approval
      ev.spotlightId = q.id;
      break;
    case 'hide': if (ev.spotlightId === q.id) ev.spotlightId = null; break;
    case 'delete': if (ev.spotlightId === q.id) ev.spotlightId = null; ev.questions.splice(i, 1); break;
    default: throw err('Unknown action');
  }
  changed(ev);
  return { ok: true };
}, H);

route('POST', '/api/events/:code/import', async (req, res, p, body) => {
  const ev = getEvent(p.code);
  let items = body.items;
  if (body.template) {
    const name = String(body.template).replace(/[^A-Za-z0-9_-]/g, '');
    let t;
    try { t = JSON.parse(fs.readFileSync(path.join(TEMPLATE_DIR, name + '.json'), 'utf8')); } catch { throw err('Template not found', 404); }
    items = t.items;
  }
  if (!Array.isArray(items) || !items.length) throw err('Nothing to import');
  const staged = items.map((i) => ({ id: uid(), ...cleanItem(i), status: 'draft', showResults: true, responses: {}, startedAt: null, endsAt: null, closedAt: null }));
  if (ev.items.length + staged.length > 200) throw err('Too many activities in this event');
  ev.items.push(...staged);
  changed(ev);
  return { imported: staged.length };
}, { host: true, maxBody: 2e6 });

// ----- quiz import from PDF / pasted text (returns a draft for the host to review; nothing is saved yet)
route('POST', '/api/parse-pdf', async (req, res, p, body) => {
  if (!Buffer.isBuffer(body) || body.length < 8 || body.indexOf('%PDF-') < 0 || body.indexOf('%PDF-') > 1024) throw err('That file is not a PDF.');
  let ex;
  try { ex = extractPdf(body); } catch (e) {
    if (e.code === 'ENCRYPTED' || e.code === 'NO_TEXT') throw err(e.message, 422);
    console.error('PDF parse failed:', e.message);
    throw err('This PDF could not be read. Try exporting it again, or paste the text instead.', 422);
  }
  const out = parseQuiz({ pages: ex.pages });
  return { ...out, pages: ex.pages.length, warnings: [...ex.warnings, ...out.warnings] };
}, { host: true, rawBody: true, maxBody: 12e6 });
route('POST', '/api/parse-text', async (req, res, p, body) => {
  const text = String(body.text || '');
  if (text.trim().length < 10) throw err('Paste the quiz text first.');
  return { ...parseQuiz({ text: text.slice(0, 400000) }), pages: 1 };
}, { host: true, maxBody: 600e3 });

// ----- CSV export
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formulas
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function exportCsv(ev) {
  const rows = [];
  rows.push(['Event', ev.title, 'Code', ev.code, 'Exported', new Date().toISOString()], []);
  rows.push(['ACTIVITIES'], ['#', 'Type', 'Question', 'Status', 'Responses', 'Result summary']);
  ev.items.forEach((it, i) => {
    const a = aggregate(it);
    let s = '';
    if (it.type === 'mc' || it.type === 'quiz') s = it.options.map((o, k) => `${o}: ${a.counts[k]}`).join('; ');
    else if (it.type === 'rating') s = `average ${a.avg.toFixed(2)}`;
    else if (it.type === 'wordcloud') s = a.words.map((w) => `${w.w} (${w.c})`).join('; ');
    else if (it.type === 'text') s = a.texts.join(' | ');
    else if (it.type === 'ranking') s = it.options.map((o, k) => `${o}: ${a.scores[k]}`).join('; ');
    rows.push([i + 1, it.type, it.title, it.status, a.total, s]);
  });
  rows.push([], ['QUIZ ANSWERS'], ['Question', 'Name', 'Answer', 'Correct', 'Points']);
  for (const it of ev.items) {
    if (it.type !== 'quiz') continue;
    for (const [pid, r] of Object.entries(it.responses)) {
      rows.push([it.title, (ev.people[pid] && ev.people[pid].name) || 'Anonymous', it.options[r.idx], r.idx === it.correctIdx ? 'yes' : 'no', r.points]);
    }
  }
  rows.push([], ['LEADERBOARD'], ['Rank', 'Name', 'Score']);
  for (const r of leaderboardAll(ev)) rows.push([r.rank, r.name, r.score]);
  rows.push([], ['Q&A'], ['Question', 'Author', 'Votes', 'Status', 'Pinned', 'Asked at']);
  for (const q of ev.questions) rows.push([q.text, q.author || 'Anonymous', q.votes.length, q.status, q.pinned ? 'yes' : '', new Date(q.createdAt).toISOString()]);
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
route('GET', '/api/events/:code/export.csv', (req, res, p) => {
  const ev = getEvent(p.code);
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="liveroom-${ev.code}.csv"` });
  res.end(exportCsv(ev));
}, { host: true, raw: true });

// ---------------------------------------------------------------- http server
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function redirect(res, to) {
  res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
  res.end();
}
function notFoundPage(res) {
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found</title>'
    + '<link rel="stylesheet" href="/style.css"><main class="wrap" style="max-width:480px;margin-top:10vh"><div class="card stack">'
    + '<h1>Page not found</h1><p class="muted">That link does not exist. To join an event, enter its code on the home page.</p>'
    + '<a class="btn primary" href="/">Enter an event code</a></div></main>');
}
function serveStatic(res, rel) {
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return notFoundPage(res);
  fs.readFile(file, (e, data) => {
    if (e) return notFoundPage(res);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(err('That file is too large (limit ' + Math.round(max / 1e6) + ' MB)', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(err('Request too large', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(err('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  try {
    if (pathname.startsWith('/api/')) {
      const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
      if (!r) throw err('Not found', 404);
      if (r.host && !isHost(req)) throw err('Host login required', 401);
      let body = {};
      if (req.method !== 'GET') {
        if (r.rawBody) body = await readRaw(req, r.maxBody || 12e6);
        else {
          if (!String(req.headers['content-type'] || '').includes('application/json') && Number(req.headers['content-length'] || 0) > 0) throw err('JSON expected', 415);
          body = await readBody(req, r.maxBody || 100e3);
        }
      }
      const params = pathname.match(r.re).groups || {};
      const out = await r.handler(req, res, params, body, url);
      if (!r.raw) sendJson(res, 200, out === undefined ? { ok: true } : out);
      return;
    }
    if (pathname === '/' || pathname === '/index.html') return serveStatic(res, 'index.html');
    if (pathname === '/host') return serveStatic(res, 'host.html');
    if (/^\/j\/[A-Za-z0-9]+$/.test(pathname)) return serveStatic(res, 'play.html');
    if (/^\/p\/[A-Za-z0-9]+$/.test(pathname)) return serveStatic(res, 'present.html');
    // Be forgiving about how people type the link: /CODE, /join/CODE, /j/CODE/ all go to /j/CODE
    let m = pathname.match(/^\/(?:(?:j|join|code)\/)?([A-Za-z0-9]{4,8})\/?$/);
    if (m && m[1].toLowerCase() !== 'host') return redirect(res, '/j/' + m[1].toUpperCase());
    m = pathname.match(/^\/(?:p|present)\/([A-Za-z0-9]+)\/$/);
    if (m) return redirect(res, '/p/' + m[1].toUpperCase());
    if (pathname === '/host/') return redirect(res, '/host');
    return serveStatic(res, decodeURIComponent(pathname).replace(/^\/+/, ''));
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    const status = e.status || 500;
    if (status === 500) console.error(e);
    sendJson(res, status, { error: status === 500 ? 'Server error' : e.message });
  }
});

server.listen(PORT, BIND, () => {
  console.log('');
  console.log('  LiveRoom is running');
  console.log(`  Open:        http://localhost:${PORT}`);
  console.log(`  Host login:  http://localhost:${PORT}/host`);
  console.log(`  Password:    ${HOST_PASSWORD}   (from ${passwordSource})`);
  console.log(`  Data folder: ${DATA_DIR}`);
  console.log('');
});
