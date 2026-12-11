'use strict';

// Backups of the data folder as one .tar.gz, with a manifest of every file's size and SHA-256.
// A backup is only useful if it can be restored, so verify (and restore) re-check everything:
// every file against the manifest, every approved record against its fingerprint, every audit
// log against its chain. Needs the system `tar` command (present in Termux and on Linux).
//
// The archive holds personal documents and the users file (password hashes): keep it private.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { chainIntact } = require('./store');
const { approvalIntact } = require('./review');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function tar(args) {
  const result = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 });
  if (result.error) throw new Error(`Could not run tar: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`tar failed: ${String(result.stderr).slice(0, 300)}`);
  return result.stdout;
}

// Every file under root, as relative paths. Half-finished uploads (tmp/) and temp files are not part of a backup.
function listFiles(root, prefix = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (rel !== 'tmp') found.push(...listFiles(root, rel)); } else if (!entry.name.endsWith('.tmp')) found.push(rel);
  }
  return found.sort();
}

function createBackup(dataDir, outFile) {
  if (!fs.existsSync(dataDir)) throw new Error(`There is no data folder at ${dataDir}.`);
  const resolvedOut = path.resolve(outFile);
  if (resolvedOut.startsWith(`${path.resolve(dataDir)}${path.sep}`)) throw new Error('Do not write the backup inside the data folder.');
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
  try {
    // Each file is read once, and the same bytes are hashed and staged, so the manifest always matches the archive.
    const files = [];
    for (const rel of listFiles(dataDir)) {
      let bytes;
      try { bytes = fs.readFileSync(path.join(dataDir, rel)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; } // removed meanwhile
      const target = path.join(staging, 'data', rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
      files.push({ path: rel, size: bytes.length, sha256: sha256(bytes) });
    }
    fs.mkdirSync(path.join(staging, 'data'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'MANIFEST.json'), JSON.stringify({ format: 1, createdAt: new Date().toISOString(), files }, null, 2));
    tar(['-czf', resolvedOut, '-C', staging, 'MANIFEST.json', 'data']);
    fs.chmodSync(resolvedOut, 0o600);
    const archiveSha = sha256(fs.readFileSync(resolvedOut));
    fs.writeFileSync(`${resolvedOut}.sha256`, `${archiveSha}  ${path.basename(resolvedOut)}\n`);
    return { files: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0), sha256: archiveSha };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// Refuses an archive that could write outside the folder it is unpacked into.
function assertSafeMembers(archive) {
  const names = tar(['-tzf', archive]).split('\n').filter(Boolean);
  for (const name of names) {
    const unsafe = path.isAbsolute(name) || name.split('/').includes('..');
    const expected = name === 'MANIFEST.json' || name === 'data' || name === 'data/' || name.startsWith('data/');
    if (unsafe || !expected) throw new Error(`The archive contains an unexpected path (${name}), so it was not opened.`);
  }
}

// Unpacks into a temp folder and checks everything. The caller removes `dir`.
function inspect(archive) {
  assertSafeMembers(archive);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'));
  const problems = [];
  tar(['-xzf', archive, '-C', dir]);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8'));
  } catch {
    return { dir, problems: ['The manifest is missing or unreadable.'], files: 0 };
  }
  if (manifest.format !== 1) problems.push(`Unknown backup format (${manifest.format}).`);

  const listed = new Set();
  for (const file of manifest.files || []) {
    listed.add(file.path);
    const full = path.join(dir, 'data', file.path);
    if (file.path.split('/').includes('..') || !fs.existsSync(full)) { problems.push(`Missing from the archive: ${file.path}`); continue; }
    const bytes = fs.readFileSync(full);
    if (bytes.length !== file.size || sha256(bytes) !== file.sha256) problems.push(`Changed since the backup was made: ${file.path}`);
  }
  for (const rel of listFiles(path.join(dir, 'data'))) if (!listed.has(rel)) problems.push(`Not in the manifest: ${rel}`);

  for (const file of manifest.files || []) {
    const full = path.join(dir, 'data', file.path);
    if (!fs.existsSync(full)) continue;
    if (file.path.endsWith('/record.json')) {
      try {
        if (!approvalIntact(JSON.parse(fs.readFileSync(full, 'utf8')))) problems.push(`Approved record does not match its fingerprint: ${file.path}`);
      } catch { problems.push(`Unreadable record: ${file.path}`); }
    }
    if (file.path.endsWith('/audit.jsonl')) {
      try {
        const lines = fs.readFileSync(full, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        if (!chainIntact(lines)) problems.push(`History was altered: ${file.path}`);
      } catch { problems.push(`Unreadable history: ${file.path}`); }
    }
  }
  return { dir, problems, files: (manifest.files || []).length };
}

function verifyBackup(archive) {
  const { dir, problems, files } = inspect(archive);
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: problems.length === 0, files, problems };
}

// Restores into an EMPTY folder, and only a backup that passes every check.
function restoreBackup(archive, targetDir) {
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) throw new Error('The target folder is not empty. Restore into an empty folder.');
  const { dir, problems, files } = inspect(archive);
  try {
    if (problems.length > 0) throw new Error(`The backup failed its checks, so nothing was restored:\n- ${problems.join('\n- ')}`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(path.join(dir, 'data'), targetDir, { recursive: true });
    const users = path.join(targetDir, 'users.json');
    if (fs.existsSync(users)) fs.chmodSync(users, 0o600);
    return { files };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { createBackup, verifyBackup, restoreBackup, listFiles };
