'use strict';

// Piece 1: describe every file in the test dataset in one CSV (data/catalog.csv).
// Later pieces read the catalog to know which files have ground truth, which are
// scans, and which split (dev / heldout / smoke) each file belongs to.
//
// Usage: node scripts/catalog.js <dataset_dir> [output_csv]
//
// No npm packages needed. If poppler (pdfinfo, pdffonts) is installed, the page count
// and text-layer columns are filled in; otherwise they say "unknown".

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// Share of labeled groups that go to the locked "heldout" set. You only run heldout
// at checkpoints and never tune against it; that is what keeps the numbers honest.
const HELDOUT_PERCENT = 30;

const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.png', '.tif', '.tiff', '.jpg', '.jpeg', '.html']);
const IMAGE_EXTENSIONS = new Set(['.png', '.tif', '.tiff', '.jpg', '.jpeg']);

// Document types for the DocuBench files. Source: 21_docubench_selected/INDEX.txt.
const DOCUBENCH = {
  iTruRDrG: { docType: 'sea_waybill', group: 'docubench-iTruRDrG' },
  Eet2wW3x: { docType: 'freight_forwarder_invoice', group: 'docubench-Eet2wW3x' },
  FiFgt4a6: { docType: 'air_waybill', group: 'docubench-mawb-071-1276' },
  // Same air waybill as FiFgt4a6 in another format. It shares that group so the two can
  // never land on opposite sides of the dev/heldout split.
  '7ZhgzAzp': { docType: 'air_waybill', group: 'docubench-mawb-071-1276', sameAs: '21_docubench_selected/documents/FiFgt4a6.pdf' },
  QxoQ6zgn: { docType: 'packing_spec', group: 'docubench-QxoQ6zgn' },
};

const FOLDER_DOC_TYPE = {
  '01_master_bills_of_lading': 'master_bill_of_lading',
  '02_house_bills_of_lading': 'house_bill_of_lading',
  '03_commercial_invoices': 'invoice',
  '04_packing_lists': 'packing_list',
  '05_cargo_manifests': 'cargo_manifest',
  '07_delivery_orders': 'delivery_order',
  '10_container_and_seal_lists': 'container_list',
  '11_certificates_and_permits': 'certificate',
};

// Folders that are reference material (guides, schemas, samples), never run through extraction.
const REFERENCE_FOLDERS = new Set(['12_customs_documents', '13_asycuda_xml', '14_asycuda_schemas_and_code_lists', '20_reference_and_templates']);

const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');

// Same set of field names (in any order) gives the same signature. Used to detect that two
// Timokerr files share a layout, so they stay on the same side of the split.
function signatureOf(labelObject) {
  return sha1(Object.keys(labelObject).sort().join('|')).slice(0, 8);
}

// Deterministic: the same group always gets the same answer, even after new files are added.
function splitFor(group) {
  const bucket = parseInt(sha1(group).slice(0, 8), 16) % 100;
  return bucket < HELDOUT_PERCENT ? 'heldout' : 'dev';
}

function walk(root) {
  const found = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else found.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  visit(root);
  return found.sort();
}

// Page count and "does this PDF have a text layer" via poppler. A PDF with no fonts is an
// image-only scan and needs OCR. Anything that fails stays "unknown" instead of guessing.
function pdfFacts(absolutePath) {
  const facts = { pages: 'unknown', textLayer: 'unknown' };
  const run = (command) => execFileSync(command, [absolutePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 });
  try {
    const pages = run('pdfinfo').match(/^Pages:\s+(\d+)/m);
    if (pages) facts.pages = pages[1];
    const fontRows = run('pdffonts').trim().split('\n').slice(2).filter(Boolean);
    facts.textLayer = fontRows.length > 0 ? 'yes' : 'no';
  } catch {
    // poppler missing or the file is unreadable: leave "unknown"
  }
  return facts;
}

function readJson(absolutePath) {
  try {
    return JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
  } catch {
    return null;
  }
}

