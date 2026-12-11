'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyAction, approve, isOpen, RuleError } = require('../src/review');

const field = (props) => ({ key: 'x', label: 'X', group: 'Document', kind: 'text', status: 'confirm', value: 'v', display: 'v', reasons: [], evidence: [], human: null, editable: true, ...props });
const record = (fields, extra = {}) => ({
  id: 'id', filename: 'f.pdf', sha256: 'abc', docType: 'bill_of_lading', state: 'in_review', revision: 1,
  extractorVersion: 'rules-0.1', approval: null, fields, ...extra,
});
const failsWith = (fn, status, pattern) => assert.throws(fn, (e) => e instanceof RuleError && e.status === status && pattern.test(e.message));

test('an edit made against an old revision is rejected', () => {
  const r = record([field({ key: 'a', status: 'review' })]);
  failsWith(() => applyAction(r, { key: 'a', action: 'confirm', reason: 'ok ok', expectedRevision: 0 }), 409, /changed since/);
  failsWith(() => applyAction(r, { key: 'a', action: 'confirm', reason: 'ok ok' }), 400, /expectedRevision/);
});

test('accepting a flagged value needs a written reason; an unflagged one does not', () => {
  const r = record([field({ key: 'a', status: 'review' }), field({ key: 'b', status: 'confirm' })]);
  failsWith(() => applyAction(r, { key: 'a', action: 'confirm', expectedRevision: 1 }), 400, /reason/);
  failsWith(() => applyAction(r, { key: 'a', action: 'confirm', reason: ' ', expectedRevision: 1 }), 400, /reason/);
  const done = applyAction(r, { key: 'a', action: 'confirm', reason: 'Checked the paper copy', expectedRevision: 1 });
  assert.equal(done.record.fields[0].human.action, 'confirmed');
  assert.equal(done.record.revision, 2);
  assert.equal(applyAction(r, { key: 'b', action: 'confirm', expectedRevision: 1 }).record.fields[1].human.action, 'confirmed');
});

test('the original record is never modified', () => {
  const r = record([field({ key: 'a', status: 'review' })]);
  const before = JSON.stringify(r);
  applyAction(r, { key: 'a', action: 'confirm', reason: 'fine here', expectedRevision: 1 });
  assert.equal(JSON.stringify(r), before);
});

test('corrections are checked for the field kind', () => {
  const r = record([
    field({ key: 'box', kind: 'container', status: 'review', display: 'MSCU7234567' }),
    field({ key: 'when', kind: 'date', status: 'review', display: '03/04/2026' }),
    field({ key: 'kg', kind: 'weight', status: 'review', display: '24.200 KG' }),
    field({ key: 'name', kind: 'party', status: 'review', display: 'old' }),
  ]);
  failsWith(() => applyAction(r, { key: 'box', action: 'correct', value: 'hello', expectedRevision: 1 }), 400, /container number/);
  failsWith(() => applyAction(r, { key: 'when', action: 'correct', value: '03/04/2026', expectedRevision: 1 }), 400, /swapped/);
  failsWith(() => applyAction(r, { key: 'kg', action: 'correct', value: '24.200 KG', expectedRevision: 1 }), 400, /unclear/);
  failsWith(() => applyAction(r, { key: 'name', action: 'correct', value: '   ', expectedRevision: 1 }), 400, /empty/);

  const date = applyAction(r, { key: 'when', action: 'correct', value: '15 April 2026', expectedRevision: 1 }).record.fields[1];
  assert.equal(date.value, '2026-04-15');
  assert.equal(date.human.previous.display, '03/04/2026');
  const kg = applyAction(r, { key: 'kg', action: 'correct', value: '24,200 KG', expectedRevision: 1 }).record.fields[2];
  assert.equal(kg.value, 24200);
});

