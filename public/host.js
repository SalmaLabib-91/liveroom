'use strict';
const app = $('#app');
let S = null;       // live state of the open event
let es = null;
let BASE = location.origin; // address phones use to reach this server (resolved from the server)
let code = null;
let tab = 'activities';

// ---------------------------------------------------------------- routing
async function boot() {
  const me = await api('GET', '/api/me').catch(() => ({ host: false }));
  if (!me.host) return showLogin();
  $('#nav').setKids(h('button', { class: 'small', onclick: async () => { await api('POST', '/api/logout'); location.reload(); } }, 'Log out'));
  route();
}
window.addEventListener('hashchange', () => { if ($('#nav').firstChild) route(); });
function route() {
  const m = location.hash.match(/^#\/e\/([A-Za-z0-9]+)/);
  if (es) { es.close(); es = null; }
  S = null;
  if (m) openEvent(m[1].toUpperCase()); else showList();
}

function showLogin() {
  const pw = h('input', { type: 'password', placeholder: 'Host password', 'aria-label': 'Host password', autocomplete: 'current-password' });
  const go = async () => {
    const r = await guard(() => api('POST', '/api/login', { password: pw.value }));
    if (r) boot();
  };
  pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  app.setKids(h('div', { class: 'card scallop stack', style: { maxWidth: '440px', margin: '7vh auto', padding: '30px 26px 34px' } },
    h('p', { class: 'eyebrow' }, 'Host console'),
    h('h1', { class: 'hero-title' }, 'welcome back!'),
    h('p', { class: 'muted center' }, 'Enter the host password set by your administrator. Participants never need to log in.'),
    h('label', { class: 'center' }, 'Host password'), pw,
    h('button', { class: 'primary big', onclick: go }, 'Log in »')));
  pw.focus();
}

// ---------------------------------------------------------------- event list
async function showList() {
  const events = await guard(() => api('GET', '/api/events')) || [];
  const title = h('input', { type: 'text', maxlength: 120, placeholder: 'New event title, e.g. Q1 All-hands', 'aria-label': 'Event title' });
  const create = async () => {
    const r = await guard(() => api('POST', '/api/events', { title: title.value }));
    if (r) location.hash = '#/e/' + r.code;
  };
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  app.setKids(
    h('div', { class: 'card' }, h('h2', null, 'Create an event'), h('div', { class: 'row' }, h('div', { class: 'grow' }, title), h('button', { class: 'primary', onclick: create }, 'Create'))),
    h('h2', null, 'Your events'),
    events.length ? events.map((e) => h('div', { class: 'card row between' },
      h('div', null, h('b', null, e.title), h('div', { class: 'muted' }, `Code ${e.code} · ${e.items} activities · ${e.questions} questions · ${e.joined} participants · ${new Date(e.createdAt).toLocaleDateString()}`)),
      h('div', { class: 'row' },
        h('a', { class: 'btn primary', href: '#/e/' + e.code }, 'Open'),
        h('button', { class: 'danger', onclick: async () => { if (confirm(`Delete "${e.title}" and all its data? This cannot be undone.`)) { await guard(() => api('DELETE', '/api/events/' + e.code)); showList(); } } }, 'Delete'))))
      : h('p', { class: 'muted' }, 'No events yet. Create your first one above.'));
}

// ---------------------------------------------------------------- event console
let ui = null;
function openEvent(c) {
  code = c;
  tab = 'activities';
  ui = {
    header: h('div', { class: 'card' }),
    banner: h('div'),
    tabs: h('div', { class: 'tabs' }),
    panel: h('div'),
  };
  app.setKids(ui.header, ui.banner, ui.tabs, ui.panel);
  getBaseUrl().then((b) => { BASE = b; if (S) renderHeader(); });
  es = new EventSource(`/api/events/${code}/stream?role=host`);
  es.addEventListener('state', (e) => { S = JSON.parse(e.data); setServerNow(S.now); render(); });
  es.onerror = async () => {
    const me = await api('GET', '/api/me').catch(() => ({ host: true }));
    if (!me.host) location.reload();
  };
  startCountdown(() => S && S.current, app);
}

function renderBanner() {
  const q = S.spotlight && S.questions.find((x) => x.id === S.spotlight);
  ui.banner.setKids(q ? h('div', { class: 'card row between', style: { background: '#fffbeb', borderColor: '#f59e0b' } },
    h('div', { class: 'grow' }, h('b', null, 'On the presenter screen: '), q.text),
    h('button', { class: 'small', onclick: () => guard(() => api('POST', `/api/events/${code}/questions/${q.id}/action`, { action: 'hide' })) }, 'Hide from screen')) : null);
}

function showQrDialog() {
  const url = joinUrl(S.code, BASE);
  const svg = QR.toSvg(url);
  const m = modal(h('div', { style: { textAlign: 'center' } },
    h('h2', null, 'Scan to join'),
    svg ? h('div', { style: { width: 'min(80vw, 360px)', margin: '0 auto' } }, svg) : h('p', { class: 'muted' }, 'This link is too long for a QR code.'),
    h('p', null, h('b', null, url)),
    h('p', null, 'or enter code ', h('span', { class: 'code-big' }, S.code)),
    BASE.includes('localhost') ? h('p', { class: 'muted' }, 'Tip: this address only works on this computer. Set PUBLIC_URL, or open the console using the PC\'s network address.') : null,
    h('button', { onclick: () => m.remove() }, 'Close')));
}

function render() {
  if (!S) return;
  renderHeader();
  renderBanner();
  const pendingN = S.questions.filter((q) => q.status === 'pending').length;
  ui.tabs.setKids(...[['activities', 'Activities'], ['qa', 'Q&A' + (pendingN ? ` (${pendingN} to review)` : '')], ['board', 'Leaderboard'], ['settings', 'Settings']]
    .map(([k, l]) => h('button', { class: tab === k ? 'active' : '', onclick: () => { tab = k; render(); } }, l)));
  if (tab === 'activities') renderActivities();
  else if (tab === 'qa') renderQA();
  else if (tab === 'board') renderBoard();
  else renderSettings();
}

function renderHeader() {
  const url = joinUrl(S.code, BASE);
  ui.header.setKids(
    h('div', { class: 'row between' },
      h('div', null, h('a', { href: '#' }, '← All events'), h('h2', { style: { margin: '6px 0 0' } }, S.title)),
      h('div', { class: 'row' },
        h('span', { class: 'muted' }, `${S.online} online · ${S.joined} joined`),
        h('a', { class: 'btn primary', href: '/p/' + S.code, target: '_blank', rel: 'noopener' }, 'Open presenter screen'),
        h('a', { class: 'btn', href: `/api/events/${S.code}/export.csv` }, 'Export CSV'))),
    h('div', { class: 'row', style: { marginTop: '12px' } },
      h('span', { class: 'muted' }, 'Participants join at'), h('b', null, url), h('span', { class: 'muted' }, 'with code'), h('span', { class: 'code-big' }, S.code),
      h('button', { class: 'small', onclick: () => navigator.clipboard.writeText(url).then(() => toast('Link copied')) }, 'Copy link'),
      h('button', { class: 'small', onclick: showQrDialog }, 'Show QR code')));
}

// ---------------------------------------------------------------- activities tab
function renderActivities() {
  const act = (path, body, msg) => guard(() => api('POST', `/api/events/${code}/items/${path}`, body || {})).then((r) => { if (r && msg) toast(msg); });
  const list = S.items.map((it, i) => {
    const live = it.status === 'open';
    return h('div', { class: 'card' },
      h('div', { class: 'row between' },
        h('div', { class: 'grow' },
          h('div', { class: 'row' }, h('span', { class: 'badge ' + it.status }, it.status === 'open' ? 'LIVE' : it.status), h('span', { class: 'badge' }, TYPE_LABEL[it.type]),
            S.current && S.current.id === it.id && live ? h('span', { class: 'countdown' }) : null),
          h('h3', { style: { margin: '8px 0 0' } }, (i + 1) + '. ' + it.title)),
        h('div', { class: 'row' },
          live ? h('button', { class: 'primary', onclick: () => act(it.id + '/close') }, it.type === 'quiz' ? 'End question' : 'Close')
            : h('button', { class: 'primary', onclick: () => act(it.id + '/launch') }, it.status === 'closed' && it.type !== 'quiz' ? 'Reopen' : it.status === 'closed' ? 'Run again' : 'Launch'))),
      it.type !== 'quiz' ? h('label', { class: 'inline', style: { marginTop: '8px' } }, h('input', { type: 'checkbox', checked: it.showResults, onchange: (e) => act(it.id + '/show-results', { show: e.target.checked }) }), 'Show live results to participants') : null,
      it.results && (it.results.total > 0 || it.status !== 'draft') ? h('div', { style: { marginTop: '10px' } }, h('div', { class: 'muted' }, it.results.total + ' response' + (it.results.total === 1 ? '' : 's')), renderResults(it)) : null,
      it.type === 'quiz' && it.explanation ? h('p', { class: 'muted' }, 'Explanation: ' + it.explanation) : null,
      h('div', { class: 'row', style: { marginTop: '10px' } },
        h('button', { class: 'small', disabled: i === 0, onclick: () => act(it.id + '/move', { dir: 'up' }) }, '↑'),
        h('button', { class: 'small', disabled: i === S.items.length - 1, onclick: () => act(it.id + '/move', { dir: 'down' }) }, '↓'),
        h('button', { class: 'small', disabled: live, onclick: () => itemForm(it) }, 'Edit'),
        h('button', { class: 'small', onclick: () => { if (confirm('Clear all responses and return this activity to draft?')) act(it.id + '/reset'); } }, 'Reset'),
        h('button', { class: 'small danger', onclick: async () => { if (confirm('Delete this activity?')) { await guard(() => api('DELETE', `/api/events/${code}/items/${it.id}`)); } } }, 'Delete')));
  });
  const bar = h('div', { class: 'row', style: { marginBottom: '14px' } },
    h('button', { class: 'primary', onclick: () => itemForm(null) }, '+ Add activity'),
    h('button', { onclick: importDialog }, 'Import quiz / template'));
  ui.panel.setKids(bar, ...(list.length ? list : [h('div', { class: 'card muted' }, 'No activities yet. Add a poll, quiz or word cloud, or import a ready-made template.')]));
}

function modal(content) {
  const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) back.remove(); } }, h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, content));
  document.body.append(back);
  return back;
}

