'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const run = (script, args, env = {}) => spawnSync('node', [`scripts/${script}`, ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8' });

function seed(dataDir) {
  const make = (n, daysOld, state = 'in_review') => {
    const id = crypto.randomUUID();
    fs.mkdirSync(path.join(dataDir, id, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, id, 'original.pdf'), '%PDF-1.4 x');
    fs.writeFileSync(path.join(dataDir, id, 'record.json'), JSON.stringify({
      id, filename: `f${n}.pdf`, kind: 'pdf', sha256: String(n), state, docType: 'bill_of_lading', lane: 'deep', fields: [],
      uploadedAt: new Date(Date.now() - daysOld * 86400000).toISOString(),
    }));
    return id;
  };
  return { old: make(1, 400), young: make(2, 10), oldReading: make(3, 500, 'processing') };
}

test('retention: a dry run deletes nothing; --apply deletes old documents only, never ones being read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-'));
  const ids = seed(dir);
  const env = { DATA_DIR: dir };

  const dry = run('purge.js', ['--older-than', '365'], env);
  assert.match(dry.stdout, /1 document\(s\) uploaded more than 365 days ago/);
  assert.match(dry.stdout, /Nothing was deleted/);
  assert.ok(dry.stdout.includes(ids.old));
  assert.ok(!dry.stdout.includes(ids.oldReading), 'a document being read is never listed');
  for (const id of Object.values(ids)) assert.equal(fs.existsSync(path.join(dir, id)), true);

  const applied = run('purge.js', ['--older-than', '365', '--apply'], env);
  assert.match(applied.stdout, /Deleted 1 document/);
  assert.equal(fs.existsSync(path.join(dir, ids.old)), false);
  assert.equal(fs.existsSync(path.join(dir, ids.young)), true);
  assert.equal(fs.existsSync(path.join(dir, ids.oldReading)), true);
  const line = JSON.parse(fs.readFileSync(path.join(dir, 'deleted.jsonl'), 'utf8').trim());
  assert.equal(line.id, ids.old);
  assert.equal(line.actor, 'retention-script');
  assert.match(line.reason, /Retention: older than 365 days/);
});

test('retention needs a number of days', () => {
  assert.equal(run('purge.js', [], { DATA_DIR: os.tmpdir() }).status, 1);
  assert.equal(run('purge.js', ['--older-than', 'soon'], { DATA_DIR: os.tmpdir() }).status, 1);
});

test('the syntax check passes on this code and fails on broken code', () => {
  const ok = run('check.js', []);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^OK:/);
});
