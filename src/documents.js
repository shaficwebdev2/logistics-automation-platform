'use strict';

// The use-cases of the app: receive a file, read it in the background, change its type,
// correct or confirm a field, approve. The web server only translates HTTP into these calls.
//
// A document is saved the moment it is received (state "processing") and read afterwards, so an
// upload is never lost to a crash: on start-up anything still "processing" is read again.

const path = require('path');
const fs = require('fs');
const { fork } = require('child_process');
const store = require('./store');
const { extractFromPages } = require('./pipeline');
const { SCHEMAS } = require('./schemas');
const { checkUpload } = require('./upload');
const review = require('./review');
const { log } = require('./log');
const parsers = require('./parsers');
const { GENERIC_READ_ERROR } = require('./errors');

const { RuleError } = review;
const WORKER_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3; // a document that keeps crashing the reader is failed, not retried forever
const CONCURRENCY = Math.max(1, Number(process.env.READ_CONCURRENCY || 1)); // OCR is heavy; raise only on a bigger machine

// ---- the reading queue ----

const waiting = [];
const active = new Set();
const idleWaiters = [];
let stopping = false;

function pump() {
  while (!stopping && active.size < CONCURRENCY && waiting.length > 0) {
    const id = waiting.shift();
    active.add(id);
    processDocument(id)
      .catch((error) => log('error', 'reading crashed', { documentId: id, detail: String(error.message).slice(0, 300) }))
      .finally(() => {
        active.delete(id);
        idleWaiters.forEach((notify) => notify());
        pump();
      });
  }
}

function enqueue(id) {
  if (active.has(id) || waiting.includes(id)) return;
  waiting.push(id);
  pump();
}

const queueState = () => ({ waiting: waiting.length, running: active.size });

// Used on shutdown: finish what is running, start nothing new. Unstarted documents stay
// "processing" on disk and are picked up again on the next start.
function stopAccepting() { stopping = true; }

function drain(timeoutMs) {
  return new Promise((resolve) => {
    if (active.size === 0) { resolve(true); return; }
    const timer = setTimeout(() => resolve(false), timeoutMs);
    idleWaiters.push(() => {
      if (active.size === 0) { clearTimeout(timer); resolve(true); }
    });
  });
}

function runInWorker(job) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'worker.js'), [], { execArgv: [] });
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, Object.assign(new Error('Reading this document took too long and was stopped.'), { safe: true }));
    }, WORKER_TIMEOUT_MS);
    child.on('message', (reply) => (reply.ok ? finish(resolve, reply.result) : finish(reject, Object.assign(new Error(reply.error), { safe: reply.safe === true }))));
    child.on('error', (error) => finish(reject, error));
    // The reply is sent before the process exits; the short wait covers the rare reverse order.
    child.on('exit', (code) => setTimeout(() => finish(reject, new Error(`The reader stopped unexpectedly (code ${code}).`)), 200));
    child.send(job);
  });
}

const safeName = (name) => path.basename(String(name || 'document')).replace(/[\u0000-\u001f]/g, '').slice(0, 120) || 'document';

function pageSummary(page) {
  return { index: page.index, image: page.image, width: page.width, height: page.height, method: page.method };
}

const emptyRecord = (fields) => ({
  revision: 1, state: 'processing', attempts: 0, approval: null, extractorVersion: review.EXTRACTOR_VERSION,
  docType: 'unknown', classification: null, textMethod: null, warnings: [], pages: [], fields: [], lane: 'deep', laneReasons: ['Being read…'],
  duplicateOf: null, ...fields,
});

// ---- receiving ----

