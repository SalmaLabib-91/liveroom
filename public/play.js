'use strict';
const CODE = codeFromPath();
const PID = getPid();
const app = $('#app');
let S = null;          // shared state from the server
let ME = { name: '', mine: null, voted: [], pending: [], score: 0, rank: null };
let tab = 'activity';
let sort = 'top';
const drafts = {};     // itemId -> in-progress selection (mc / ranking)
let skeleton = null;   // persistent DOM pieces
let lastKey = {};

function setName(name) {
  localStorage.setItem('lr_name', name);
  localStorage.setItem('lr_named', '1');
  return guard(() => api('POST', `/api/events/${CODE}/join`, { pid: PID, name }));
}

async function start() {
  let info;
  try { info = await api('GET', `/api/events/${CODE}/public`); }
  catch { app.setKids(h('div', { class: 'card' }, h('h2', null, 'Event not found'), h('p', null, 'Check the code and try again.'), h('a', { class: 'btn', href: '/' }, 'Enter another code'))); return; }
  document.title = info.title + ' - LiveRoom';
  if (!localStorage.getItem('lr_named')) { showNameCard(info.title); return; }
  await setName(localStorage.getItem('lr_name') || '');
  connect();
}

function showNameCard(title) {
  const input = h('input', { type: 'text', maxlength: 40, placeholder: 'Your name', 'aria-label': 'Your name', autocomplete: 'name' });
  const go = async (name) => { await setName(name); connect(); };
  app.setKids(h('div', { class: 'card scallop stack', style: { maxWidth: '500px', margin: '4vh auto', padding: '30px 26px 34px' } },
    h('p', { class: 'eyebrow' }, 'Live session'),
    h('h1', { class: 'hero-title' }, title),
    h('p', { class: 'sub' }, 'polls · quizzes · Q&A'),
    h('label', { class: 'center', style: { fontSize: '18px', marginTop: '22px' } }, 'Enter your name'),
    input,
    h('button', { class: 'primary big', onclick: () => go(input.value.trim()) }, 'Start »'),
    h('button', { style: { width: '100%' }, onclick: () => go('') }, 'Join without a name'),
    h('span', { class: 'pill-note' }, 'your name shows on the quiz leaderboard')));
  input.focus();
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(input.value.trim()); });
}

function connect() {
  buildSkeleton();
  const es = new EventSource(`/api/events/${CODE}/stream?role=participant&pid=${encodeURIComponent(PID)}`);
  es.addEventListener('state', (e) => { S = JSON.parse(e.data); setServerNow(S.now); render(); });
  es.addEventListener('me', (e) => { ME = JSON.parse(e.data); render(); });
  es.onerror = () => { $('#conn').textContent = 'Reconnecting...'; };
  es.onopen = () => { $('#conn').textContent = ''; };
  startCountdown(() => S && S.current, app);
}

function buildSkeleton() {
  skeleton = {
    title: h('h2', { class: 'page-title', style: { margin: 0 } }),
    conn: h('span', { id: 'conn', class: 'muted' }),
    tabs: h('div', { class: 'tabs' }),
    panel: h('div'),
  };
  app.setKids(h('div', { class: 'row between', style: { marginBottom: '10px' } }, skeleton.title, skeleton.conn), skeleton.tabs, skeleton.panel);
}

function render() {
  if (!S || !skeleton) return;
  skeleton.title.textContent = S.title;
  $('#who').setKids(ME.name ? h('button', { class: 'small', onclick: renameSelf }, ME.name + ' ✎') : h('button', { class: 'small', onclick: renameSelf }, 'Add your name'));
  const tabs = [['activity', 'Activity'], ['qa', 'Q&A (' + S.questions.length + ')']];
  if (S.leaderboard.length) tabs.push(['board', 'Leaderboard']);
  skeleton.tabs.setKids(...tabs.map(([k, label]) => h('button', { class: tab === k ? 'active' : '', onclick: () => { tab = k; lastKey = {}; render(); } }, label)));
  if (tab === 'activity') renderActivity();
  else if (tab === 'qa') renderQA();
  else renderBoard();
}

