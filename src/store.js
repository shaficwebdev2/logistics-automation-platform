'use strict';

// Plain files on disk, one folder per document, plus an in-memory index of one small summary
// per document so lists and totals never re-read every record. Originals are written once
// and never modified. Fine for one server process and a few thousand documents; production
// uses Postgres and object storage (see README).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isOpen } = require('./fields');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data', 'store');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const ID_PATTERN = /^[a-f0-9-]{36}$/;
const ORIGINAL_PATTERN = /^original\.(pdf|png|jpg)$/;

function dirFor(id) {
  if (!ID_PATTERN.test(id)) throw Object.assign(new Error('Bad document id'), { status: 400 });
  return path.join(DATA_DIR, id);
}

function writeAtomic(file, text) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file); // a crash never leaves half a file
}

// ---- uploads in progress ----

function newTempPath() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  return path.join(TMP_DIR, `${crypto.randomUUID()}.part`);
}

// At start-up no upload can be in flight, so every leftover part-file is garbage.
function clearTemp() {
  if (!fs.existsSync(TMP_DIR)) return;
  for (const name of fs.readdirSync(TMP_DIR)) fs.rmSync(path.join(TMP_DIR, name), { force: true });
}

// Moves a fully received upload into its own folder. The folder and original are written once.
function adoptUpload({ tempPath, kind }) {
  const id = crypto.randomUUID();
  const dir = dirFor(id);
  fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
  const original = path.join(dir, `original.${kind}`);
  fs.renameSync(tempPath, original);
  return { id, dir, original, pagesDir: path.join(dir, 'pages') };
}

// ---- the index ----

const summaries = new Map(); // id -> summary
const bySha = new Map(); // sha256 -> id of the first document with that content
let order = []; // ids, newest first
let loaded = false;

const summarize = (record) => ({
  id: record.id, filename: record.filename, docType: record.docType, lane: record.lane, state: record.state,
  uploadedAt: record.uploadedAt, flagged: (record.fields || []).filter(isOpen).length,
  duplicateOf: record.duplicateOf || null, error: record.error || null, sha256: record.sha256,
});

function indexRecord(record) {
  const summary = summarize(record);
  const known = summaries.get(record.id);
  if (known) {
    Object.assign(known, summary);
  } else {
    summaries.set(record.id, summary);
    order.unshift(record.id);
    if (!bySha.has(record.sha256)) bySha.set(record.sha256, record.id);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const loadRecord = (id) => readJson(path.join(dirFor(id), 'record.json'));
const loadWords = (id) => readJson(path.join(dirFor(id), 'words.json'));

// Reads every record once. Call at start-up (documents.recoverInterrupted does).
function loadIndex() {
  summaries.clear(); bySha.clear(); order = [];
  if (fs.existsSync(DATA_DIR)) {
    const records = fs.readdirSync(DATA_DIR)
      .filter((name) => ID_PATTERN.test(name))
      .map((id) => loadRecord(id))
      .filter(Boolean)
      .sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt)); // oldest first, so unshift leaves newest first
    for (const record of records) indexRecord(record);
  }
  loaded = true;
}

function ensureLoaded() { if (!loaded) loadIndex(); }

function saveRecord(id, record) {
  writeAtomic(path.join(dirFor(id), 'record.json'), JSON.stringify(record, null, 2));
  ensureLoaded();
  indexRecord(record);
}

const saveWords = (id, pages) => writeAtomic(path.join(dirFor(id), 'words.json'), JSON.stringify(pages));

// Newest first. Summaries are copies, so callers cannot change the index by accident.
function listSummaries({ limit = Infinity, offset = 0 } = {}) {
  ensureLoaded();
  return order.slice(offset, offset + limit).map((id) => ({ ...summaries.get(id) }));
}
const countDocuments = () => { ensureLoaded(); return order.length; };
const findBySha = (sha) => { ensureLoaded(); return bySha.has(sha) ? bySha.get(sha) : null; };

