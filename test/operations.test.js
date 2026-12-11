'use strict';

// Deleting documents, and refusing to hand on records whose approval was altered.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-'));
process.env.DATA_DIR = DATA_DIR;
const store = require('../src/store');
const documents = require('../src/documents');
const auth = require('../src/auth');
const { approve } = require('../src/review');
const { createServer } = require('../src/server');

const PASSWORD = 'correct horse battery';
const record = (n, extra = {}) => ({
  id: crypto.randomUUID(), filename: `secret-name-${n}.pdf`, kind: 'pdf', sha256: crypto.createHash('sha256').update(`doc${n}`).digest('hex'),
  uploadedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(), state: 'in_review', docType: 'bill_of_lading', lane: 'fast', revision: 1,
  extractorVersion: 'rules-0.1', approval: null, pages: [], warnings: [],
  fields: [{ key: 'bl_number', label: 'B/L number', group: 'Document', kind: 'id', status: 'confirm', value: 'ABC123', display: 'ABC123', reasons: [], evidence: [], human: null }],
  ...extra,
});
const put = (r) => {
  fs.mkdirSync(path.join(store.dirFor(r.id), 'pages'), { recursive: true });
  fs.writeFileSync(path.join(store.dirFor(r.id), 'original.pdf'), '%PDF-1.4 x');
  store.saveRecord(r.id, r);
  store.appendAudit(r.id, { at: 'now', actor: 'system', action: 'document.received' });
  return r;
};
const approvedRecord = (n) => { const base = put(record(n)); const done = approve(base, { expectedRevision: 1, actor: 'ann@example.com' }).record; store.saveRecord(base.id, done); return done; };

test('deleting removes every file and the index entry, and leaves a line with no document text', () => {
  store.loadIndex();
  const r = put(record(1));
  const before = store.countDocuments();
  const result = documents.deleteDocument(r.id, { reason: 'Client asked for removal' }, 'ann@example.com');
  assert.deepEqual(result, { ok: true });
  assert.equal(fs.existsSync(store.dirFor(r.id)), false);
  assert.equal(store.countDocuments(), before - 1);
  const lines = fs.readFileSync(path.join(DATA_DIR, 'deleted.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const line = lines.find((l) => l.id === r.id);
  assert.equal(line.actor, 'ann@example.com');
  assert.equal(line.reason, 'Client asked for removal');
  assert.equal(line.sha256, r.sha256);
  assert.ok(!JSON.stringify(line).includes('secret-name'), 'no file name or text is kept');
});

test('a deletion needs a reason, and a document being read cannot be deleted', () => {
  const r = put(record(2));
  assert.throws(() => documents.deleteDocument(r.id, { reason: 'no' }, 'a'), (e) => e.status === 400);
  assert.throws(() => documents.deleteDocument(r.id, {}, 'a'), (e) => e.status === 400);
  const reading = put(record(3, { state: 'processing' }));
  assert.throws(() => documents.deleteDocument(reading.id, { reason: 'too soon to delete' }, 'a'), (e) => e.status === 409);
  assert.equal(fs.existsSync(store.dirFor(reading.id)), true);
  assert.throws(() => documents.deleteDocument(crypto.randomUUID(), { reason: 'does not exist' }, 'a'), (e) => e.status === 404);
});

test('after deleting the first copy, the next copy becomes the duplicate reference', () => {
  const first = put(record(4, { sha256: 'same-content' }));
  const second = put(record(5, { sha256: 'same-content' }));
  assert.equal(store.findBySha('same-content'), first.id);
  documents.deleteDocument(first.id, { reason: 'removing the first copy' }, 'a');
  assert.equal(store.findBySha('same-content'), second.id);
  documents.deleteDocument(second.id, { reason: 'removing the last copy' }, 'a');
  assert.equal(store.findBySha('same-content'), null);
});

async function withServer(fn) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const api = (base, url, { method = 'GET', body, cookie } = {}) => fetch(base + url, {
  method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined,
});

test('only an admin can delete over the API', async () => {
  fs.rmSync(path.join(DATA_DIR, 'users.json'), { force: true });
  auth.resetState();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  await auth.createUser({ email: 'root@example.com', role: 'admin', password: PASSWORD });
  const cookieFor = async (base, email) => (await api(base, '/api/login', { method: 'POST', body: { email, password: PASSWORD } })).headers.get('set-cookie').split(';')[0];
  try {
    await withServer(async (base) => {
      const approver = await cookieFor(base, 'ann@example.com');
      const admin = await cookieFor(base, 'root@example.com');
      const r = put(record(6));
      assert.equal((await api(base, `/api/docs/${r.id}`, { method: 'DELETE', body: { reason: 'cleaning up old data' }, cookie: approver })).status, 403);
      assert.equal(fs.existsSync(store.dirFor(r.id)), true);
      assert.equal((await api(base, `/api/docs/${r.id}`, { method: 'DELETE', body: { reason: 'cleaning up old data' }, cookie: admin })).status, 200);
      assert.equal(fs.existsSync(store.dirFor(r.id)), false);
      const line = fs.readFileSync(path.join(DATA_DIR, 'deleted.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.id === r.id);
      assert.equal(line.actor, 'root@example.com');
    });
  } finally {
    fs.rmSync(path.join(DATA_DIR, 'users.json'), { force: true });
    auth.resetState();
  }
});

test('an altered approved record is flagged on its page and blocks the CSV export', async () => {
  const good = approvedRecord(10);
  await withServer(async (base) => {
    assert.equal((await api(base, '/api/export.csv')).status, 200, 'exports fine while everything matches');
    assert.equal((await (await api(base, `/api/docs/${good.id}`)).json()).approvalIntact, true);

    // someone edits the stored approval behind the app's back
    const file = path.join(store.dirFor(good.id), 'record.json');
    const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
    edited.approval.snapshot.fields[0].display = 'TAMPERED';
    fs.writeFileSync(file, JSON.stringify(edited));

    assert.equal((await (await api(base, `/api/docs/${good.id}`)).json()).approvalIntact, false);
    const blocked = await api(base, '/api/export.csv');
    assert.equal(blocked.status, 409);
    const message = (await blocked.json()).error;
    assert.match(message, /Export blocked/);
    assert.ok(message.includes(good.id));
  });
});