function itemForm(existing) {
  const types = Object.entries(TYPE_LABEL);
  const type = h('select', { disabled: !!existing }, types.map(([k, l]) => h('option', { value: k, selected: existing ? existing.type === k : k === 'mc' }, l)));
  const title = h('textarea', { maxlength: 300, placeholder: 'Your question', style: { minHeight: '70px' } });
  title.value = existing ? existing.title : '';
  const opts = h('textarea', { placeholder: 'One option per line (2 to 10)', style: { minHeight: '120px' } });
  opts.value = existing ? existing.options.join('\n') : '';
  const multi = h('input', { type: 'checkbox', checked: existing ? existing.multi : false });
  const correct = h('select');
  const timeLimit = h('input', { type: 'number', min: 0, max: 300, value: existing ? existing.timeLimit : 20 });
  const points = h('input', { type: 'number', min: 100, max: 5000, step: 100, value: existing ? existing.points : 1000 });
  const expl = h('textarea', { maxlength: 500, placeholder: 'Optional: shown to everyone after the question closes', style: { minHeight: '60px' } });
  expl.value = existing && existing.explanation ? existing.explanation : '';
  const rowOpts = h('div', null, h('label', null, 'Options'), opts);
  const rowMulti = h('label', { class: 'inline', style: { marginTop: '10px' } }, multi, 'Allow multiple selections');
  const rowQuiz = h('div', null,
    h('label', null, 'Correct option'), correct,
    h('div', { class: 'row' }, h('div', { class: 'grow' }, h('label', null, 'Time limit (seconds, 0 = none)'), timeLimit), h('div', { class: 'grow' }, h('label', null, 'Max points'), points)),
    h('label', null, 'Explanation'), expl);
  const fillCorrect = () => {
    const lines = opts.value.split('\n').map((s) => s.trim()).filter(Boolean);
    const prev = correct.value !== '' ? Number(correct.value) : (existing && existing.correctIdx != null ? existing.correctIdx : 0);
    correct.setKids(...lines.map((l, i) => h('option', { value: i, selected: i === prev }, String.fromCharCode(65 + i) + '. ' + l.slice(0, 60))));
  };
  const sync = () => {
    const t = type.value;
    rowOpts.classList.toggle('hidden', !['mc', 'ranking', 'quiz'].includes(t));
    rowMulti.classList.toggle('hidden', t !== 'mc');
    rowQuiz.classList.toggle('hidden', t !== 'quiz');
    if (t === 'quiz') fillCorrect();
  };
  type.addEventListener('change', sync);
  opts.addEventListener('input', () => { if (type.value === 'quiz') fillCorrect(); });
  sync();
  const m = modal(h('div', null,
    h('h2', null, existing ? 'Edit activity' : 'Add activity'),
    h('label', null, 'Type'), type, h('label', null, 'Question'), title, rowOpts, rowMulti, rowQuiz,
    h('div', { class: 'row', style: { marginTop: '16px', justifyContent: 'flex-end' } },
      h('button', { onclick: () => m.remove() }, 'Cancel'),
      h('button', { class: 'primary', onclick: async () => {
        const body = { type: type.value, title: title.value, options: opts.value.split('\n'), multi: multi.checked, correctIdx: Number(correct.value), timeLimit: Number(timeLimit.value), points: Number(points.value), explanation: expl.value };
        const r = await guard(() => existing ? api('PUT', `/api/events/${code}/items/${existing.id}`, body) : api('POST', `/api/events/${code}/items`, body));
        if (r) m.remove();
      } }, existing ? 'Save' : 'Add'))));
}