async function renameSelf() {
  const n = prompt('Your name', ME.name || '');
  if (n === null) return;
  await setName(n.trim().slice(0, 40));
}

// ---------------------------------------------------------------- activity
function renderActivity() {
  const it = S.current;
  if (!it) {
    skeleton.panel.setKids(h('div', { class: 'card' }, h('p', { class: 'status-line' }, 'Waiting for the host to start an activity...'), h('p', { class: 'muted' }, 'Meanwhile you can send a question in the Q&A tab.')));
    lastKey = {};
    return;
  }
  // The answer area is rebuilt only when what the participant can do changes, so typing is not interrupted.
  const key = [tab, it.id, it.status, JSON.stringify(ME.mine), ME.name].join('|');
  if (lastKey.activity !== key || !skeleton.answer) {
    lastKey.activity = key;
    skeleton.head = h('div', { class: 'row between' }, h('span', { class: 'badge ' + it.status }, it.status === 'open' ? 'Live' : 'Closed'), h('span', { class: 'countdown' }));
    skeleton.answer = h('div');
    skeleton.results = h('div');
    skeleton.panel.setKids(h('div', { class: 'card' }, skeleton.head, h('h2', { style: { marginTop: '10px' } }, it.title), skeleton.answer, skeleton.results));
    buildAnswer(it);
  }
  skeleton.results.setKids(resultsBlock(it));
}

function resultsBlock(it) {
  const r = it.results;
  if (!r) return h('div');
  if (it.type === 'quiz') {
    if (it.status !== 'closed') return h('p', { class: 'muted' }, r.total + ' answered so far');
    const mine = ME.mine ? [ME.mine.idx] : [];
    const parts = [];
    if (ME.mine) {
      const ok = ME.mine.idx === it.correctIdx;
      parts.push(h('div', { class: 'status-line ' + (ok ? 'ok' : 'bad') }, ok ? `Correct! +${ME.mine.points} points` : 'Not this time. The correct answer is highlighted.'));
    } else parts.push(h('div', { class: 'status-line' }, 'You did not answer this one.'));
    parts.push(renderResults(it, { mine }));
    if (it.explanation) parts.push(h('p', { class: 'card', style: { background: '#f8fafc' } }, h('b', null, 'Why: '), it.explanation));
    if (ME.rank) parts.push(h('p', null, h('b', null, 'Your total: '), ME.score + ' points (rank ' + ME.rank + ')'));
    return h('div', null, parts);
  }
  if (r.hidden) return h('p', { class: 'muted' }, r.total + ' responded. Results are hidden by the host.');
  return h('div', null, h('h3', { style: { marginTop: '16px' } }, 'Results'), renderResults(it, { mine: it.type === 'mc' && Array.isArray(ME.mine) ? ME.mine : null }));
}

