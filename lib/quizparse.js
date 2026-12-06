'use strict';
/**
 * Turns quiz text (from a PDF, Word copy/paste, etc.) into LiveRoom quiz items.
 * Recognises:
 *   - numbered questions:      "1.", "1)", "Q1.", "Question 1:"
 *   - lettered options:        "A.", "A)", "(a)"
 *   - correct answers marked by: "(correct)", a tick, "*", "[x]", green text,
 *       an "Answer: B" line, or an answer key ("1. B" ... or "1-B 2-C ...")
 *   - optional "Explanation:" / "Rationale:" lines
 *   - the same quiz printed twice (question sheet + answer key): duplicates are merged
 *   - repeated page headers/footers (removed automatically)
 * parseQuiz({ pages: [[{text, green}]] } | { text: "..." }) -> { title, items, warnings, stats }
 */
const Q_RE = /^(?:q(?:uestion)?\s*)?(\d{1,3})\s*[.):\-–]\s*(\S.*)$/i;
const OPT_RE = /^\(?([A-Ha-h])\s*[.):\]\-]\s*(\S.*)$/;
const KEY_PAIR = '(?:q(?:uestion)?\\s*)?(\\d{1,3})\\s*[.):\\-\\u2013=]?\\s*\\(?([A-Ha-h])\\)?';
const KEY_LINE_RE = new RegExp('^(?:' + KEY_PAIR + '[\\s,;]*)+$', 'i');
const ANSWER_RE = /^(?:correct\s+)?(?:answer|ans|key)\s*[:=\-]\s*\(?\s*(.+?)\s*\)?\s*$/i;
const EXPL_RE = /^(?:explanation|rationale|reason|why)\s*[:\-]\s*(.*)$/i;
const HEADING_RE = /^(?:answer\s*key|answers?|solutions?|marking\s*scheme|correct\s*answers?)\b[\s:.\-]*(?:\(.*\))?$/i;
const SECTION_RE = /^(?:questions?|quiz|instructions?|part\s+\w+|section\s+\w+)\s*[:.]?$/i;
const MARK_TRAIL = /\s*(?:[\(\[]\s*(?:correct|correct answer|answer|right|true|✓|✔|x)\s*[\)\]]|[✓✔✅☑]|\*{1,2})\s*$/i;
const MARK_LEAD = /^\s*(?:[\*✓✔✅☑]|\[\s*[xX✓✔]\s*\]|\(\s*[xX✓✔]\s*\))\s*/;

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, '');
const letterIdx = (l) => l.toUpperCase().charCodeAt(0) - 65;

function toPages(input) {
  if (input.pages) return input.pages;
  const lines = String(input.text || '').replace(/\r/g, '').split('\n').map((t) => ({ text: t.normalize('NFKC').replace(/\s+/g, ' ').trim(), green: false })).filter((l) => l.text);
  return [lines];
}

