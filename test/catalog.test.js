'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildCatalog, splitFor, signatureOf } = require('../scripts/catalog');

// Builds a tiny fake dataset on disk. The files are not real PDFs; the catalog must cope
// with that (text layer and page count become "unknown").
function makeFakeDataset(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

const FAKE = {
  '03_commercial_invoices/invoice_benchmark/pdf/INV-1.pdf': 'x',
  '03_commercial_invoices/invoice_benchmark/png/INV-1.png': 'x',
  '03_commercial_invoices/invoice_benchmark/ground_truth/INV-1.json': '{"a":1}',
  '03_commercial_invoices/invoice_benchmark/manifest.csv': 'id\n',
  '18_ocr_baseline_timokerr/bill_of_lading_x.pdf': 'x',
  '18_ocr_baseline_timokerr/ground_truth/bill_of_lading_x.json': '{"bl_number":1,"shipper_name":2}',
  '21_docubench_selected/documents/FiFgt4a6.pdf': 'x',
  '21_docubench_selected/documents/7ZhgzAzp.tiff': 'x',
  '21_docubench_selected/labels/FiFgt4a6.json': '{}',
  '21_docubench_selected/labels/7ZhgzAzp.json': '{}',
  '04_packing_lists/p.pdf': 'x',
  '19_northwind_samples/a.pdf': 'x',
  '14_asycuda_schemas_and_code_lists/Awmds.xsd': '<x/>',
  'README.txt': 'hi',
};

test('splitFor gives the same answer every time', () => {
  assert.equal(splitFor('invoice-INV-2026-0001'), splitFor('invoice-INV-2026-0001'));
});

test('splitFor sends roughly 30% of groups to heldout', () => {
  let heldout = 0;
  for (let i = 0; i < 2000; i++) if (splitFor(`group-${i}`) === 'heldout') heldout++;
  assert.ok(heldout > 500 && heldout < 700, `heldout count was ${heldout}`);
});

test('signatureOf ignores key order but notices different keys', () => {
  assert.equal(signatureOf({ a: 1, b: 2 }), signatureOf({ b: 9, a: 8 }));
  assert.notEqual(signatureOf({ a: 1, b: 2 }), signatureOf({ a: 1, c: 2 }));
});

test('an invoice PDF and its PNG copy share a group, a split and a label', () => {
  const rows = buildCatalog(makeFakeDataset(FAKE));
  const pdf = rows.find((r) => r.path.endsWith('pdf/INV-1.pdf'));
  const png = rows.find((r) => r.path.endsWith('png/INV-1.png'));
  assert.equal(pdf.group, png.group);
  assert.equal(pdf.split, png.split);
  assert.equal(png.labelPath, '03_commercial_invoices/invoice_benchmark/ground_truth/INV-1.json');
  assert.equal(png.sameAs, '03_commercial_invoices/invoice_benchmark/pdf/INV-1.pdf');
});

test('the air waybill PDF and its rotated TIFF can never be split apart', () => {
  const rows = buildCatalog(makeFakeDataset(FAKE));
  const pdf = rows.find((r) => r.path.endsWith('FiFgt4a6.pdf'));
  const tiff = rows.find((r) => r.path.endsWith('7ZhgzAzp.tiff'));
  assert.equal(pdf.group, tiff.group);
  assert.equal(pdf.split, tiff.split);
  assert.equal(tiff.textLayer, 'no');
});

test('unlabeled shipping documents are smoke-test only', () => {
  const rows = buildCatalog(makeFakeDataset(FAKE));
  const packing = rows.find((r) => r.path === '04_packing_lists/p.pdf');
  assert.equal(packing.split, 'smoke');
  assert.equal(packing.docType, 'packing_list');
});

test('Northwind, schemas and README are never test documents', () => {
  const rows = buildCatalog(makeFakeDataset(FAKE));
  assert.equal(rows.find((r) => r.path.startsWith('19_')).role, 'out_of_scope');
  assert.equal(rows.find((r) => r.path.endsWith('Awmds.xsd')).role, 'reference');
  assert.equal(rows.find((r) => r.path === 'README.txt').role, 'reference');
});

test('a label path is only set when the label file exists', () => {
  const files = { ...FAKE };
  delete files['18_ocr_baseline_timokerr/ground_truth/bill_of_lading_x.json'];
  const rows = buildCatalog(makeFakeDataset(files));
  const bl = rows.find((r) => r.path.endsWith('bill_of_lading_x.pdf'));
  assert.equal(bl.labelPath, '');
  assert.equal(bl.labelKind, 'none');
  assert.equal(bl.split, 'smoke');
});
