'use strict';

// Scores the extractor against ground truth.
//   node eval/run.js <dataset_dir> [--kind timokerr|invoice] [--split dev|heldout] [--limit N]
// Prints per-field results and the number that matters most: values that were WRONG but not
// flagged for review ("silent errors"). The heldout split is refused unless you add
// --confirm-heldout, so you only look at it on purpose, at checkpoints.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { processFile } = require('../src/pipeline');
const { missingTools } = require('../src/tools');

const args = process.argv.slice(2);
const datasetDir = args[0];
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const kind = option('--kind', 'timokerr');
const split = option('--split', 'dev');
const limit = Number(option('--limit', '1000'));
const confReport = args.includes('--conf-report'); // how the lowest word confidence relates to being right
const confBuckets = [];
const showConf = args.includes('--show-conf'); // prints each text field's weakest-word OCR confidence and whether it was right
const showFlagged = args.includes('--show-flagged'); // lists correct values that were still flagged, with the reason
const showErrors = args.includes('--show-errors'); // lists every wrong field with what we read vs what was expected

if (!datasetDir || !fs.existsSync(datasetDir)) {
  console.error('Usage: node eval/run.js <dataset_dir> [--kind timokerr|invoice] [--split dev|heldout] [--limit N]');
  process.exit(1);
}
if (split === 'heldout' && !args.includes('--confirm-heldout')) {
  console.error('The heldout split is locked. Add --confirm-heldout only at a checkpoint, and never tune against it.');
  process.exit(1);
}
const missing = missingTools();
if (missing.length) { console.error(`Missing tools: ${missing.join(', ')}`); process.exit(1); }

// ---- catalog ----
function readCatalog() {
  const text = fs.readFileSync(path.join(__dirname, '..', 'data', 'catalog.csv'), 'utf8').trim().split('\n');
  const header = text[0].split(',');
  return text.slice(1).map((line) => {
    const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
  });
}

const flat = (v) => (v && typeof v === 'object' && 'value' in v ? v.value : v);
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const firstLine = (s) => String(s ?? '').split('\n')[0];

// Each comparison: { key, truth, mine } where mine is the field's value as the system read it.
function compareBillOfLading(truth, fields) {
  const get = (key) => fields.find((f) => f.key === key);
  const rows = [];
  const add = (key, expected, comparator = norm, startsWith = false) => {
    const field = get(key);
    if (expected == null || expected === '') return;
    const mine = field && field.display ? field.display : '';
    const same = startsWith ? comparator(mine).startsWith(comparator(expected)) : comparator(mine) === comparator(expected);
    rows.push({ key, expected: String(expected), mine, field, correct: !!field && field.display !== '' && same });
  };
  add('bl_number', flat(truth.bl_number));
  add('shipper', flat(truth.shipper_name), norm, true);
  add('consignee', flat(truth.consignee_name), norm, true);
  add('notify_party', flat(truth.notify_party_name), norm, true);
  add('vessel', flat(truth.vessel));
  add('voyage', flat(truth.voyage));
  add('port_of_loading', flat(truth.port_of_loading));
  add('port_of_discharge', flat(truth.port_of_discharge));
  add('place_of_receipt', flat(truth.place_of_receipt));
  add('place_of_delivery', flat(truth.place_of_delivery));
  add('carrier', flat(truth.carrier_name), norm, true); // a printed legal suffix (A/S, Inc.) is not an error
  add('date_of_issue', flat(truth.date_of_issue));
  add('shipped_on_board', flat(truth.laden_on_board_date));

  (truth.containers || []).forEach((container) => {
    const expectedNumber = flat(container.container_no);
    // find the container the system read with this number, wherever it sits in its list
    const mineNumber = fields.find((f) => /^container\.\d+\.number$/.test(f.key) && norm(f.display) === norm(expectedNumber));
    if (!mineNumber) {
      rows.push({ key: 'container.N.number', expected: expectedNumber, mine: '', field: null, correct: false });
      return;
    }
    const n = mineNumber.key.split('.')[1];
    add(`container.${n}.number`, expectedNumber);
    add(`container.${n}.seal`, flat(container.seal_no));
    const packages = flat(container.number_of_packages);
    if (packages != null) add(`container.${n}.packages`, packages, (v) => (String(v).match(/\d+/) ? String(v).match(/\d+/)[0] : ''));
    const weight = flat(container.gross_weight);
    if (weight != null) add(`container.${n}.gross_weight`, `${weight} kg`, (v) => (String(v).match(/[\d.]+/) ? Number(String(v).match(/[\d.]+/)[0]) : NaN));
  });
  return rows;
}

function compareInvoice(truth, fields) {
  const get = (key) => fields.find((f) => f.key === key);
  const rows = [];
  const add = (key, expected, comparator = norm) => {
    const field = get(key);
    const mine = field && field.display ? field.display : '';
    rows.push({ key, expected: String(expected), mine, field, correct: !!field && mine !== '' && comparator(mine) === comparator(expected) });
  };
  add('invoice_number', truth.invoice_id);
  add('invoice_date', truth.date);
  add('total', truth.total, (s) => { const m = String(s).match(/[\d.]+$/); return m ? Number(m[0]).toFixed(2) : ''; });
  return rows;
}

// ---- run ----
const catalog = readCatalog();
const wantedKind = kind === 'invoice' ? 'invoice_benchmark' : 'timokerr';
const docs = catalog
  .filter((r) => r.role === 'test_document' && r.labelKind === wantedKind && r.split === split && r.format === 'pdf')
  .filter((r) => (kind === 'timokerr' ? r.docType === 'bill_of_lading' : true))
  .slice(0, limit);

