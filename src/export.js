'use strict';

// CSV of approved documents: one row per container (or one row for documents without
// containers). Only approved snapshots are exported, never raw extraction.

const { SCHEMAS } = require('./schemas');

// Older approvals did not store each field's kind; fall back to the schema so numbers still export as numbers.
const KIND_BY_KEY = Object.fromEntries(Object.values(SCHEMAS).flatMap((schema) => schema.fields.map((f) => [f.key, f.kind])));
const kindOf = (field) => field.kind || KIND_BY_KEY[field.key] || 'text';

const DOCUMENT_COLUMNS = [
  'bl_number', 'booking', 'shipper', 'consignee', 'notify_party', 'vessel', 'voyage', 'port_of_loading', 'port_of_discharge',
  'place_of_receipt', 'place_of_delivery', 'date_of_issue', 'shipped_on_board', 'carrier',
  'invoice_number', 'invoice_date', 'seller', 'buyer', 'total', 'pl_number', 'total_packages', 'net_weight',
];
const COLUMNS = [
  'document_id', 'file_name', 'document_type', 'approved_at', 'approval_hash',
  ...DOCUMENT_COLUMNS, 'currency', 'document_gross_weight_kg',
  'container_number', 'seal_number', 'packages', 'package_unit', 'container_gross_weight_kg',
];

// A cell that starts with = + - @ tab or CR can run as a formula when opened in a spreadsheet.
// A leading apostrophe keeps it as plain text.
function safeCell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' | ');
  const cell = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

const numberOrBlank = (value) => (typeof value === 'number' ? String(value) : '');

function rowsFor(record) {
  const byKey = Object.fromEntries(record.approval.snapshot.fields.map((f) => [f.key, f]));
  const base = {
    document_id: record.id, file_name: record.filename, document_type: record.docType,
    approved_at: record.approval.at, approval_hash: record.approval.hash,
  };
  for (const key of DOCUMENT_COLUMNS) {
    const field = byKey[key];
    if (!field) continue;
    base[key] = ['weight', 'number', 'money'].includes(kindOf(field)) ? numberOrBlank(field.value) : field.display;
  }
  if (byKey.total && /^[A-Z]{3}\b/.test(byKey.total.display || '')) base.currency = byKey.total.display.slice(0, 3);
  if (byKey.gross_weight) base.document_gross_weight_kg = numberOrBlank(byKey.gross_weight.value);

  const containerNumbers = Object.keys(byKey).filter((k) => /^container\.\d+\.number$/.test(k)).map((k) => k.split('.')[1]);
  if (containerNumbers.length === 0) return [base];
  return containerNumbers.map((n) => {
    const packages = byKey[`container.${n}.packages`];
    return {
      ...base,
      container_number: (byKey[`container.${n}.number`] || {}).display,
      seal_number: (byKey[`container.${n}.seal`] || {}).display,
      packages: packages ? numberOrBlank(packages.value) : '',
      package_unit: packages && packages.display ? packages.display.replace(/^[\d.,\s]+/, '') : '',
      container_gross_weight_kg: numberOrBlank((byKey[`container.${n}.gross_weight`] || {}).value),
    };
  });
}

// records: any iterable of full records (an array, or a generator reading them one at a time).
function toCsv(records) {
  const lines = [COLUMNS.join(',')];
  for (const record of records) {
    if (record.state !== 'approved' || !record.approval) continue;
    for (const row of rowsFor(record)) lines.push(COLUMNS.map((c) => safeCell(row[c])).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`; // UTF-8 with BOM so Excel reads accents correctly
}

module.exports = { toCsv, safeCell, COLUMNS };
