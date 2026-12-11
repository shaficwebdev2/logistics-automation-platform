'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { toCsv, safeCell } = require('../src/export');

test('safeCell neutralises spreadsheet formulas and quotes awkward text', () => {
  assert.equal(safeCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(safeCell('+1234'), "'+1234");
  assert.equal(safeCell('-5'), "'-5");
  assert.equal(safeCell('@cmd'), "'@cmd");
  assert.equal(safeCell('\tx'), "'\tx");
  assert.equal(safeCell('plain'), 'plain');
  assert.equal(safeCell('a,b'), '"a,b"');
  assert.equal(safeCell('say "hi"'), '"say ""hi"""');
  assert.equal(safeCell('line one\nline two'), 'line one | line two');
  assert.equal(safeCell(null), '');
});

const f = (key, display, value = display, kind = 'text', group = 'Document') => ({ key, label: key, group, kind, display, value, status: 'confirm', human: null });
const approved = (id, fields, extra = {}) => ({
  id, filename: `${id}.pdf`, docType: 'bill_of_lading', state: 'approved',
  approval: { at: '2026-11-25T10:00:00Z', hash: 'h'.repeat(64), snapshot: { fields } }, ...extra,
});

test('CSV has one row per container and carries the approval fingerprint', () => {
  const doc = approved('d1', [
    f('bl_number', 'ABC123', 'ABC123', 'id'), f('shipper', 'Oceanic Co.\n12 Harbour Rd', 'x', 'party'),
    f('container.1.number', 'CSQU3054383', 'CSQU3054383', 'container', 'Container 1'), f('container.1.seal', 'SL-1', 'SL-1', 'text', 'Container 1'),
    f('container.1.packages', '30 cartons', 30, 'number', 'Container 1'), f('container.1.gross_weight', '198 kg', 198, 'weight', 'Container 1'),
    f('container.2.number', 'TGHU1234560', 'TGHU1234560', 'container', 'Container 2'), f('container.2.gross_weight', '5000 kg', 5000, 'weight', 'Container 2'),
  ]);
  const csv = toCsv([doc]);
  const lines = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(lines[1], /d1\.pdf,bill_of_lading,2026-11-25T10:00:00Z,h{64},ABC123,,Oceanic Co\. \| 12 Harbour Rd/);
  assert.match(lines[1], /CSQU3054383,SL-1,30,cartons,198$/);
  assert.match(lines[2], /TGHU1234560,,,,5000$/);
});

test('documents without containers still export one row', () => {
  const invoice = approved('inv', [f('invoice_number', 'INV-1', 'INV-1', 'id'), f('total', 'EUR 1250.00', 1250, 'money')], { docType: 'invoice' });
  const lines = toCsv([invoice]).replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /INV-1/);
  assert.match(lines[1], /,1250,EUR,|EUR/);
});

test('only approved documents are exported', () => {
  const pending = { id: 'p', filename: 'p.pdf', state: 'in_review', approval: null, fields: [] };
  const failed = { id: 'q', filename: 'q.pdf', state: 'failed', approval: null, fields: [] };
  assert.equal(toCsv([pending, failed]).replace(/^\uFEFF/, '').trim().split('\r\n').length, 1);
});

test('a dangerous cell value is neutralised in the finished file', () => {
  const doc = approved('x', [f('shipper', '=HYPERLINK("http://evil")', 'x', 'party')]);
  assert.match(toCsv([doc]), /"'=HYPERLINK\(""http:\/\/evil""\)"/);
});

const { approve } = require('../src/review');

const invoiceRecord = (fields) => ({
  id: 'i1', filename: 'inv.pdf', sha256: 'x', docType: 'invoice', state: 'in_review', revision: 1, extractorVersion: 'rules-0.1', approval: null, fields,
});
const live = (key, kind, value, display) => ({ key, label: key, group: 'Document', kind, status: 'confirm', value, display, human: null });
const cells = (csv) => {
  const [header, row] = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
  const names = header.split(',');
  const values = row.split(',');
  return Object.fromEntries(names.map((n, i) => [n, values[i]]));
};

test('a really approved invoice exports its total as a number with a separate currency column', () => {
  const approved = approve(invoiceRecord([live('invoice_number', 'id', 'INV-1', 'INV-1'), live('total', 'money', 1250, 'EUR 1250.00')]), { expectedRevision: 1 }).record;
  assert.ok(approved.approval.snapshot.fields.every((f) => f.kind), 'every snapshot field keeps its kind');
  const row = cells(toCsv([approved]));
  assert.equal(row.total, '1250');
  assert.equal(row.currency, 'EUR');
});

test('an older approval without field kinds still exports numbers as numbers', () => {
  const legacy = approved('old', [{ key: 'total', label: 'Total', group: 'Document', display: 'EUR 99019.20', value: 99019.2, status: 'confirm', human: null }], { docType: 'invoice' });
  assert.equal(cells(toCsv([legacy])).total, '99019.2');
});
