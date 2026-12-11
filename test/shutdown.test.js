'use strict';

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

test('on SIGTERM the server finishes the document it is reading, then exits cleanly', { skip, timeout: 90000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigterm-'));
  const port = 19800 + Math.floor(Math.random() * 100);
  const child = spawn('node', ['src/server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(port) }, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  try {
    await new Promise((resolve, reject) => { child.stdout.on('data', (c) => String(c).includes('listening') && resolve()); setTimeout(() => reject(new Error('no start')), 15000); });
    const upload = await fetch(`http://127.0.0.1:${port}/api/docs`, { method: 'POST', headers: { 'X-Filename': 'slow.pdf' }, body: SLOW });
    const { id } = await upload.json();
    await sleep(500); // reading is under way
    child.kill('SIGTERM');
    const code = await exited;
    assert.equal(code, 0, 'a clean exit');
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, id, 'record.json'), 'utf8'));
    assert.equal(record.state, 'in_review', 'the document being read was finished, not abandoned');
  } finally {
    child.kill('SIGKILL');
  }
});

test('after a stop request nothing new is started, and what was queued stays waiting on disk', { skip, timeout: 30000 }, async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-'));
  const store = require('../src/store');
  const documents = require('../src/documents');
  documents.stopAccepting();
  const tempPath = store.newTempPath();
  fs.writeFileSync(tempPath, BILL);
  const record = documents.ingest('late.pdf', { tempPath, size: BILL.length, head: BILL, sha256: crypto.createHash('sha256').update(BILL).digest('hex') });
  assert.equal(await documents.drain(1000), true, 'nothing is running, so draining finishes at once');
  await sleep(700);
  assert.equal(store.loadRecord(record.id).state, 'processing', 'still waiting; the next start will read it');
  assert.deepEqual(documents.queueState(), { waiting: 1, running: 0 });
});
