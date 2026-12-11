'use strict';
// Scores the reader on the stress pack (demo/stress, built by demo/source/make-stress-pack.js): the same
// three fictional documents damaged in realistic ways, with known correct answers.
//
//   node eval/stress.js demo/stress [--json results.json] [--show-silent]
//
// For every field with a known answer it reports one of:
//   ok          right, and not flagged            (no extra work for the reviewer)
//   flagged-ok  right, but flagged for review     (safe, costs a look)
//   not-found   nothing read, or marked Missing   (safe, the reviewer types it)
//   flagged-bad wrong, but flagged for review     (safe, the reviewer fixes it)
//   SILENT      wrong and NOT flagged             (the dangerous one: a person would approve it)
// "Not flagged" means the field's status is Verified or Please confirm, as in eval/run.js.
// The pack is synthetic: it shows how each KIND of damage is handled, not accuracy on real paper.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { processFile } = require('../src/pipeline');
const { missingTools } = require('../src/tools');

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--') && fs.existsSync(a));
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
if (!dir) { console.error('Usage: node eval/stress.js <stress_dir> [--json results.json] [--show-silent]'); process.exit(1); }
const missing = missingTools();
if (missing.length) { console.error(`Missing tools: ${missing.join(', ')}`); process.exit(1); }

const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const num = (s) => parseFloat(String(s ?? '').replace(/[^0-9.]/g, ''));
const FLAGGED = new Set(['review', 'missing']);

function grade(field, truth) {
  if (!field || field.status === 'empty' || field.status === 'missing' || !String(field.display ?? '').trim()) return 'not-found';
  const right = truth.mode === 'num' ? num(field.display) === truth.expected : norm(field.display).includes(norm(truth.expected));
  if (right) return FLAGGED.has(field.status) ? 'flagged-ok' : 'ok';
  return FLAGGED.has(field.status) ? 'flagged-bad' : 'SILENT';
}

const rows = [];
for (const entry of manifest) {
  const kind = entry.file.endsWith('.png') ? 'png' : 'jpg';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-run-'));
  const started = Date.now();
  let result = null;
  let error = null;
  try { result = processFile(path.join(dir, entry.file), kind, outDir); } catch (e) { error = e.message; }
  const seconds = (Date.now() - started) / 1000;
  const counts = { ok: 0, 'flagged-ok': 0, 'not-found': 0, 'flagged-bad': 0, SILENT: 0 };
  const silent = [];
  for (const truth of entry.truth) {
    const field = result && result.fields.find((f) => f.key === truth.key);
    const outcome = grade(field, truth);
    counts[outcome]++;
    if (outcome === 'SILENT') silent.push(`${truth.key}: read "${String(field.display).replace(/\n/g, ' | ')}", expected "${truth.expected}"`);
  }
  rows.push({ ...entry, truth: undefined, total: entry.truth.length, counts, silent, typeRight: !!result && result.docType === entry.type, docType: result ? result.docType : null, lane: result ? result.lane : null, seconds, error });
  fs.rmSync(outDir, { recursive: true, force: true });
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`${pad('file', 24)}${pad('type', 6)}${pad('ok', 5)}${pad('flag-ok', 9)}${pad('not-found', 11)}${pad('flag-bad', 10)}${pad('SILENT', 8)}secs`);
for (const r of rows) {
  const c = r.counts;
  console.log(`${pad(r.file, 24)}${pad(r.typeRight ? 'yes' : 'NO', 6)}${pad(c.ok, 5)}${pad(c['flagged-ok'], 9)}${pad(c['not-found'], 11)}${pad(c['flagged-bad'], 10)}${pad(c.SILENT, 8)}${r.seconds.toFixed(1)}${r.error ? `  ERROR: ${r.error.slice(0, 60)}` : ''}`);
}

console.log('\nBy kind of damage (fields with a known answer, all three documents):');
const variants = [...new Set(rows.map((r) => r.variant))];
for (const v of variants) {
  const sel = rows.filter((r) => r.variant === v);
  const total = sel.reduce((a, r) => a + r.total, 0);
  const sum = (k) => sel.reduce((a, r) => a + r.counts[k], 0);
  const usable = sum('ok') + sum('flagged-ok');
  console.log(`  ${pad(v, 10)} right ${pad(`${Math.round((100 * usable) / total)}%`, 5)} (unflagged ${pad(`${Math.round((100 * sum('ok')) / total)}%`, 5)}) silent errors ${sum('SILENT')}  wrong type ${sel.filter((r) => !r.typeRight).length}/${sel.length}   ${sel[0].note}`);
}
const all = rows.reduce((a, r) => a + r.total, 0);
const tot = (k) => rows.reduce((a, r) => a + r.counts[k], 0);
console.log(`\nTOTAL ${all} fields: right ${tot('ok') + tot('flagged-ok')} (${Math.round((100 * (tot('ok') + tot('flagged-ok'))) / all)}%), unflagged-right ${tot('ok')}, not found ${tot('not-found')}, wrong but flagged ${tot('flagged-bad')}, SILENT ${tot('SILENT')}; wrong document type ${rows.filter((r) => !r.typeRight).length}/${rows.length}`);
if (args.includes('--show-silent')) for (const r of rows) for (const s of r.silent) console.log(`  SILENT ${r.file}: ${s}`);
const json = option('--json');
if (json) fs.writeFileSync(json, JSON.stringify(rows, null, 1));