function stripNoise(pages) {
  const P = pages.length;
  const pageNo = /^(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i;
  const counts = new Map();
  const key = (t) => t.toLowerCase().replace(/\d+/g, '#');
  const structural = (t) => Q_RE.test(t) || OPT_RE.test(t) || KEY_LINE_RE.test(t) || HEADING_RE.test(t) || ANSWER_RE.test(t);
  pages.forEach((p) => { for (const k of new Set(p.map((l) => key(l.text)))) counts.set(k, (counts.get(k) || 0) + 1); });
  const threshold = Math.max(2, Math.ceil(P * 0.6));
  return pages.map((p) => p.filter((l, idx) => {
    if (/^page\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(l.text)) return false;
    if (pageNo.test(l.text) && /^\d+$/.test(l.text) && (idx === 0 || idx === p.length - 1)) return false;
    if (P >= 3 && counts.get(key(l.text)) >= threshold && !structural(l.text)) return false;
    return true;
  }));
}

function parseQuiz(input) {
  const warnings = [];
  const pages = stripNoise(toPages(input));
  const lines = pages.flat();
  const blocks = [];
  const keyMap = new Map();
  let cur = null;
  let title = '';
  let pendingText = '';   // text before an "A." option when the question had no number
  let explMode = false;

  const finish = () => { if (cur) { blocks.push(cur); cur = null; } explMode = false; };
  const startBlock = (num, text) => { finish(); cur = { num, question: text, options: [], answer: null, explanation: '' }; };

  for (const ln of lines) {
    const t = ln.text;
    // answer key lines:  "1. B"  /  "Q3: C"  /  "1-B 2-C 3-A"
    if (KEY_LINE_RE.test(t)) {
      const re = new RegExp(KEY_PAIR, 'gi');
      let m, any = false;
      while ((m = re.exec(t))) { keyMap.set(+m[1], m[2].toUpperCase()); any = true; }
      if (any) { continue; }
    }
    if (HEADING_RE.test(t) || SECTION_RE.test(t)) { finish(); pendingText = ''; continue; }

    const em = EXPL_RE.exec(t);
    if (em && cur) { cur.explanation = em[1]; explMode = true; continue; }

    const qm = Q_RE.exec(t);
    if (qm && !(cur && cur.options.length && !/[?:]$/.test(cur.question) && OPT_RE.test(t))) {
      startBlock(+qm[1], qm[2]); pendingText = ''; continue;
    }

    const om = OPT_RE.exec(t);
    if (om) {
      const label = letterIdx(om[1]);
      if (!cur || (cur.options.length && label === 0 && cur.options.length >= 2)) {
        // option list without a numbered question: use the preceding text as the question
        if (!cur && !pendingText) { /* stray option, ignore */ }
        if (label === 0 && pendingText) { startBlock(blocks.length + 1, pendingText); pendingText = ''; }
        else if (!cur) continue;
        else if (label === 0) { startBlock(blocks.length + 2, pendingText || ''); pendingText = ''; }
      }
      if (cur && label === cur.options.length) {
        let text = om[2], marked = ln.green;
        if (MARK_TRAIL.test(text)) { text = text.replace(MARK_TRAIL, ''); marked = true; }
        if (MARK_LEAD.test(text)) { text = text.replace(MARK_LEAD, ''); marked = true; }
        cur.options.push({ text: text.trim(), marked });
        explMode = false;
        continue;
      }
    }

    const am = cur && ANSWER_RE.exec(t);
    if (am) { cur.answer = am[1]; explMode = false; continue; }

    if (cur) {
      if (explMode) cur.explanation += ' ' + t;
      else if (cur.options.length === 0) cur.question += ' ' + t;
      else cur.options[cur.options.length - 1].text += ' ' + t;
    } else {
      if (!title && t.length <= 120) title = t;
      pendingText = t;
    }
  }
  finish();

  // ---- merge duplicates (question sheet + answer key copy) and resolve the correct option
  const byKey = new Map();
  const merged = [];
  for (const b of blocks) {
    if (b.options.length < 1) continue;
    const k = norm(b.question).slice(0, 90);
    const prev = byKey.get(k);
    if (prev && k) {
      // fold the second copy into the first
      b.options.forEach((o, i) => {
        const j = prev.options.findIndex((p) => norm(p.text) === norm(o.text));
        const target = j >= 0 ? prev.options[j] : prev.options[i];
        if (target && o.marked) target.marked = true;
      });
      if (!prev.answer && b.answer) prev.answer = b.answer;
      if (!prev.explanation && b.explanation) prev.explanation = b.explanation;
      continue;
    }
    byKey.set(k, b);
    merged.push(b);
  }

  const items = merged.map((b, idx) => {
    const warn = [];
    const opts = b.options.map((o) => o.text);
    let correct = null;
    const flagged = b.options.map((o, i) => (o.marked ? i : -1)).filter((i) => i >= 0);
    if (flagged.length && flagged.length < b.options.length) {
      correct = flagged[0];
      if (flagged.length > 1) warn.push('More than one option was marked correct. Only the first is used.');
    }
    if (correct === null && b.answer) {
      const a = String(b.answer).trim();
      const lm = /^\(?([A-Ha-h])\)?[.)]?$/.exec(a) || /^\(?([A-Ha-h])\)?[.):]\s/.exec(a);
      if (lm && letterIdx(lm[1]) < opts.length) correct = letterIdx(lm[1]);
      else { const j = opts.findIndex((o) => norm(o) === norm(a) || (norm(a).length > 3 && norm(o).includes(norm(a)))); if (j >= 0) correct = j; }
    }
    if (correct === null && keyMap.has(b.num)) {
      const li = letterIdx(keyMap.get(b.num));
      if (li < opts.length) correct = li;
    }
    if (opts.length < 2) warn.push('Only one option was found.');
    if (correct === null) warn.push('Correct answer not detected. Choose it before importing.');
    if (opts.length > 10) warn.push('More than 10 options. Extra options were dropped.');
    return {
      type: 'quiz',
      title: b.question.replace(/\s+/g, ' ').trim(),
      options: opts.slice(0, 10),
      correctIdx: correct,
      timeLimit: 30,
      points: 1000,
      explanation: b.explanation.replace(/\s+/g, ' ').trim(),
      warn,
    };
  });

  if (!items.length) warnings.push('No questions were recognised. Questions should look like "1. Question text" followed by options "A. ...", "B. ...".');
  const missing = items.filter((i) => i.correctIdx === null).length;
  if (items.length && missing === items.length) warnings.push('No correct answers were detected. Mark them in the review screen, or add "Answer: B" lines / an answer key to the source.');
  return {
    title: (title || '').replace(/\s+/g, ' ').trim(),
    items,
    warnings,
    stats: { questions: items.length, withAnswer: items.length - missing, duplicatesMerged: blocks.length - merged.length },
  };
}

module.exports = { parseQuiz };
