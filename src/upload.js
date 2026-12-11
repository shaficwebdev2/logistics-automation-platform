'use strict';

// First line of defence for uploaded files (manual section 11): the file is streamed to disk
// (never held whole in memory), its real type is decided from its first bytes, never from its
// name, and oversized files are refused.

const fs = require('fs');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { RuleError } = require('./review');

const MAX_BYTES = 25 * 1024 * 1024;
const HEAD_BYTES = 1024 * 1024; // enough to read the type and the image size
const MAX_PIXELS = 40_000_000; // a small PNG can claim a huge canvas and exhaust memory when decoded
const EXTENSION_KIND = { '.pdf': 'pdf', '.png': 'png', '.jpg': 'jpg', '.jpeg': 'jpg' };

function sniffKind(buffer) {
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  return null;
}

// PNG: width and height sit right after the 8-byte signature and the IHDR chunk header.
function pngSize(buffer) {
  if (buffer.length < 24) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// JPEG: walk the marker segments until a "start of frame" marker, which carries the size.
function jpegSize(buffer) {
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) { offset++; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xff) { offset++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    if (offset + 4 > buffer.length) return null;
    const length = buffer.readUInt16BE(offset + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      if (offset + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

// head: the first bytes of the file (at least HEAD_BYTES when the file is that long).
// size: the whole file's size in bytes. Returns the verified kind or throws a RuleError that is safe to show.
function checkUpload(filename, head, size = head.length) {
  if (size === 0) throw new RuleError(400, 'The file is empty.');
  if (size > MAX_BYTES) throw new RuleError(413, `The file is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
  const kind = sniffKind(head);
  if (!kind) throw new RuleError(415, 'Only PDF, PNG and JPG files are supported.');
  const extension = (String(filename).match(/\.[A-Za-z0-9]+$/) || [''])[0].toLowerCase();
  if (EXTENSION_KIND[extension] !== kind) throw new RuleError(415, `The file name says ${extension || 'no extension'} but the contents are ${kind.toUpperCase()}.`);
  if (kind !== 'pdf') {
    const dimensions = kind === 'png' ? pngSize(head) : jpegSize(head);
    if (!dimensions || !dimensions.width || !dimensions.height) throw new RuleError(400, 'The image could not be read; it may be damaged.');
    if (dimensions.width * dimensions.height > MAX_PIXELS) throw new RuleError(413, 'The image has too many pixels. Reduce its size and try again.');
  }
  return kind;
}

// Streams a request body to tempPath while counting its size, hashing it and keeping its first
// bytes. Refuses early when the declared size is too large and stops reading at the limit.
async function receiveUpload(req, tempPath, limit = MAX_BYTES) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new RuleError(413, `The file is larger than ${limit / 1024 / 1024} MB.`);

  let size = 0;
  const hash = crypto.createHash('sha256');
  const headChunks = [];
  let headBytes = 0;
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > limit) return callback(new RuleError(413, `The file is larger than ${limit / 1024 / 1024} MB.`));
      hash.update(chunk);
      if (headBytes < HEAD_BYTES) {
        const part = Buffer.from(chunk.subarray(0, HEAD_BYTES - headBytes));
        headChunks.push(part);
        headBytes += part.length;
      }
      return callback(null, chunk);
    },
  });
  try {
    await pipeline(req, meter, fs.createWriteStream(tempPath, { flags: 'wx' }));
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  return { tempPath, size, head: Buffer.concat(headChunks), sha256: hash.digest('hex') };
}

module.exports = { checkUpload, receiveUpload, sniffKind, pngSize, jpegSize, MAX_BYTES, MAX_PIXELS };
