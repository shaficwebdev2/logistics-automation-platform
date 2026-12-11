'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const crypto = require('crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
const store = require('../src/store');
const { receiveUpload } = require('../src/upload');

const record = (n, extra = {}) => ({
  id: crypto.randomUUID(), filename: `f${n}.pdf`, kind: 'pdf', sha256: crypto.createHash('sha256').update(`doc${n}`).digest('hex'),
  uploadedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(), state: 'in_review', docType: 'bill_of_lading', lane: 'deep',
  fields: [{ key: 'a', status: 'review', human: null }, { key: 'b', status: 'confirm', human: null }], ...extra,
});
const put = (r) => { fs.mkdirSync(store.dirFor(r.id), { recursive: true }); store.saveRecord(r.id, r); };

test('the index lists newest first, counts, pages, and counts open items', () => {
  store.loadIndex();
  const records = [1, 2, 3, 4, 5].map((n) => record(n));
  records.forEach(put);
  const list = store.listSummaries();
  assert.deepEqual(list.map((s) => s.filename), ['f5.pdf', 'f4.pdf', 'f3.pdf', 'f2.pdf', 'f1.pdf']);
  assert.equal(store.countDocuments(), 5);
  assert.deepEqual(store.listSummaries({ limit: 2, offset: 1 }).map((s) => s.filename), ['f4.pdf', 'f3.pdf']);
  assert.equal(list[0].flagged, 1);
  list[0].filename = 'changed'; // the caller got a copy
  assert.equal(store.listSummaries()[0].filename, 'f5.pdf');
});

test('updating a record updates its summary without duplicating it', () => {
  const r = record(9);
  put(r);
  const before = store.countDocuments();
  store.saveRecord(r.id, { ...r, state: 'approved', fields: [] });
  assert.equal(store.countDocuments(), before);
  const summary = store.listSummaries().find((s) => s.id === r.id);
  assert.equal(summary.state, 'approved');
  assert.equal(summary.flagged, 0);
});

test('the index is rebuilt from disk, and duplicates are found by content hash', () => {
  const [first, second] = [record(20), record(21)];
  put(first); put(second);
  store.loadIndex();
  assert.ok(store.listSummaries().some((s) => s.id === first.id));
  assert.equal(store.findBySha(first.sha256), first.id);
  assert.equal(store.findBySha('nope'), null);
});

test('only approved records are yielded for export', () => {
  const approved = record(30, { state: 'approved', approval: { at: 'x' } });
  put(approved);
  const ids = [...store.approvedRecords()].map((r) => r.id);
  assert.ok(ids.includes(approved.id));
  assert.ok(ids.every((id) => store.loadRecord(id).state === 'approved'));
});

test('a folder with an original but no record is found as an orphan', () => {
  const id = crypto.randomUUID();
  fs.mkdirSync(store.dirFor(id), { recursive: true });
  fs.writeFileSync(path.join(store.dirFor(id), 'original.pdf'), '%PDF-1.4 orphan');
  fs.mkdirSync(store.dirFor(crypto.randomUUID()), { recursive: true }); // an empty folder is not an orphan
  assert.deepEqual(store.findOrphans().filter((x) => x === id), [id]);
  const info = store.describeOrphan(id);
  assert.equal(info.kind, 'pdf');
  assert.equal(info.size, 15);
  assert.equal(info.sha256, crypto.createHash('sha256').update('%PDF-1.4 orphan').digest('hex'));
});

test('the audit log is chained: editing or removing a line is detected', () => {
  const id = crypto.randomUUID();
  fs.mkdirSync(store.dirFor(id), { recursive: true });
  store.appendAudit(id, { at: '1', action: 'one' });
  store.appendAudit(id, { at: '2', action: 'two' });
  store.appendAudit(id, { at: '3', action: 'three' });
  let result = store.readAudit(id);
  assert.equal(result.intact, true);
  assert.deepEqual(result.entries.map((e) => e.action), ['one', 'two', 'three']);

  const file = path.join(store.dirFor(id), 'audit.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  fs.writeFileSync(file, `${lines[0]}\n${lines[1].replace('two', 'TWO')}\n${lines[2]}\n`);
  assert.equal(store.readAudit(id).intact, false, 'an edited line is detected');
  fs.writeFileSync(file, `${lines[0]}\n${lines[2]}\n`);
  assert.equal(store.readAudit(id).intact, false, 'a removed line is detected');
  fs.writeFileSync(file, `${lines[1]}\n${lines[0]}\n${lines[2]}\n`);
  assert.equal(store.readAudit(id).intact, false, 'reordering is detected');
});

const fakeRequest = (chunks, headers = {}) => {
  const stream = new PassThrough();
  stream.headers = headers;
  setImmediate(() => { chunks.forEach((c) => stream.write(c)); stream.end(); });
  return stream;
};

test('an upload is streamed to disk with its size, hash and first bytes', async () => {
  const tempPath = store.newTempPath();
  const upload = await receiveUpload(fakeRequest([Buffer.from('%PDF-1.4 '), Buffer.from('hello world')]), tempPath);
  assert.equal(upload.size, 20);
  assert.equal(upload.sha256, crypto.createHash('sha256').update('%PDF-1.4 hello world').digest('hex'));
  assert.equal(upload.head.toString(), '%PDF-1.4 hello world');
  assert.equal(fs.readFileSync(tempPath, 'utf8'), '%PDF-1.4 hello world');
});

test('an upload over the limit is stopped and its partial file removed', async () => {
  const tempPath = store.newTempPath();
  await assert.rejects(receiveUpload(fakeRequest([Buffer.alloc(8), Buffer.alloc(8)]), tempPath, 10), (e) => e.status === 413);
  assert.equal(fs.existsSync(tempPath), false);
  await assert.rejects(receiveUpload(fakeRequest([], { 'content-length': '999' }), store.newTempPath(), 10), (e) => e.status === 413);
});

test('leftover part-files are cleared at start-up', () => {
  const leftover = store.newTempPath();
  fs.writeFileSync(leftover, 'half an upload');
  store.clearTemp();
  assert.equal(fs.existsSync(leftover), false);
});

test('a few thousand documents list quickly once indexed', () => {
  store.loadIndex();
  const base = record(40);
  for (let i = 0; i < 1500; i++) put({ ...base, id: crypto.randomUUID(), uploadedAt: new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString(), sha256: String(i) });
  const t0 = Date.now();
  store.loadIndex();
  const loadMs = Date.now() - t0;
  const t1 = Date.now();
  for (let i = 0; i < 20; i++) { store.listSummaries({ limit: 50 }); store.countDocuments(); }
  const listMs = (Date.now() - t1) / 20;
  assert.ok(store.countDocuments() >= 1500);
  assert.ok(loadMs < 5000, `index load took ${loadMs} ms`);
  assert.ok(listMs < 50, `a list took ${listMs} ms`);
});
