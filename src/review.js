'use strict';

// The rules for what a person can do to a document, kept apart from the web server so they
// can be tested directly. Nothing here touches the disk.
//   - a field flagged "review" or "missing" stays open until a person corrects or confirms it
//   - overriding a failed check needs a written reason
//   - approval needs every open field closed, and freezes a hash-stamped snapshot
//   - an approved document cannot be edited

const crypto = require('crypto');
const { parseByKind } = require('./extract');
const parsers = require('./parsers');

const { isOpen } = require('./fields');

const ACTOR = 'demo-user'; // used only when no signed-in user is given (the open local demo)
// Names the extraction rules that read a document. Change it whenever the rules change, so every record
// and every approved snapshot can be traced to the rules that produced it (manual sections 12 and 26).
const EXTRACTOR_VERSION = 'rules-0.4';

// The audit log keeps hashes, not document text (manual section 16). The readable
// before/after lives on the field itself (field.human.previous).
const fingerprint = (text) => crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);

// Edits must say which revision they were made against, so a stale screen cannot overwrite newer work.
function requireCurrentRevision(record, expectedRevision) {
  if (!Number.isInteger(expectedRevision)) throw new RuleError(400, 'expectedRevision is required.');
  if (expectedRevision !== record.revision) throw new RuleError(409, 'This document changed since you opened it. Reload and try again.', { currentRevision: record.revision });
}

class RuleError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const needsReason = (field) => field.status === 'review' || field.status === 'missing';

// Only a document that has been read and not yet approved can be edited.
function assertEditable(record) {
  if (record.state === 'in_review') return;
  const why = {
    approved: 'This document is approved and can no longer be edited.',
    processing: 'This document is still being read. Try again in a moment.',
    failed: 'This document could not be read, so it cannot be edited.',
  };
  throw new RuleError(409, why[record.state] || 'This document cannot be edited.');
}

function validReason(reason) {
  return typeof reason === 'string' && reason.trim().length >= 3 ? reason.trim() : null;
}

// Checks a typed-in value for the field's kind. Returns { value, display }.
function checkTypedValue(field, input, reason) {
  const text = String(input ?? '').trim();
  if (field.kind === 'note') throw new RuleError(400, 'This item cannot be edited; confirm it with a reason instead.');
  if (field.kind === 'container') {
    const number = parsers.normalizeContainer(text);
    if (!number) throw new RuleError(400, 'That is not shaped like a container number (4 letters ending in U, J or Z, then 7 digits).');
    if (!parsers.checkContainer(number).valid && !validReason(reason)) {
      throw new RuleError(400, `The check digit does not match (expected ${parsers.checkContainer(number).expected}). Add a reason to keep it anyway.`);
    }
    return { value: number, display: number };
  }
  if (field.kind === 'party' || field.kind === 'text') {
    if (!text) throw new RuleError(400, 'The value cannot be empty.');
    return { value: text, display: text };
  }
  const parsed = parseByKind({ kind: field.kind }, text);
  if (!parsed.ok) throw new RuleError(400, `Could not use that value: ${parsed.problem}.`);
  return { value: parsed.value, display: parsed.display };
}

// Returns { record, audit }. Never edits the record it is given.
function applyAction(original, { key, action, value, reason, expectedRevision, actor = ACTOR }) {
  const record = structuredClone(original);
  assertEditable(record);
  requireCurrentRevision(record, expectedRevision);
  const field = record.fields.find((f) => f.key === key);
  if (!field) throw new RuleError(404, 'No such field.');
  const at = new Date().toISOString();
  const before = { value: field.value, display: field.display, status: field.status };

  if (action === 'confirm') {
    if (needsReason(field) && !validReason(reason)) throw new RuleError(400, 'Add a short reason to accept a flagged value.');
    field.human = { action: 'confirmed', at, reason: validReason(reason) };
  } else if (action === 'correct') {
    const checked = checkTypedValue(field, value, reason);
    field.value = checked.value;
    field.display = checked.display;
    field.human = { action: 'corrected', at, reason: validReason(reason), previous: { value: before.value, display: before.display } };
  } else {
    throw new RuleError(400, 'Unknown action.');
  }
  record.revision += 1;
  const audit = {
    at, actor, action: `field.${field.human.action}`, field: key, revision: record.revision,
    beforeHash: fingerprint(before.display), afterHash: fingerprint(field.display), statusBefore: before.status, reason: field.human.reason,
  };
  return { record, audit };
}

// Returns { record, audit } with the document frozen as an approved snapshot.
function approve(original, { expectedRevision, actor = ACTOR } = {}) {
  const record = structuredClone(original);
  if (record.state === 'approved') throw new RuleError(409, 'This document is already approved.');
  assertEditable(record);
  requireCurrentRevision(record, expectedRevision);
  if (record.docType === 'unknown') throw new RuleError(409, 'Choose the document type before approving.');
  const open = record.fields.filter(isOpen);
  if (open.length > 0) {
    throw new RuleError(409, `${open.length} flagged item${open.length === 1 ? '' : 's'} still need a decision.`, { open: open.map((f) => f.key) });
  }
  const at = new Date().toISOString();
  const snapshot = {
    docType: record.docType,
    sha256: record.sha256,
    revision: record.revision,
    extractorVersion: record.extractorVersion,
    fields: record.fields.map((f) => ({ key: f.key, label: f.label, group: f.group, kind: f.kind, value: f.value, display: f.display, status: f.status, human: f.human })),
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  record.state = 'approved';
  record.approval = { at, by: actor, hash, snapshot };
  return { record, audit: { at, actor, action: 'document.approved', revision: record.revision, hash } };
}

// An approved record carries a fingerprint of the snapshot taken at approval. If the snapshot was
// changed afterwards (a value edited, a field removed), the fingerprint no longer matches.
function approvalIntact(record) {
  if (record.state !== 'approved' || !record.approval) return true; // nothing to check
  const hash = crypto.createHash('sha256').update(JSON.stringify(record.approval.snapshot)).digest('hex');
  return hash === record.approval.hash;
}

module.exports = { applyAction, approve, approvalIntact, isOpen, fingerprint, requireCurrentRevision, assertEditable, RuleError, EXTRACTOR_VERSION, ACTOR };