function buildAnswer(it) {
  const box = skeleton.answer;
  const open = it.status === 'open';
  if (!open) { box.setKids(h('p', { class: 'muted' }, 'This activity is closed.')); return; }
  const send = (value) => guard(() => api('POST', `/api/events/${CODE}/items/${it.id}/respond`, { pid: PID, value }));

  if (it.type === 'quiz') {
    if (!ME.name) {
      const input = h('input', { type: 'text', maxlength: 40, placeholder: 'Your name', 'aria-label': 'Your name' });
      box.setKids(h('div', { class: 'stack' }, h('p', { class: 'status-line' }, 'Enter your name to play the quiz.'), input,
        h('button', { class: 'primary', onclick: () => input.value.trim() && setName(input.value.trim()) }, 'Save name')));
      return;
    }
    if (ME.mine) { box.setKids(h('p', { class: 'status-line ok' }, 'Answer locked in. Waiting for the result...')); return; }
    box.setKids(...it.options.map((o, i) => choiceButton(o, i, false, () => send(i))));
    return;
  }
  if (it.type === 'mc') {
    const sel = drafts[it.id] || (drafts[it.id] = new Set(Array.isArray(ME.mine) ? ME.mine : []));
    const list = h('div');
    const btn = h('button', { class: 'primary', style: { width: '100%', padding: '12px' } }, ME.mine ? 'Update my vote' : 'Submit vote');
    const paint = () => {
      list.setKids(...it.options.map((o, i) => choiceButton(o, i, sel.has(i), () => {
        if (it.multi) { sel.has(i) ? sel.delete(i) : sel.add(i); } else { sel.clear(); sel.add(i); }
        paint();
      })));
      btn.disabled = !sel.size;
    };
    btn.onclick = () => send([...sel]).then((r) => r && toast('Vote saved'));
    paint();
    box.setKids(it.multi ? h('p', { class: 'muted' }, 'Select all that apply.') : null, list, btn);
    return;
  }
  if (it.type === 'rating') {
    const cur = ME.mine || 0;
    box.setKids(h('div', { class: 'stars' }, [1, 2, 3, 4, 5].map((n) =>
      h('button', { class: n <= cur ? 'on' : '', 'aria-label': n + ' star' + (n > 1 ? 's' : ''), onclick: () => send(n) }, '★'))),
    cur ? h('p', { class: 'status-line ok' }, 'Thanks! You can change your rating.') : null);
    return;
  }
  if (it.type === 'wordcloud' || it.type === 'text') {
    const mine = Array.isArray(ME.mine) ? ME.mine : [];
    const isWord = it.type === 'wordcloud';
    const input = isWord
      ? h('input', { type: 'text', maxlength: 30, placeholder: 'A word or short phrase', 'aria-label': 'Your answer' })
      : h('textarea', { maxlength: 300, placeholder: 'Type your answer', 'aria-label': 'Your answer' });
    const btn = h('button', { class: 'primary', style: { width: '100%', padding: '12px' } }, isWord ? 'Add' : 'Send');
    const submit = async () => { const v = input.value.trim(); if (!v) return; const r = await send(v); if (r) input.value = ''; };
    btn.onclick = submit;
    if (isWord) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    box.setKids(
      mine.length >= 3 ? h('p', { class: 'status-line ok' }, 'You have used all 3 answers. Thanks!') : h('div', { class: 'stack' }, input, btn),
      mine.length ? h('div', { class: 'texts', style: { marginTop: '10px' } }, mine.map((t) => h('div', { class: 'text-card' }, t))) : null);
    return;
  }
  if (it.type === 'ranking') {
    const order = drafts[it.id] || (drafts[it.id] = Array.isArray(ME.mine) ? [...ME.mine] : it.options.map((_, i) => i));
    const list = h('div');
    const paint = () => {
      list.setKids(...order.map((optIdx, pos) => h('div', { class: 'rank-row' },
        h('b', null, pos + 1 + '.'), h('span', { class: 'grow' }, it.options[optIdx]),
        h('button', { class: 'small', disabled: pos === 0, 'aria-label': 'Move up', onclick: () => { [order[pos - 1], order[pos]] = [order[pos], order[pos - 1]]; paint(); } }, '↑'),
        h('button', { class: 'small', disabled: pos === order.length - 1, 'aria-label': 'Move down', onclick: () => { [order[pos + 1], order[pos]] = [order[pos], order[pos + 1]]; paint(); } }, '↓'))));
    };
    paint();
    box.setKids(h('p', { class: 'muted' }, 'Put your top choice first.'), list,
      h('button', { class: 'primary', style: { width: '100%', padding: '12px' }, onclick: () => send(order).then((r) => r && toast('Ranking saved')) }, ME.mine ? 'Update my ranking' : 'Submit ranking'));
  }
}

function choiceButton(text, i, selected, onclick) {
  return h('button', { class: 'choice' + (selected ? ' selected' : ''), onclick },
    h('span', { class: 'letter', style: { background: PALETTE[i % PALETTE.length] } }, String.fromCharCode(65 + i)), h('span', null, text));
}

