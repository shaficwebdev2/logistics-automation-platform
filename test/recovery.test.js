'use strict';

// What happens when the server stops at the wrong moment. A document that was received must
// never disappear: it is read again on the next start, or failed with a clear reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { missingTools } = require('../src/tools');
const { BILL, SLOW } = require('./helpers/make-pdf');

const toolsMissing = missingTools();
const skip = toolsMissing.length > 0 && `missing ${toolsMissing.join(', ')}`;
const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs, message) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out: ${message}`);
    await sleep(150);
  }
}

// ---- in this process ----

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-'));
const store = require('../src/store');
const documents = require('../src/documents');

const processingRecord = (id, extra = {}) => ({
  id, filename: 'left-behind.pdf', kind: 'pdf', size: BILL.length, sha256: crypto.createHash('sha256').update(BILL).digest('hex'),
  uploadedAt: new Date().toISOString(), duplicateOf: null, revision: 1, state: 'processing', attempts: 0, approval: null,
  extractorVersion: 'rules-0.1', docType: 'unknown', classification: null, textMethod: null, warnings: [], pages: [], fields: [], lane: 'deep', laneReasons: [], ...extra,
});
const place = (id, withRecord, extra) => {
  fs.mkdirSync(path.join(store.dirFor(id), 'pages'), { recursive: true });
  fs.writeFileSync(path.join(store.dirFor(id), 'original.pdf'), BILL);
  if (withRecord) store.saveRecord(id, processingRecord(id, extra));
};

test('documents left "processing" and uploads that never got a record are read at start-up', { skip, timeout: 60000 }, async () => {
  const interrupted = crypto.randomUUID();
  const orphan = crypto.randomUUID();
  place(interrupted, true);
  place(orphan, false); // stored, but the server stopped before writing its record
  fs.mkdirSync(store.TMP_DIR, { recursive: true });
  fs.writeFileSync(path.join(store.TMP_DIR, 'x.part'), 'x'); // a half-finished upload

  const outcome = documents.recoverInterrupted();
  assert.deepEqual(outcome, { orphans: 1, requeued: 2 });
  assert.equal(fs.existsSync(path.join(store.TMP_DIR, 'x.part')), false, 'half-finished uploads are cleared');

  for (const id of [interrupted, orphan]) {
    const record = await waitFor(() => { const r = store.loadRecord(id); return r.state !== 'processing' && r; }, 40000, `document ${id} read`);
    assert.equal(record.state, 'in_review');
    assert.equal(record.docType, 'bill_of_lading');
    assert.ok(record.fields.length > 0);
  }
  assert.match(store.loadRecord(orphan).filename, /^recovered-/);
  assert.ok(store.readAudit(orphan).entries.some((e) => e.action === 'document.recovered'));
  assert.equal(store.readAudit(interrupted).intact, true);
});

test('a document that keeps crashing the reader is failed after a few attempts, not retried forever', async () => {
  const id = crypto.randomUUID();
  place(id, true, { attempts: 3 });
  documents.recoverInterrupted();
  const record = await waitFor(() => { const r = store.loadRecord(id); return r.state !== 'processing' && r; }, 10000, 'attempt limit');
  assert.equal(record.state, 'failed');
  assert.match(record.error, /interrupted several times/);
  assert.doesNotMatch(record.error, /code|exit|tesseract/i);
});

// ---- a real server process that is killed, then started again ----

function startServer(dataDir, port) {
  const child = spawn('node', ['src/server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(port) }, stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { if (String(chunk).includes('listening')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited early (${code})`)));
    setTimeout(() => reject(new Error('server did not start')), 15000);
  });
  return { child, ready };
}

const getJson = async (url) => (await fetch(url)).json();

test('kill -9 while a document is being read: nothing is lost, and it is read after restart', { skip, timeout: 90000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill9-'));
  const port = 19300 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  let server = startServer(dataDir, port);
  try {
    await server.ready;
    const upload = await fetch(`${base}/api/docs`, { method: 'POST', headers: { 'X-Filename': 'slow-poster.pdf' }, body: SLOW });
    assert.equal(upload.status, 202);
    const { id } = await upload.json();
    await sleep(600); // reading has started but cannot have finished: the page is huge
    server.child.kill('SIGKILL');
    await new Promise((resolve) => server.child.on('exit', resolve));

    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, id, 'record.json'), 'utf8'));
    assert.equal(onDisk.state, 'processing', 'the interrupted document is on disk, waiting');

    server = startServer(dataDir, port);
    await server.ready;
    const finished = await waitFor(async () => { const d = await getJson(`${base}/api/docs/${id}`); return d.state !== 'processing' && d; }, 60000, 'document read after restart');
    assert.equal(finished.state, 'in_review');
    assert.equal(finished.attempts, 2, 'it was read a second time after the crash');
    const list = await getJson(`${base}/api/docs`);
    assert.equal(list.total, 1);
    assert.equal(finished.audit.filter((e) => e.action === 'document.read').length, 1);
  } finally {
    server.child.kill('SIGKILL');
  }
});