async function importDialog() {
  const templates = await guard(() => api('GET', '/api/templates')) || [];
  const paste = h('textarea', { placeholder: '[{"type":"quiz","title":"...","options":["A","B","C"],"correctIdx":1,"timeLimit":20}]', style: { minHeight: '140px', fontFamily: 'ui-monospace, Consolas, monospace' } });
  const m = modal(h('div', null,
    h('h2', null, 'Import activities'),
    h('h3', null, 'Ready-made templates'),
    templates.length ? templates.map((t) => h('div', { class: 'row between card' }, h('div', null, h('b', null, t.title), h('div', { class: 'muted' }, t.count + ' activities')),
      h('button', { class: 'primary', onclick: async () => { const r = await guard(() => api('POST', `/api/events/${code}/import`, { template: t.name })); if (r) { toast(r.imported + ' activities added'); m.remove(); } } }, 'Add to this event')))
      : h('p', { class: 'muted' }, 'No templates found in the templates folder.'),
    h('h3', null, 'Paste JSON'),
    h('p', { class: 'muted' }, 'A JSON array of activities. Types: mc, wordcloud, rating, text, ranking, quiz.'),
    paste,
    h('div', { class: 'row', style: { marginTop: '12px', justifyContent: 'flex-end' } },
      h('button', { onclick: () => m.remove() }, 'Close'),
      h('button', { class: 'primary', onclick: async () => {
        let items;
        try { items = JSON.parse(paste.value); } catch { return toast('That is not valid JSON', true); }
        const r = await guard(() => api('POST', `/api/events/${code}/import`, { items: Array.isArray(items) ? items : items.items }));
        if (r) { toast(r.imported + ' activities added'); m.remove(); }
      } }, 'Import pasted JSON'))));
}

