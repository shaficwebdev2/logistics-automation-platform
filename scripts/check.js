#!/usr/bin/env node
'use strict';

// A quick safety net without any extra packages: every JavaScript file must parse, and package.json must be valid JSON.
//   npm run check

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const folders = ['src', 'public', 'scripts', 'test', 'eval'];
let failed = 0;
let checked = 0;

function visit(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(full);
    else if (entry.name.endsWith('.js')) {
      checked++;
      const result = spawnSync('node', ['--check', full], { encoding: 'utf8' });
      if (result.status !== 0) { failed++; console.error(`${path.relative(root, full)}\n${result.stderr}`); }
    }
  }
}

for (const folder of folders) if (fs.existsSync(path.join(root, folder))) visit(path.join(root, folder));
try { JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); checked++; } catch (error) { failed++; console.error(`package.json: ${error.message}`); }
console.log(failed === 0 ? `OK: ${checked} files checked.` : `${failed} problem(s) in ${checked} files.`);
process.exit(failed === 0 ? 0 : 1);