// Works out what one file is. `files` is the set of every relative path, used to check
// that a label file really exists before we point at it.
function describe(rel, files, root) {
  const parts = rel.split('/');
  const ext = path.posix.extname(rel).toLowerCase();
  const base = path.posix.basename(rel, ext);
  const folder = parts[0];

  const row = {
    path: rel, role: 'reference', docType: '', format: ext.slice(1) || 'none',
    pages: '', textLayer: '', labelKind: 'none', labelPath: '', sameAs: '', group: '', split: '',
  };

  if (folder === '19_northwind_samples') {
    row.role = 'out_of_scope'; // Northwind demo data, not shipping documents
    return row;
  }
  if (REFERENCE_FOLDERS.has(folder) || parts.length === 1) return row;

  // Label and schema files
  if (ext === '.json' && (parts.includes('ground_truth') || parts.includes('labels'))) { row.role = 'label'; return row; }
  if (ext === '.json' && parts.includes('schemas')) { row.role = 'schema'; return row; }
  if (!DOCUMENT_EXTENSIONS.has(ext)) return row; // README, manifest.csv, summary.json, INDEX.txt ...

  row.role = 'test_document';
  row.docType = FOLDER_DOC_TYPE[folder] || '';
  row.group = rel; // default: every file is its own group

  const isBenchmark = rel.startsWith('03_commercial_invoices/invoice_benchmark/');
  if (isBenchmark) {
    row.group = `invoice-${base}`;
    row.labelKind = 'invoice_benchmark';
    row.labelPath = `03_commercial_invoices/invoice_benchmark/ground_truth/${base}.json`;
    if (ext === '.png') row.sameAs = `03_commercial_invoices/invoice_benchmark/pdf/${base}.pdf`;
  } else if (folder === '18_ocr_baseline_timokerr') {
    row.labelKind = 'timokerr';
    row.labelPath = `18_ocr_baseline_timokerr/ground_truth/${base}.json`;
    row.docType = base.startsWith('bill_of_lading') ? 'bill_of_lading'
      : base.startsWith('container_transport_order') ? 'container_transport_order' : 'transport_order';
    const label = files.has(row.labelPath) ? readJson(path.join(root, row.labelPath)) : null;
    if (label) row.group = `timokerr-${signatureOf(label)}`;
  } else if (folder === '21_docubench_selected') {
    const known = DOCUBENCH[base];
    if (known) {
      row.docType = known.docType;
      row.group = known.group;
      row.sameAs = known.sameAs || '';
      row.labelKind = 'docubench';
      row.labelPath = `21_docubench_selected/labels/${base}.json`;
    }
  }

  // Only point at a label that really exists
  if (row.labelPath && !files.has(row.labelPath)) { row.labelPath = ''; row.labelKind = 'none'; }

  if (ext === '.pdf') {
    const facts = pdfFacts(path.join(root, rel));
    row.pages = facts.pages;
    row.textLayer = facts.textLayer;
  } else {
    row.pages = '1';
    row.textLayer = IMAGE_EXTENSIONS.has(ext) ? 'no' : 'yes';
  }

  // Labeled files are split by group; unlabeled ones can only smoke-test the pipeline.
  row.split = row.labelKind === 'none' ? 'smoke' : splitFor(row.group);
  return row;
}

function buildCatalog(root) {
  const files = new Set(walk(root));
  return [...files].map((rel) => describe(rel, files, root));
}

const COLUMNS = ['path', 'role', 'docType', 'format', 'pages', 'textLayer', 'labelKind', 'labelPath', 'sameAs', 'group', 'split'];

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows) {
  return [COLUMNS.join(','), ...rows.map((row) => COLUMNS.map((c) => csvCell(row[c])).join(','))].join('\n') + '\n';
}

function summarize(rows) {
  const count = (keyOf) => {
    const tally = {};
    for (const row of rows) tally[keyOf(row)] = (tally[keyOf(row)] || 0) + 1;
    return tally;
  };
  const testDocs = rows.filter((r) => r.role === 'test_document');
  return {
    files: rows.length,
    byRole: count((r) => r.role),
    testDocumentsByLabelAndSplit: Object.fromEntries(
      Object.entries(count((r) => `${r.labelKind} / ${r.split}`)).filter(([key]) => testDocs.some((r) => `${r.labelKind} / ${r.split}` === key)),
    ),
    imageOnlyTestDocuments: testDocs.filter((r) => r.textLayer === 'no').length,
    unknownTextLayer: testDocs.filter((r) => r.textLayer === 'unknown').length,
  };
}

if (require.main === module) {
  const [datasetDir, outputCsv = 'data/catalog.csv'] = process.argv.slice(2);
  if (!datasetDir || !fs.existsSync(datasetDir)) {
    console.error('Usage: node scripts/catalog.js <dataset_dir> [output_csv]');
    process.exit(1);
  }
  const rows = buildCatalog(path.resolve(datasetDir));
  fs.mkdirSync(path.dirname(path.resolve(outputCsv)), { recursive: true });
  fs.writeFileSync(outputCsv, toCsv(rows));
  console.log(`Wrote ${rows.length} rows to ${outputCsv}`);
  console.log(JSON.stringify(summarize(rows), null, 2));
}

module.exports = { buildCatalog, splitFor, signatureOf, toCsv, summarize };