test('keeping a container number that fails its check digit needs a reason', () => {
  const r = record([field({ key: 'box', kind: 'container', status: 'verified', display: 'CSQU3054383' })]);
  failsWith(() => applyAction(r, { key: 'box', action: 'correct', value: 'CSQU3054384', expectedRevision: 1 }), 400, /check digit/);
  const kept = applyAction(r, { key: 'box', action: 'correct', value: 'CSQU3054384', reason: 'Printed that way on the seal tag', expectedRevision: 1 });
  assert.equal(kept.record.fields[0].value, 'CSQU3054384');
  const fine = applyAction(r, { key: 'box', action: 'correct', value: 'csqu 305438-3', expectedRevision: 1 });
  assert.equal(fine.record.fields[0].value, 'CSQU3054383');
});

test('notes cannot be edited, only confirmed with a reason', () => {
  const r = record([field({ key: 'n', kind: 'note', status: 'review', editable: false })]);
  failsWith(() => applyAction(r, { key: 'n', action: 'correct', value: 'x', expectedRevision: 1 }), 400, /cannot be edited/);
  assert.equal(applyAction(r, { key: 'n', action: 'confirm', reason: 'Checked, nothing missed', expectedRevision: 1 }).record.fields[0].human.action, 'confirmed');
});

test('approval waits until every flagged item has a decision', () => {
  const r = record([field({ key: 'a', status: 'review' }), field({ key: 'b', status: 'missing' }), field({ key: 'c', status: 'confirm' })]);
  assert.deepEqual(r.fields.filter(isOpen).map((f) => f.key), ['a', 'b']);
  assert.throws(() => approve(r, { expectedRevision: 1 }), (e) => e.status === 409 && e.open.length === 2);
});

test('approval needs a known document type and the current revision', () => {
  failsWith(() => approve(record([field({})], { docType: 'unknown' }), { expectedRevision: 1 }), 409, /document type/);
  failsWith(() => approve(record([field({})]), { expectedRevision: 7 }), 409, /changed since/);
});

test('approval freezes a fingerprinted snapshot and locks the document', () => {
  const r = record([field({ key: 'a', display: 'MAEU1' })]);
  const first = approve(r, { expectedRevision: 1 });
  assert.equal(first.record.state, 'approved');
  assert.match(first.record.approval.hash, /^[a-f0-9]{64}$/);
  assert.equal(first.record.approval.snapshot.revision, 1);
  // same content, same fingerprint; different content, different fingerprint
  assert.equal(approve(r, { expectedRevision: 1 }).record.approval.hash.length, 64);
  const changed = approve(record([field({ key: 'a', display: 'MAEU2' })]), { expectedRevision: 1 });
  assert.notEqual(first.record.approval.hash, changed.record.approval.hash);
  failsWith(() => applyAction(first.record, { key: 'a', action: 'confirm', expectedRevision: first.record.revision }), 409, /approved/);
  failsWith(() => approve(first.record, { expectedRevision: 1 }), 409, /already approved/);
});

test('the audit entry holds fingerprints, not document text', () => {
  const r = record([field({ key: 'a', status: 'review', display: 'SECRET CARGO NAME' })]);
  const { audit } = applyAction(r, { key: 'a', action: 'correct', value: 'OTHER SECRET NAME', expectedRevision: 1 });
  const text = JSON.stringify(audit);
  assert.ok(!text.includes('SECRET'));
  assert.match(audit.beforeHash, /^[a-f0-9]{16}$/);
  assert.notEqual(audit.beforeHash, audit.afterHash);
});

const { approvalIntact } = require('../src/review');

test('an approved record is intact until its snapshot is changed', () => {
  const approved = approve(record([field({ key: 'a', display: 'MAEU1', value: 'MAEU1' })]), { expectedRevision: 1 }).record;
  assert.equal(approvalIntact(approved), true);
  const roundTripped = JSON.parse(JSON.stringify(approved)); // as read back from disk
  assert.equal(approvalIntact(roundTripped), true);
  roundTripped.approval.snapshot.fields[0].display = 'MAEU2';
  assert.equal(approvalIntact(roundTripped), false, 'an edited value is detected');
  const removed = JSON.parse(JSON.stringify(approved));
  removed.approval.snapshot.fields.pop();
  assert.equal(approvalIntact(removed), false, 'a removed field is detected');
  assert.equal(approvalIntact(record([field({})])), true, 'a record that is not approved has nothing to check');
});
