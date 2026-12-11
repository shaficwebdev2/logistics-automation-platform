'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-src-'));
process.env.DATA_DIR = DATA_DIR;
const store = require('../src/store');
const { approve } = require('../src/review');
const { createBackup, verifyBackup, restoreBackup, listFiles } = require('../src/backup');

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tar = (args) => spawnSync('tar', args, { encoding: 'utf8' });

const record = (n) => ({
  id: crypto.randomUUID(), filename: `f${n}.pdf`, kind: 'pdf', sha256: String(n).padEnd(64, 'a'), uploadedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(),
  state: 'in_review', docType: 'bill_of_lading', lane: 'fast', revision: 1, extractorVersion: 'rules-0.1', approval: null, pages: [], warnings: [],
  fields: [{ key: 'bl_number', label: 'B/L', group: 'Document', kind: 'id', status: 'confirm', value: 'ABC123', display: 'ABC123', reasons: [], evidence: [], human: null }],
});
function put(r, bytes = '%PDF-1.4 original') {
  fs.mkdirSync(path.join(store.dirFor(r.id), 'pages'), { recursive: true });
  fs.writeFileSync(path.join(store.dirFor(r.id), 'original.pdf'), bytes);
  fs.writeFileSync(path.join(store.dirFor(r.id), 'pages', 'page-1.png'), 'png bytes');
  store.saveRecord(r.id, r);
  store.appendAudit(r.id, { at: 'now', actor: 'system', action: 'document.received' });
  store.appendAudit(r.id, { at: 'later', actor: 'ann@example.com', action: 'document.read' });
  return r;
}

const plain = put(record(1));
const approved = (() => { const base = put(record(2)); const done = approve(base, { expectedRevision: 1, actor: 'ann@example.com' }).record; store.saveRecord(base.id, done); return done; })();
fs.mkdirSync(store.TMP_DIR, { recursive: true });
fs.writeFileSync(path.join(store.TMP_DIR, 'half.part'), 'a half-finished upload');
fs.writeFileSync(path.join(DATA_DIR, 'users.json'), '{"users":[]}');

// Unpack an archive, let the test change it, and pack it again.
function rebuild(archive, change) {
  const dir = tmp('rebuild');
  tar(['-xzf', archive, '-C', dir]);
  change(dir);
  const out = path.join(tmp('rebuilt'), 'again.tar.gz');
  tar(['-czf', out, '-C', dir, 'MANIFEST.json', 'data']);
  return out;
}
const rehash = (dir, rel) => {
  const manifestFile = path.join(dir, 'MANIFEST.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const entry = manifest.files.find((f) => f.path === rel);
  const bytes = fs.readFileSync(path.join(dir, 'data', rel));
  entry.size = bytes.length;
  entry.sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
};

const archive = path.join(tmp('out'), 'backup.tar.gz');
const made = createBackup(DATA_DIR, archive);

test('a backup records every file, skips half-finished uploads, and is private', () => {
  const files = listFiles(DATA_DIR);
  assert.ok(files.includes(`${plain.id}/original.pdf`));
  assert.ok(files.includes('users.json'));
  assert.ok(!files.some((f) => f.startsWith('tmp/')), 'half-finished uploads are not backed up');
  assert.equal(made.files, files.length);
  assert.equal(fs.readFileSync(`${archive}.sha256`, 'utf8').split(/\s+/)[0], made.sha256);
  assert.equal(made.sha256, sha(archive));
  if (process.platform !== 'win32') assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
});

test('an untouched backup verifies', () => {
  const result = verifyBackup(archive);
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(result.files, made.files);
});

test('restoring recreates identical files in an empty folder', () => {
  const target = path.join(tmp('restored'), 'data');
  const result = restoreBackup(archive, target);
  assert.equal(result.files, made.files);
  for (const rel of listFiles(DATA_DIR)) assert.equal(sha(path.join(target, rel)), sha(path.join(DATA_DIR, rel)), rel);
});

test('restoring refuses a folder that already has files in it', () => {
  const busy = tmp('busy');
  fs.writeFileSync(path.join(busy, 'precious.txt'), 'keep me');
  assert.throws(() => restoreBackup(archive, busy), /not empty/);
  assert.equal(fs.readFileSync(path.join(busy, 'precious.txt'), 'utf8'), 'keep me');
});

test('a file changed after the backup was made is caught', () => {
  const changed = rebuild(archive, (dir) => fs.writeFileSync(path.join(dir, 'data', plain.id, 'original.pdf'), '%PDF-1.4 swapped'));
  const result = verifyBackup(changed);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes(`${plain.id}/original.pdf`) && /Changed/.test(p)));
  const target = path.join(tmp('nope'), 'data');
  assert.throws(() => restoreBackup(changed, target), /nothing was restored/);
  assert.equal(fs.existsSync(target), false, 'nothing is restored from a failed backup');
});

test('a missing file and an extra file are both caught', () => {
  const missing = rebuild(archive, (dir) => fs.rmSync(path.join(dir, 'data', plain.id, 'pages', 'page-1.png')));
  assert.ok(verifyBackup(missing).problems.some((p) => /Missing/.test(p)));
  const extra = rebuild(archive, (dir) => fs.writeFileSync(path.join(dir, 'data', 'surprise.txt'), 'x'));
  assert.ok(verifyBackup(extra).problems.some((p) => /Not in the manifest: surprise.txt/.test(p)));
});

test('an approved record altered AND re-listed in the manifest is still caught by its fingerprint', () => {
  const sneaky = rebuild(archive, (dir) => {
    const rel = `${approved.id}/record.json`;
    const file = path.join(dir, 'data', rel);
    const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
    edited.approval.snapshot.fields[0].display = 'TAMPERED';
    fs.writeFileSync(file, JSON.stringify(edited));
    rehash(dir, rel); // the manifest now agrees with the edited file
  });
  const result = verifyBackup(sneaky);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => /does not match its fingerprint/.test(p)));
});

test('an edited history line is caught even when the manifest was updated', () => {
  const sneaky = rebuild(archive, (dir) => {
    const rel = `${plain.id}/audit.jsonl`;
    const file = path.join(dir, 'data', rel);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('ann@example.com', 'mallory@example.com'));
    rehash(dir, rel);
  });
  assert.ok(verifyBackup(sneaky).problems.some((p) => /History was altered/.test(p)));
});

test('an archive that tries to write outside its folder is refused unopened', () => {
  const work = tmp('evil');
  fs.mkdirSync(path.join(work, 'inner'));
  fs.writeFileSync(path.join(work, 'evil.txt'), 'x');
  const evil = path.join(tmp('evil-out'), 'evil.tar.gz');
  const made_ = tar(['-czf', evil, '-P', '-C', path.join(work, 'inner'), '../evil.txt']);
  if (made_.status !== 0 || !tar(['-tzf', evil]).stdout.includes('..')) return; // this tar would not build the hostile archive; nothing to test
  assert.throws(() => verifyBackup(evil), /unexpected path/);
});

test('the backup command works end to end', () => {
  const out = path.join(tmp('cli'), 'cli.tar.gz');
  const env = { ...process.env, DATA_DIR };
  const run = (...args) => spawnSync('node', ['scripts/backup.js', ...args], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
  assert.match(run('backup', out).stdout, /Wrote/);
  assert.match(run('verify', out).stdout, /^OK:/);
  const restored = path.join(tmp('cli-restore'), 'data');
  assert.match(run('restore', out, restored).stdout, /Restored/);
  assert.equal(run('verify', path.join(tmp('x'), 'missing.tar.gz')).status, 1);
});
