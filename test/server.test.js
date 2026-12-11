'use strict';

// Starts the real server on a spare port and walks one document through the whole flow with
// a PDF built in memory. Needs poppler and tesseract; skipped when they are not installed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { missingTools } = require('../src/tools');

const toolsMissing = missingTools();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'server-test-'));
const { createServer } = require('../src/server');

const { makePdf, BILL } = require('./helpers/make-pdf');

// Reading happens in the background: poll until the document has left "processing".
async function waitUntilRead(base, id, timeoutMs = 40000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const doc = await (await fetch(`${base}/api/docs/${id}`)).json();
    if (doc.state !== 'processing') return doc;
    if (Date.now() > until) throw new Error('document was never read');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}


test('a clean bill of lading goes through upload, fast lane, approval and CSV', { skip: toolsMissing.length > 0 && `missing ${toolsMissing.join(', ')}`, timeout: 60000 }, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = async (url, options) => { const r = await fetch(base + url, options); return { status: r.status, body: await r.json() }; };
  try {
    const upload = await json('/api/docs', { method: 'POST', headers: { 'X-Filename': 'test-bl.pdf' }, body: BILL });
    assert.equal(upload.status, 202); // received and saved; reading continues in the background
    assert.equal(upload.body.state, 'processing');
    const doc = await waitUntilRead(base, upload.body.id);
    assert.equal(doc.docType, 'bill_of_lading');
    assert.equal(doc.textMethod, 'text_layer');
    const get = (key) => doc.fields.find((f) => f.key === key);
    assert.equal(get('bl_number').display, 'TEST12345');
    assert.equal(get('shipper').display, 'Oceanic Trading Co.\n12 Harbour Road');
    assert.equal(get('port_of_loading').display, 'Hong Kong');
    assert.equal(get('port_of_discharge').display, 'Mombasa');
    assert.equal(get('container.1.number').status, 'verified');
    assert.equal(get('container.1.seal').display, 'SL-100200');
    assert.equal(get('gross_weight').status, 'verified');
    assert.equal(doc.lane, 'fast');

    const approved = await json(`/api/docs/${doc.id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: doc.revision }) });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.state, 'approved');

    const csv = await (await fetch(`${base}/api/export.csv`)).text();
    assert.match(csv, /test-bl\.pdf,bill_of_lading/);
    assert.match(csv, /TEST12345/);
    assert.match(csv, /CSQU3054383,SL-100200,10,cartons,5000/);

    const stats = (await json('/api/stats')).body;
    assert.equal(stats.approved, 1);
    assert.equal(stats.fastLane, 1);
  } finally {
    server.close();
  }
});

test('the server refuses an unreadable upload with a clear message', { timeout: 20000 }, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/api/docs`, { method: 'POST', headers: { 'X-Filename': 'x.pdf' }, body: Buffer.from('not a pdf') });
    assert.equal(r.status, 415);
    assert.match((await r.json()).error, /Only PDF, PNG and JPG/);
    const missing = await fetch(`${base}/api/docs/123e4567-e89b-12d3-a456-426614174000`);
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});
