#!/usr/bin/env node
'use strict';

// Retention: delete documents older than N days. Stop the server first (it keeps a list in memory).
//
//   node scripts/purge.js --older-than 365            shows what WOULD be deleted (nothing is removed)
//   node scripts/purge.js --older-than 365 --apply    deletes them for good
//
// Each deletion leaves one line in deleted.jsonl (who, when, why; no document text). Take a backup first.
// Documents still being read are never deleted.

const store = require('../src/store');
const documents = require('../src/documents');

const args = process.argv.slice(2);
const at = args.indexOf('--older-than');
const days = at >= 0 ? Number(args[at + 1]) : NaN;
if (!(days > 0)) {
  console.error('Usage: node scripts/purge.js --older-than <days> [--apply]');
  process.exit(1);
}
const apply = args.includes('--apply');

store.loadIndex();
const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
const old = store.listSummaries().filter((s) => s.state !== 'processing' && Date.parse(s.uploadedAt) < cutoff);
console.log(`${old.length} document(s) uploaded more than ${days} days ago.`);
for (const s of old) console.log(`  ${s.id}  ${s.uploadedAt}  ${s.state}`);

if (!apply) {
  console.log(old.length ? 'Nothing was deleted. Add --apply to delete these.' : 'Nothing to delete.');
} else {
  for (const s of old) documents.deleteDocument(s.id, { reason: `Retention: older than ${days} days` }, 'retention-script');
  console.log(`Deleted ${old.length} document(s).`);
}