const totals = {};
const totalsIgnoringCheckDigit = { clean: 0 }; // like "correct and not flagged", but a failed container check digit does not count as a flag
let fastLane = 0;
let silentErrors = [];
let docCount = 0;

for (const doc of docs) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  const truth = JSON.parse(fs.readFileSync(path.join(datasetDir, doc.labelPath), 'utf8'));
  let result;
  try {
    result = processFile(path.join(datasetDir, doc.path), 'pdf', outDir);
  } catch (error) {
    console.log(`ERROR ${doc.path}: ${error.message}`);
    continue;
  }
  docCount++;
  if (result.lane === 'fast') fastLane++;
  const rows = kind === 'invoice' ? compareInvoice(truth, result.fields) : compareBillOfLading(truth, result.fields);
  for (const row of rows) {
    if (confReport && row.field && typeof row.field.minConf === 'number' && row.field.minConf < 100) confBuckets.push({ min: row.field.minConf, correct: row.correct, key: row.key });
    const status = row.field ? row.field.status : 'missing';
    const flagged = status === 'review' || status === 'missing' || status === 'empty';
    const checkDigitOnly = row.field && status === 'review' && /^Check digit does not match/.test(row.field.reasons[0] || '');
    const bucket = (totals[row.key.replace(/\.\d+\./, '.N.')] ||= { n: 0, correct: 0, wrongFlagged: 0, wrongSilent: 0, correctUnflagged: 0 });
    bucket.n++;
    if (row.correct) { bucket.correct++; if (!flagged) bucket.correctUnflagged++; if (!flagged || checkDigitOnly) totalsIgnoringCheckDigit.clean++; }
    else if (flagged) bucket.wrongFlagged++;
    else { bucket.wrongSilent++; silentErrors.push(`${path.basename(doc.path)} ${row.key}: read "${row.mine.slice(0, 40)}" expected "${row.expected.slice(0, 40)}"`); }
  }
  if (showConf) {
    for (const row of rows) if (row.field && row.field.minConf != null && ['party', 'text'].includes(row.field.kind)) console.log(`   c ${row.key} ${row.correct ? 'right' : 'WRONG'} min=${Math.round(row.field.minConf)} mean=${Math.round(row.field.conf)}`);
  }
  if (showFlagged) {
    for (const row of rows.filter((r) => r.correct && r.field && (r.field.status === 'review' || r.field.status === 'missing'))) {
      console.log(`   f ${path.basename(doc.path, '.pdf').slice(-14).padEnd(14)} ${row.key.padEnd(24)} ${(row.field.reasons[0] || '').slice(0, 110)}`);
    }
  }
  if (showErrors) {
    for (const row of rows.filter((r) => !r.correct)) {
      console.log(`   x ${path.basename(doc.path, '.pdf').slice(-14).padEnd(14)} ${row.key.padEnd(24)} [${(row.field ? row.field.status : 'none').padEnd(7)}] read=${JSON.stringify(row.mine.slice(0, 42))}  expected=${JSON.stringify(row.expected.slice(0, 42))}`);
    }
  }
  console.log(`${path.basename(doc.path).padEnd(36)} type=${result.docType.padEnd(14)} lane=${result.lane.padEnd(4)} ${result.text.method}`);
}

if (confReport) {
  const edges = [0, 50, 60, 70, 80, 90, 101];
  console.log('\nlowest word confidence -> fields (right / wrong), OCR fields only');
  for (let i = 0; i < edges.length - 1; i++) {
    const inBucket = confBuckets.filter((b) => b.min >= edges[i] && b.min < edges[i + 1]);
    console.log(`  ${String(edges[i]).padStart(3)}-${String(edges[i + 1] - 1).padEnd(3)}  right ${inBucket.filter((b) => b.correct).length}  wrong ${inBucket.filter((b) => !b.correct).length}`);
  }
}
console.log(`\n=== ${kind} / ${split}: ${docCount} documents, ${fastLane} fast lane ===`);
console.log('field'.padEnd(26), 'n'.padStart(3), 'right'.padStart(6), 'right+clean'.padStart(12), 'wrong+flagged'.padStart(14), 'wrong+SILENT'.padStart(13));
let sumN = 0; let sumRight = 0; let sumSilent = 0; let sumClean = 0;
for (const [key, b] of Object.entries(totals)) {
  console.log(key.padEnd(26), String(b.n).padStart(3), String(b.correct).padStart(6), String(b.correctUnflagged).padStart(12), String(b.wrongFlagged).padStart(14), String(b.wrongSilent).padStart(13));
  sumN += b.n; sumRight += b.correct; sumSilent += b.wrongSilent; sumClean += b.correctUnflagged;
}
console.log(`\nTOTAL fields scored: ${sumN}; correct: ${sumRight} (${((100 * sumRight) / (sumN || 1)).toFixed(1)}%); correct and unflagged: ${sumClean} (${((100 * sumClean) / (sumN || 1)).toFixed(1)}%); silent errors: ${sumSilent}`);
console.log(`...ignoring failed container check digits (the public samples use made-up container numbers): ${totalsIgnoringCheckDigit.clean} (${((100 * totalsIgnoringCheckDigit.clean) / (sumN || 1)).toFixed(1)}%)`);
if (silentErrors.length) { console.log('\nSilent errors:'); silentErrors.forEach((e) => console.log('  ' + e)); }