// Full records of approved documents, read from disk one at a time (for the CSV export).
function* approvedRecords() {
  ensureLoaded();
  for (const id of [...order].reverse()) {
    if (summaries.get(id).state !== 'approved') continue;
    const record = loadRecord(id);
    if (record) yield record;
  }
}

// Folders that hold an original but no record: an upload interrupted between storing the file and
// writing its record. They are rebuilt and read again, never left invisible.
function findOrphans() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs.readdirSync(DATA_DIR)
    .filter((name) => ID_PATTERN.test(name))
    .filter((id) => !fs.existsSync(path.join(DATA_DIR, id, 'record.json')))
    .filter((id) => fs.readdirSync(path.join(DATA_DIR, id)).some((name) => ORIGINAL_PATTERN.test(name)));
}

function describeOrphan(id) {
  const dir = dirFor(id);
  const name = fs.readdirSync(dir).find((n) => ORIGINAL_PATTERN.test(n));
  const file = path.join(dir, name);
  const buffer = fs.readFileSync(file);
  return {
    kind: name.match(ORIGINAL_PATTERN)[1], size: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    uploadedAt: fs.statSync(file).mtime.toISOString(),
  };
}

// ---- removing a document (deletion and retention) ----

// Deletes the folder (original, page images, text, record, audit) and forgets the document in the
// index. Returns the last known summary, or null if there was no such document.
function removeDocument(id) {
  ensureLoaded();
  const summary = summaries.get(id) || null;
  fs.rmSync(dirFor(id), { recursive: true, force: true });
  if (summary) {
    summaries.delete(id);
    order = order.filter((x) => x !== id);
    if (bySha.get(summary.sha256) === id) {
      bySha.delete(summary.sha256);
      const other = [...order].reverse().find((x) => summaries.get(x).sha256 === summary.sha256); // the oldest remaining copy
      if (other) bySha.set(summary.sha256, other);
    }
  }
  return summary;
}

// A line per deletion, kept after the document is gone: who removed what, when and why. No document text.
const tombstoneFile = () => path.join(DATA_DIR, 'deleted.jsonl');
function recordDeletion(entry) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(tombstoneFile(), `${JSON.stringify(entry)}\n`);
}

// ---- audit log: one line per change, each line sealed with the hash of the one before ----
// Changing or removing an earlier line breaks every hash after it, which readAudit reports.

const auditFile = (id) => path.join(dirFor(id), 'audit.jsonl');
const sealOf = (previous, entry) => crypto.createHash('sha256').update(previous + JSON.stringify(entry)).digest('hex');

function readAuditRaw(id) {
  const file = auditFile(id);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function appendAudit(id, entry) {
  const lines = readAuditRaw(id);
  const previous = lines.length ? lines[lines.length - 1].seal : 'genesis';
  fs.appendFileSync(auditFile(id), `${JSON.stringify({ ...entry, prev: previous, seal: sealOf(previous, entry) })}\n`);
}

// True if every line's seal matches the line before it. Used by readAudit and by backup checks.
function chainIntact(lines) {
  let previous = 'genesis';
  for (const line of lines) {
    const { prev, seal, ...entry } = line;
    if (prev !== previous || seal !== sealOf(previous, entry)) return false;
    previous = seal;
  }
  return true;
}

// Returns { entries, intact }. intact is false if any line was edited, removed or reordered.
function readAudit(id) {
  const lines = readAuditRaw(id);
  let previous = 'genesis';
  let intact = true;
  const entries = lines.map((line) => {
    const { prev, seal, ...entry } = line;
    if (prev !== previous || seal !== sealOf(previous, entry)) intact = false;
    previous = seal;
    return entry;
  });
  return { entries, intact };
}

module.exports = {
  DATA_DIR, TMP_DIR, dirFor, newTempPath, clearTemp, adoptUpload, loadIndex, saveRecord, saveWords, loadRecord, loadWords,
  listSummaries, countDocuments, findBySha, approvedRecords, findOrphans, describeOrphan, appendAudit, readAudit, chainIntact,
  removeDocument, recordDeletion,
};
