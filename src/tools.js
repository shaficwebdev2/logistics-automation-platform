'use strict';

// Thin wrappers around the command-line tools we depend on (poppler and tesseract).
// Everything goes through run() so failures carry a clear message.

const { spawnSync } = require('child_process');

function run(command, args, { timeoutMs = 120000 } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024, timeout: timeoutMs });
  if (result.error) throw new Error(`Could not start "${command}": ${result.error.message}`);
  if (result.status !== 0) throw new Error(`"${command}" failed (exit ${result.status}): ${String(result.stderr).slice(0, 300)}`);
  return result.stdout;
}

// Each tool and the flag that prints its version (poppler tools use -v, tesseract uses --version).
const REQUIRED_TOOLS = {
  pdfinfo: '-v',
  pdftotext: '-v',
  pdftoppm: '-v',
  tesseract: '--version',
};

// Returns the names of required tools that are not installed.
function missingTools() {
  return Object.entries(REQUIRED_TOOLS)
    .filter(([name, flag]) => spawnSync(name, [flag], { encoding: 'utf8', timeout: 10000 }).error)
    .map(([name]) => name);
}

module.exports = { run, missingTools };
