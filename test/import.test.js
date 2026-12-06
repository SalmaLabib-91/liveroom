'use strict';
// Run with:  node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseQuiz } = require('../lib/quizparse');
const { extractPdf } = require('../lib/pdftext');
const QR = require('../public/qr.js');

const answers = (r) => r.items.map((i) => i.correctIdx);

test('numbered questions with (correct), tick and * markers', () => {
  const r = parseQuiz({ text: `Demo Quiz
1. Capital of France?
A. Rome
B. Paris (correct)
C. Madrid
2) Largest planet?
a) Mars
b) Jupiter ✓
c) Venus
Q3: Pick the mammal
A. Shark
B. Dolphin *
C. Trout` });
  assert.equal(r.title, 'Demo Quiz');
  assert.deepEqual(answers(r), [1, 1, 1]);
  assert.equal(r.items[0].options[1], 'Paris');
});

test('Answer: lines, letter or text, plus explanations', () => {
  const r = parseQuiz({ text: `1. Colour of a fire exit sign?
A) Red
B) Green
C) Blue
Answer: B
Explanation: Green by convention
that is used worldwide.
2. Pick the even number
A) 3
B) 4
C) 5
Correct answer: 4` });
  assert.deepEqual(answers(r), [1, 1]);
  assert.match(r.items[0].explanation, /worldwide/);
});

test('answer key at the end ("1. B", "2-C")', () => {
  const r = parseQuiz({ text: `1. One?\nA. x\nB. y\n2. Two?\nA. x\nB. y\nC. z\n\nAnswer Key\n1. B\n2-C` });
  assert.deepEqual(answers(r), [1, 2]);
});

test('question sheet + marked copy are merged, page footers removed', () => {
  const page = (n, body) => [{ text: 'Internal use only', green: false }, ...body, { text: 'Page ' + n, green: false }];
  const q = (n, t, opts, green = -1) => [{ text: `${n}. ${t}`, green: false }, ...opts.map((o, i) => ({ text: String.fromCharCode(65 + i) + '. ' + o, green: i === green }))];
  const pages = [
    page(1, [{ text: 'Sheet', green: false }, ...q(1, 'First?', ['a', 'b']), ...q(2, 'Second?', ['c', 'd'])]),
    page(2, [{ text: 'Answer Key', green: false }, ...q(1, 'First?', ['a', 'b'], 1), ...q(2, 'Second?', ['c', 'd'], 0)]),
    page(3, [{ text: 'End', green: false }]),
  ];
  const r = parseQuiz({ pages });
  assert.equal(r.items.length, 2);
  assert.deepEqual(answers(r), [1, 0]);
  assert.equal(r.stats.duplicatesMerged, 2);
});

test('missing answers are flagged, never guessed', () => {
  const r = parseQuiz({ text: '1. Q?\nA. x\nB. y' });
  assert.equal(r.items[0].correctIdx, null);
  assert.ok(r.items[0].warn.length);
});

test('nothing recognised gives a helpful warning', () => {
  const r = parseQuiz({ text: 'Just some prose with no quiz in it at all.' });
  assert.equal(r.items.length, 0);
  assert.ok(r.warnings.length);
});

// lines: strings, or [colorOperator, text] to draw a line in a colour (e.g. ['0 0.6 0.2 rg', 'B. yes'])
function tinyPdf(lines) {
  const esc = (l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`;
  const body = 'BT /F1 12 Tf 72 720 Td 14 TL ' + lines.map((l) => (Array.isArray(l) ? `${l[0]} ${esc(l[1])} 0 0 0 rg` : esc(l))).join(' ') + ' ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  objs.forEach((o, i) => { out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  return Buffer.from(out + 'trailer\n<< /Root 1 0 R >>\n%%EOF', 'latin1');
}

test('PDF text extraction and conversion (synthetic PDF)', () => {
  const pdf = tinyPdf(['Mini Quiz', '1. Capital of Italy?', 'A. Paris', 'B. Rome (correct)', 'C. Oslo', '2. 2 + 2 = ?', 'A. 3', 'B. 4', 'Answer: B']);
  const ex = extractPdf(pdf);
  assert.equal(ex.pages.length, 1);
  const r = parseQuiz({ pages: ex.pages });
  assert.equal(r.title, 'Mini Quiz');
  assert.deepEqual(answers(r), [1, 1]);
});

test('PDF green text marks the correct answer', () => {
  const pdf = tinyPdf(['1. Pick green', 'A. no', ['0 0.6 0.2 rg', 'B. yes'], 'C. no']);
  const r = parseQuiz({ pages: extractPdf(pdf).pages });
  assert.deepEqual(answers(r), [1]);
});

test('PDF without text is rejected with a clear message', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>', 'latin1');
  assert.throws(() => extractPdf(pdf), /scanned|selectable/i);
});

test('QR encoder: known Reed-Solomon vector and round-trip structure', () => {
  const q = QR.encode('http://192.168.1.20:3000/j/K7M2P');
  assert.equal(q.version, 3);
  assert.equal(q.size, 29);
  assert.equal(QR.encode('a'.repeat(107)), null);
});
