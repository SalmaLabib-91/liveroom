'use strict';
const CODE = codeFromPath();
const main = $('#main');
let S = null;
let BASE = location.origin;
let view = 'auto'; // auto | activity | qa | board | join

async function start() {
  const me = await api('GET', '/api/me').catch(() => ({ host: false }));
  if (!me.host) {
    main.setKids(h('div', { class: 'card' }, h('h2', null, 'Host login required'), h('p', null, 'Open the host console, log in, then open the presenter screen from there.'), h('a', { class: 'btn primary', href: '/host' }, 'Go to host login')));
    return;
  }
  getBaseUrl().then((b) => { BASE = b; render(); });
  const es = new EventSource(`/api/events/${CODE}/stream?role=present`);
  es.addEventListener('state', (e) => { S = JSON.parse(e.data); setServerNow(S.now); render(); });
  startCountdown(() => S && S.current, main);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'f' || e.key === 'F') return toggleFullscreen();
    const k = { 1: 'activity', 2: 'qa', 3: 'board', 4: 'join', 0: 'auto' }[e.key];
    if (k) { view = k; render(); }
  });
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}
const joinLink = () => joinUrl(CODE, BASE);
const hostPart = () => BASE.replace(/^https?:\/\//, '');

function effectiveView() {
  if (view !== 'auto') return view;
  return S.current ? 'activity' : 'qa';
}

function qrBox(size) {
  const svg = QR.toSvg(joinLink());
  return svg ? h('div', { class: 'present-qr', style: { width: size + 'px', height: size + 'px' } }, svg) : null;
}

function render() {
  if (!S) return;
  document.title = S.title + ' - presenter';
  $('#head').setKids(
    h('div', { class: 'row', style: { gap: '18px', flexWrap: 'nowrap' } },
      qrBox(120),
      h('div', { class: 'present-join' }, 'Scan, or go to ', h('b', { style: { letterSpacing: 0, fontSize: '26px' } }, hostPart()), h('br'), 'and enter code ', h('b', null, S.code))),
    h('div', { class: 'muted', style: { fontSize: '20px' } }, S.title + ' · ' + S.online + ' online'));
  $('#nav').setKids(...[['auto', 'Auto'], ['activity', '1 Activity'], ['qa', '2 Q&A'], ['board', '3 Leaderboard'], ['join', '4 Join']].map(([k, l]) =>
    h('button', { class: view === k ? 'active' : '', onclick: () => { view = k; render(); } }, l)),
    h('button', { 'aria-label': 'Toggle full screen', title: 'Full screen (F)', onclick: toggleFullscreen }, '⛶'));

  const spot = S.spotlight && S.questions.find((q) => q.id === S.spotlight);
  const v = effectiveView();
  if (v === 'join') main.setKids(joinView());
  else if (spot) main.setKids(spotlightView(spot));
  else if (v === 'activity') main.setKids(activityView());
  else if (v === 'qa') main.setKids(qaView());
  else main.setKids(h('h1', { class: 'present-q' }, 'Leaderboard'), renderLeaderboard(S.leaderboard));
}

function joinView() {
  return h('div', { style: { textAlign: 'center' } },
    h('h1', { class: 'present-q' }, 'Join the session'),
    h('div', { style: { display: 'flex', justifyContent: 'center' } }, qrBox(Math.min(window.innerHeight - 330, 520))),
    h('p', { style: { fontSize: '32px', margin: '18px 0 4px' } }, hostPart()),
    h('p', { style: { fontSize: '26px', margin: 0 }, class: 'muted' }, 'Code'),
    h('p', { class: 'present-join', style: { margin: 0 } }, h('b', { style: { fontSize: '64px' } }, S.code)));
}

function spotlightView(q) {
  return h('div', { class: 'spotlight' },
    h('div', { class: 'muted', style: { fontSize: '22px', marginBottom: '12px' } }, 'QUESTION' + (q.status === 'answered' ? ' · Answered' : '')),
    h('div', { class: 'spotlight-q' }, q.text),
    h('div', { class: 'row', style: { marginTop: '28px', fontSize: '26px' } },
      h('span', { class: 'muted' }, 'Asked by ' + (q.author || 'Anonymous')),
      h('span', { class: 'tag', style: { fontSize: '22px' } }, '▲ ' + q.votes)));
}

function activityView() {
  const it = S.current;
  if (!it) return h('div', null, h('h1', { class: 'present-q' }, 'Waiting for the next activity...'), h('p', { class: 'muted', style: { fontSize: '22px' } }, 'Press 2 to show questions, 4 to show the join code.'));
  const parts = [
    h('div', { class: 'row between' }, h('span', { class: 'badge ' + it.status }, it.status === 'open' ? 'LIVE' : 'CLOSED'), h('span', { class: 'countdown' })),
    h('h1', { class: 'present-q' }, it.title),
  ];
  const r = it.results;
  if (it.type === 'quiz' && it.status === 'open') {
    parts.push(h('div', { class: 'bars' }, it.options.map((o, i) =>
      h('div', { class: 'bar' }, h('div', { class: 'bar-label' }, h('span', { class: 'tag', style: { background: PALETTE[i % PALETTE.length], color: '#fff', marginLeft: 0, marginRight: '10px' } }, String.fromCharCode(65 + i)), o)))));
    parts.push(h('p', { class: 'muted', style: { fontSize: '26px' } }, r.total + ' answered'));
  } else {
    parts.push(h('p', { class: 'muted', style: { fontSize: '20px' } }, (r ? r.total : 0) + ' response' + (r && r.total === 1 ? '' : 's')));
    parts.push(renderResults(it));
    if (it.type === 'quiz' && it.explanation) parts.push(h('p', { class: 'card', style: { fontSize: '24px' } }, h('b', null, 'Why: '), it.explanation));
  }
  return h('div', null, parts);
}

function qaView() {
  const qs = [...S.questions].sort((a, b) => (b.pinned - a.pinned) || (a.status === 'answered') - (b.status === 'answered') || (b.votes - a.votes) || (b.createdAt - a.createdAt)).slice(0, 12);
  return h('div', null, h('h1', { class: 'present-q' }, 'Questions'),
    qs.length ? qs.map((q) => h('div', { class: 'q' + (q.pinned ? ' pinned' : '') + (q.status === 'answered' ? ' answered' : '') },
      h('div', { class: 'vote' }, '▲', h('div', null, q.votes)),
      h('div', { class: 'q-body' }, q.text, h('div', { class: 'q-meta' }, (q.author || 'Anonymous') + (q.status === 'answered' ? ' · Answered' : ''))))) : h('p', { class: 'muted', style: { fontSize: '24px' } }, 'No questions yet. Send yours from your phone.'));
}

start();