// ---------------------------------------------------------------- Q&A
function renderQA() {
  if (!skeleton.qaForm) {
    const ta = h('textarea', { maxlength: 400, placeholder: 'Ask a question...', 'aria-label': 'Your question' });
    const anon = h('input', { type: 'checkbox', id: 'anon' });
    const send = h('button', { class: 'primary' }, 'Send question');
    send.onclick = async () => {
      if (ta.value.trim().length < 3) return toast('Please write a longer question', true);
      const r = await guard(() => api('POST', `/api/events/${CODE}/questions`, { pid: PID, text: ta.value, anonymous: anon.checked }));
      if (r) { ta.value = ''; toast(r.pending ? 'Sent. The host will review it before it appears.' : 'Question sent'); }
    };
    skeleton.qaClosed = h('p', { class: 'status-line' }, 'Q&A is closed.');
    skeleton.qaFormWrap = h('div', { class: 'stack' }, ta, h('div', { class: 'row between' }, h('label', { class: 'inline', for: 'anon' }, anon, 'Ask anonymously'), send));
    skeleton.qaPending = h('div');
    skeleton.qaList = h('div');
    skeleton.qaSort = h('div', { class: 'row' });
    skeleton.qaForm = h('div', null, h('div', { class: 'card' }, skeleton.qaClosed, skeleton.qaFormWrap), skeleton.qaPending, skeleton.qaSort, skeleton.qaList);
  }
  if (!skeleton.qaForm.isConnected || skeleton.panel.firstChild !== skeleton.qaForm) skeleton.panel.setKids(skeleton.qaForm);
  skeleton.qaClosed.classList.toggle('hidden', S.qaOpen);
  skeleton.qaFormWrap.classList.toggle('hidden', !S.qaOpen);
  skeleton.qaPending.setKids(...ME.pending.map((q) => h('div', { class: 'q' }, h('div', { class: 'q-body' }, q.text, h('div', { class: 'q-meta' }, 'Waiting for host approval (only you can see this)')))));
  skeleton.qaSort.setKids(...[['top', 'Popular'], ['new', 'Recent']].map(([k, l]) => h('button', { class: 'small' + (sort === k ? ' primary' : ''), onclick: () => { sort = k; render(); } }, l)));
  const qs = [...S.questions].sort((a, b) => (b.pinned - a.pinned) || (sort === 'top' ? (b.votes - a.votes) || (b.createdAt - a.createdAt) : b.createdAt - a.createdAt));
  skeleton.qaList.setKids(...(qs.length ? qs.map(questionCard) : [h('p', { class: 'muted' }, 'No questions yet. Be the first to ask!')]));
}

function questionCard(q) {
  const on = ME.voted.includes(q.id);
  return h('div', { class: 'q' + (q.pinned ? ' pinned' : '') + (q.status === 'answered' ? ' answered' : '') },
    h('button', { class: 'vote' + (on ? ' on' : ''), 'aria-label': (on ? 'Remove your upvote' : 'Upvote') + ' (' + q.votes + ')', onclick: () => guard(() => api('POST', `/api/events/${CODE}/questions/${q.id}/vote`, { pid: PID })) }, '▲', h('div', null, q.votes)),
    h('div', { class: 'q-body' }, q.text, h('div', { class: 'q-meta' }, (q.author || 'Anonymous') + (q.status === 'answered' ? ' · Answered' : '') + (q.pinned ? ' · Pinned' : ''))));
}

// ---------------------------------------------------------------- leaderboard
function renderBoard() {
  skeleton.panel.setKids(h('div', { class: 'card' }, h('h2', null, 'Leaderboard'),
    ME.rank ? h('p', null, 'You: rank ', h('b', null, ME.rank), ' with ', h('b', null, ME.score), ' points') : null,
    renderLeaderboard(S.leaderboard, ME.name)));
  skeleton.qaForm = null;
}

start();
