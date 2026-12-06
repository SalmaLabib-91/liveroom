'use strict';
// Result renderers shared by the host console, the presenter screen and the participant view.
// Brand palette: hot pink, teal, sunshine, violet, mint, coral, sky, plum, lime, navy (all carry white letters)
const PALETTE = ['#e91e8c', '#1d77a3', '#d97706', '#7c3aed', '#0f9d74', '#e0533d', '#0284c7', '#a21caf', '#4d7c0f', '#0c3a5c'];

function renderBars(labels, counts, opts = {}) {
  const total = counts.reduce((a, b) => a + b, 0);
  return h('div', { class: 'bars' }, labels.map((label, i) => {
    const pct = total ? Math.round((counts[i] * 100) / total) : 0;
    const cls = 'bar' + (opts.correctIdx === i ? ' correct' : '') + (opts.mine && opts.mine.includes(i) ? ' mine' : '');
    return h('div', { class: cls },
      h('div', { class: 'bar-label' }, label,
        opts.correctIdx === i ? h('span', { class: 'tag ok' }, 'Correct') : null,
        opts.mine && opts.mine.includes(i) ? h('span', { class: 'tag' }, 'Your choice') : null),
      h('div', { class: 'bar-track' },
        h('div', { class: 'bar-fill', style: { width: pct + '%', background: opts.correctIdx === i ? '#16a34a' : PALETTE[i % PALETTE.length] } }),
        h('span', { class: 'bar-val' }, counts[i] + ' · ' + pct + '%')));
  }));
}

function renderWordCloud(words) {
  if (!words.length) return h('p', { class: 'muted' }, 'No words yet.');
  const max = Math.max(...words.map((w) => w.c));
  return h('div', { class: 'cloud' }, words.map((w, i) =>
    h('span', { class: 'cloud-word', style: { fontSize: 16 + Math.round((w.c / max) * 40) + 'px', color: PALETTE[i % PALETTE.length] } }, w.w)));
}

function renderRating(res) {
  return h('div', { class: 'rating' },
    h('div', { class: 'rating-avg' }, res.total ? res.avg.toFixed(1) : '–', h('span', { class: 'rating-of' }, ' / 5')),
    h('div', { class: 'muted' }, res.total + (res.total === 1 ? ' rating' : ' ratings')),
    renderBars(['5 stars', '4 stars', '3 stars', '2 stars', '1 star'], [...res.dist].reverse()));
}

function renderTexts(texts) {
  if (!texts.length) return h('p', { class: 'muted' }, 'No answers yet.');
  return h('div', { class: 'texts' }, texts.map((t) => h('div', { class: 'text-card' }, t)));
}

function renderRanking(options, scores) {
  const order = options.map((o, i) => ({ o, s: scores[i] })).sort((a, b) => b.s - a.s);
  const max = Math.max(1, ...scores);
  return h('div', { class: 'bars' }, order.map((r, i) =>
    h('div', { class: 'bar' },
      h('div', { class: 'bar-label' }, h('b', null, (i + 1) + '. '), r.o),
      h('div', { class: 'bar-track' },
        h('div', { class: 'bar-fill', style: { width: Math.round((r.s / max) * 100) + '%', background: PALETTE[i % PALETTE.length] } }),
        h('span', { class: 'bar-val' }, r.s + ' pts')))));
}

function renderResults(item, opts = {}) {
  const r = item.results;
  if (!r) return h('p', { class: 'muted' }, 'Results are hidden.');
  if (r.hidden) return h('p', { class: 'muted' }, 'Results are hidden by the host. ' + r.total + ' responded.');
  switch (item.type) {
    case 'mc': return renderBars(item.options, r.counts, { mine: opts.mine });
    case 'quiz':
      if (r.counts) return renderBars(item.options, r.counts, { correctIdx: item.correctIdx, mine: opts.mine });
      return h('p', { class: 'muted' }, r.total + ' answered');
    case 'rating': return renderRating(r);
    case 'wordcloud': return renderWordCloud(r.words);
    case 'text': return renderTexts(r.texts);
    case 'ranking': return renderRanking(item.options, r.scores);
    default: return null;
  }
}

function renderLeaderboard(rows, meName) {
  if (!rows.length) return h('p', { class: 'muted' }, 'The leaderboard appears after the first quiz question is closed.');
  return h('ol', { class: 'leaderboard' }, rows.map((r) =>
    h('li', { class: meName && r.name === meName ? 'me' : '' },
      h('span', { class: 'lb-rank' }, r.rank), h('span', { class: 'lb-name' }, r.name), h('span', { class: 'lb-score' }, r.score))));
}

const TYPE_LABEL = { mc: 'Multiple choice', wordcloud: 'Word cloud', rating: 'Rating', text: 'Open text', ranking: 'Ranking', quiz: 'Quiz' };

// Updates every .countdown element inside root while the quiz is open.
function startCountdown(getItem, root) {
  setInterval(() => {
    const it = getItem();
    for (const el of root.querySelectorAll('.countdown')) {
      if (!it || it.type !== 'quiz' || it.status !== 'open' || !it.endsAt) { el.textContent = ''; continue; }
      const left = Math.max(0, Math.ceil((it.endsAt - serverTime()) / 1000));
      el.textContent = left + 's';
      el.classList.toggle('low', left <= 5);
    }
  }, 250);
}
