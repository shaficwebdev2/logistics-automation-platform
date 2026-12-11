'use strict';

// Runs one document through the pipeline in a separate process, so a slow OCR run never
// freezes the web server and a crash cannot take it down. Started by server.js.

const { processFile } = require('./pipeline');

process.on('message', ({ filePath, kind, outDir }) => {
  let reply;
  try {
    reply = { ok: true, result: processFile(filePath, kind, outDir) };
  } catch (error) {
    reply = { ok: false, error: error.message, safe: error.safe === true };
  }
  process.send(reply, () => process.exit(0));
});