// ---------------------------------------------------------------- Q&A tab
function renderQA() {
  const act = (qid, action) => guard(() => api('POST', `/api/events/${code}/questions/${qid}/action`, { action }));
  const order = (a, b) => (b.pinned - a.pinned) || (b.votes - a.votes) || (b.createdAt - a.createdAt);
  const by = (st) => S.questions.filter((q) => q.status === st).sort(order);
  const card = (q) => h('div', { class: 'q' + (q.pinned ? ' pinned' : '') + (q.status === 'answered' ? ' answered' : '') },
    h('div', { class: 'vote' }, '▲', h('div', null, q.votes)),
    h('div', { class: 'q-body' }, q.text, h('div', { class: 'q-meta' }, (q.author || 'Anonymous') + ' · ' + new Date(q.createdAt).toLocaleTimeString()),
      h('div', { class: 'q-actions' },
        q.status === 'pending' ? [h('button', { class: 'small primary', onclick: () => act(q.id, 'approve') }, 'Approve'), h('button', { class: 'small', onclick: () => act(q.id, 'reject') }, 'Reject')] : null,
        q.status === 'approved' ? h('button', { class: 'small', onclick: () => act(q.id, 'answer') }, 'Mark answered') : null,
        q.status === 'answered' ? h('button', { class: 'small', onclick: () => act(q.id, 'unanswer') }, 'Mark unanswered') : null,
        q.status === 'rejected' ? h('button', { class: 'small', onclick: () => act(q.id, 'approve') }, 'Approve') : null,
        S.spotlight === q.id
          ? h('button', { class: 'small primary', onclick: () => act(q.id, 'hide') }, 'Hide from screen')
          : h('button', { class: 'small primary', onclick: () => act(q.id, 'show') }, 'Show on screen'),
        q.status === 'approved' || q.status === 'answered' ? h('button', { class: 'small', onclick: () => act(q.id, q.pinned ? 'unpin' : 'pin') }, q.pinned ? 'Unpin' : 'Pin') : null,
        h('button', { class: 'small danger', onclick: () => confirm('Delete this question?') && act(q.id, 'delete') }, 'Delete'))));
  const section = (title, items, extra) => items.length ? h('div', null, h('div', { class: 'row between' }, h('h3', null, title + ' (' + items.length + ')'), extra), items.map(card)) : null;
  const pending = by('pending');
  ui.panel.setKids(
    h('div', { class: 'card row between' },
      h('div', null, h('b', null, 'Q&A is ' + (S.qaOpen ? 'open' : 'closed')), h('div', { class: 'muted' }, S.moderation ? 'Moderation is on: new questions wait for your approval.' : 'Moderation is off: questions appear immediately.')),
      h('div', { class: 'row' },
        h('button', { onclick: () => guard(() => api('POST', `/api/events/${code}/settings`, { qaOpen: !S.qaOpen })) }, S.qaOpen ? 'Close Q&A' : 'Open Q&A'),
        h('button', { onclick: () => guard(() => api('POST', `/api/events/${code}/settings`, { moderation: !S.moderation })) }, S.moderation ? 'Turn moderation off' : 'Turn moderation on'))),
    section('To review', pending, h('button', { class: 'small primary', onclick: () => guard(() => api('POST', `/api/events/${code}/questions-approve-all`, {})) }, 'Approve all')),
    section('Live questions', by('approved')),
    section('Answered', by('answered')),
    section('Rejected', by('rejected')),
    S.questions.length ? null : h('p', { class: 'muted' }, 'No questions yet.'));
}

function renderBoard() {
  ui.panel.setKids(h('div', { class: 'card' }, h('h2', null, 'Quiz leaderboard'),
    h('p', { class: 'muted' }, S.quizPlayers + ' player' + (S.quizPlayers === 1 ? '' : 's') + '. Scores count questions that have been closed. Use Export CSV for per-person answers.'),
    renderLeaderboard(S.leaderboard)));
}

function renderSettings() {
  const title = h('input', { type: 'text', maxlength: 120 });
  title.value = S.title;
  ui.panel.setKids(h('div', { class: 'card stack' },
    h('h2', null, 'Event settings'),
    h('label', null, 'Event title'), title,
    h('button', { class: 'primary', onclick: () => guard(() => api('POST', `/api/events/${code}/settings`, { title: title.value })).then((r) => r && toast('Saved')) }, 'Save title'),
    h('p', { class: 'muted' }, 'Tip: for a staff training quiz, add your questions as Quiz activities, launch them one by one from the presenter screen, then export the CSV for attendance and scores.')));
}

boot();
