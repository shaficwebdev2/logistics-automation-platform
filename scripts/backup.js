#!/usr/bin/env node
'use strict';

// Back up, check and restore the data folder (DATA_DIR, default data/store).
//
//   node scripts/backup.js backup [file.tar.gz]        writes the archive and a .sha256 next to it
//   node scripts/backup.js verify file.tar.gz          re-checks every file, approval and history
//   node scripts/backup.js restore file.tar.gz folder  restores into an EMPTY folder, only if the checks pass
//
// Try a restore now and then: a backup nobody has restored is a hope, not a backup.
// The archive contains documents and password hashes. Store it somewhere private.

const path = require('path');
const { DATA_DIR } = require('../src/store');
const { createBackup, verifyBackup, restoreBackup } = require('../src/backup');

const [command, first, second] = process.argv.slice(2);
try {
  if (command === 'backup') {
    const out = first || `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`;
    const result = createBackup(DATA_DIR, out);
    console.log(`Wrote ${path.resolve(out)}\n${result.files} files, ${result.bytes} bytes\nSHA-256 ${result.sha256}`);
  } else if (command === 'verify' && first) {
    const result = verifyBackup(first);
    console.log(result.ok ? `OK: ${result.files} files, every check passed.` : `FAILED:\n- ${result.problems.join('\n- ')}`);
    process.exitCode = result.ok ? 0 : 1;
  } else if (command === 'restore' && first && second) {
    const result = restoreBackup(first, second);
    console.log(`Restored ${result.files} files into ${path.resolve(second)}. Start the server with DATA_DIR=${path.resolve(second)}.`);
  } else {
    console.error('Usage:\n  node scripts/backup.js backup [file.tar.gz]\n  node scripts/backup.js verify file.tar.gz\n  node scripts/backup.js restore file.tar.gz emptyFolder');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