// upload: from receiveUpload (a file already streamed to disk). Saves it at once and queues the
// reading; returns the record immediately, still in state "processing".
function ingest(filename, upload, actor = 'system') {
  let kind;
  try {
    kind = checkUpload(filename, upload.head, upload.size); // throws a RuleError that is safe to show
  } catch (error) {
    fs.rmSync(upload.tempPath, { force: true });
    throw error;
  }
  const duplicateOf = store.findBySha(upload.sha256);
  const doc = store.adoptUpload({ tempPath: upload.tempPath, kind });
  const record = emptyRecord({
    id: doc.id, filename: safeName(filename), kind, size: upload.size, sha256: upload.sha256,
    uploadedAt: new Date().toISOString(), duplicateOf,
  });
  store.saveRecord(doc.id, record);
  store.appendAudit(doc.id, { at: record.uploadedAt, actor, action: 'document.received', sha256: upload.sha256, size: upload.size, duplicateOf });
  enqueue(doc.id);
  return record;
}

// ---- reading ----

function markFailed(id, shown, detail) {
  log('error', 'document could not be read', { documentId: id, detail: String(detail).slice(0, 300) });
  const latest = store.loadRecord(id);
  if (!latest) return;
  store.saveRecord(id, { ...latest, state: 'failed', error: shown, docType: 'unknown', pages: [], fields: [], lane: 'deep', laneReasons: [shown], warnings: [] });
  store.appendAudit(id, { at: new Date().toISOString(), actor: 'system', action: 'document.failed', reason: shown });
}

async function processDocument(id) {
  const record = store.loadRecord(id);
  if (!record || record.state !== 'processing') return;
  const attempts = (record.attempts || 0) + 1;
  if (attempts > MAX_ATTEMPTS) {
    markFailed(id, 'Reading was interrupted several times. Please upload the file again.', 'too many attempts');
    return;
  }
  store.saveRecord(id, { ...record, attempts }); // counted before the work, so a crash loop ends

  const dir = store.dirFor(id);
  const pagesDir = path.join(dir, 'pages');
  fs.rmSync(pagesDir, { recursive: true, force: true }); // leftovers from an interrupted attempt
  fs.mkdirSync(pagesDir, { recursive: true });

  let result;
  try {
    result = await runInWorker({ filePath: path.join(dir, `original.${record.kind}`), kind: record.kind, outDir: pagesDir });
  } catch (error) {
    // Only messages we wrote ourselves are shown. Tool output stays in the log.
    markFailed(id, error.safe ? error.message : GENERIC_READ_ERROR, error.message);
    return;
  }
  store.saveWords(id, result.text.pages);
  const latest = store.loadRecord(id);
  if (!latest) return;
  store.saveRecord(id, {
    ...latest, state: 'in_review', docType: result.docType, classification: result.classification, textMethod: result.text.method,
    warnings: result.text.warnings, pages: result.text.pages.map(pageSummary), fields: result.fields, lane: result.lane, laneReasons: result.laneReasons,
  });
  store.appendAudit(id, { at: new Date().toISOString(), actor: 'system', action: 'document.read', docType: result.docType, lane: result.lane });
}

// Call once at start-up, before listening. Rebuilds the index, rescues interrupted uploads and
// queues everything that was still being read when the server last stopped.
function recoverInterrupted() {
  store.clearTemp();
  store.loadIndex();
  let orphans = 0;
  for (const id of store.findOrphans()) {
    const info = store.describeOrphan(id);
    store.saveRecord(id, emptyRecord({
      id, filename: `recovered-${id.slice(0, 8)}.${info.kind}`, kind: info.kind, size: info.size, sha256: info.sha256, uploadedAt: info.uploadedAt,
    }));
    store.appendAudit(id, { at: new Date().toISOString(), actor: 'system', action: 'document.recovered' });
    orphans++;
  }
  const pending = store.listSummaries().filter((s) => s.state === 'processing').reverse(); // oldest first
  pending.forEach((s) => enqueue(s.id));
  return { orphans, requeued: pending.length };
}

// ---- reviewing ----

function mustLoad(id) {
  const record = store.loadRecord(id);
  if (!record) throw new RuleError(404, 'No such document.');
  return record;
}

// Accepting a flagged value, or keeping a container number that fails its check digit, overrides a
// safety check. Only people with the override permission may do that.
const OVERRIDE_DENIED = 'Only an approver can accept a flagged value or keep one that fails a check. Correct it, or ask an approver.';

function applyFieldAction(id, body, actor, permissions = []) {
  const current = mustLoad(id);
  const field = current.fields.find((f) => f.key === body.key);
  if (field && !permissions.includes('validation.override')) {
    const flagged = field.status === 'review' || field.status === 'missing';
    const keepsFailedCheck = body.action === 'correct' && field.kind === 'container' && parsers.normalizeContainer(body.value) && !parsers.checkContainer(parsers.normalizeContainer(body.value)).valid;
    if ((body.action === 'confirm' && flagged) || keepsFailedCheck) throw new RuleError(403, OVERRIDE_DENIED);
  }
  const { record, audit } = review.applyAction(current, { ...body, actor });
  store.saveRecord(id, record);
  store.appendAudit(id, audit);
  return record;
}

function approveDocument(id, body, actor) {
  const { record, audit } = review.approve(mustLoad(id), { ...body, actor });
  store.saveRecord(id, record);
  store.appendAudit(id, audit);
  return record;
}

// Re-reads the already-extracted words as a different document type.
function changeDocType(id, { docType, expectedRevision }, actor = review.ACTOR) {
  const record = mustLoad(id);
  review.assertEditable(record);
  review.requireCurrentRevision(record, expectedRevision);
  if (!SCHEMAS[docType]) throw new RuleError(400, 'Unknown document type.');
  if (record.fields.some((f) => f.human)) throw new RuleError(409, 'Changing the type would discard your edits. Upload the file again instead.');
  const words = store.loadWords(id);
  if (!words) throw new RuleError(409, 'The text of this document is not available.');

  const result = extractFromPages(words, docType);
  const updated = { ...record, docType, fields: result.fields, lane: result.lane, laneReasons: result.laneReasons, revision: record.revision + 1 };
  store.saveRecord(id, updated);
  store.appendAudit(id, { at: new Date().toISOString(), actor, action: 'document.type_changed', docType, revision: updated.revision });
  return updated;
}

// ---- deleting ----

// Removes a document and everything stored for it. A line is kept in deleted.jsonl (no document text).
// A document that is being read cannot be deleted: wait until it has finished.
function deleteDocument(id, { reason } = {}, actor) {
  const record = mustLoad(id);
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length < 5) throw new RuleError(400, 'Give a reason of at least 5 characters.');
  if (record.state === 'processing' || active.has(id)) throw new RuleError(409, 'This document is still being read. Try again in a moment.');
  const waitingAt = waiting.indexOf(id);
  if (waitingAt >= 0) waiting.splice(waitingAt, 1);
  store.recordDeletion({ id, sha256: record.sha256, state: record.state, deletedAt: new Date().toISOString(), actor, reason: why });
  store.removeDocument(id);
  log('info', 'document deleted', { documentId: id, actor });
  return { ok: true };
}

// ---- lists and totals (from the in-memory index) ----

const publicSummary = ({ sha256, ...rest }) => rest;

function listDocuments({ limit = 50, offset = 0 } = {}) {
  return { documents: store.listSummaries({ limit, offset }).map(publicSummary), total: store.countDocuments() };
}

function stats() {
  const all = store.listSummaries();
  const count = (test) => all.filter(test).length;
  const read = all.filter((s) => s.state === 'in_review' || s.state === 'approved');
  const fast = read.filter((s) => s.lane === 'fast').length;
  return {
    documents: all.length,
    processing: count((s) => s.state === 'processing'),
    failed: count((s) => s.state === 'failed'),
    fastLane: fast,
    deepLane: read.length - fast,
    fastLaneRate: read.length ? fast / read.length : null,
    awaitingReview: count((s) => s.state === 'in_review'),
    approved: count((s) => s.state === 'approved'),
  };
}

module.exports = {
  ingest, recoverInterrupted, applyFieldAction, approveDocument, changeDocType, deleteDocument, listDocuments, stats, mustLoad, safeName,
  queueState, stopAccepting, drain, enqueue,
};
