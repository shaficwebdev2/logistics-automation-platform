'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkUpload, sniffKind, pngSize, jpegSize, MAX_BYTES } = require('../src/upload');

const png = (width, height) => {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'latin1');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
};

// FFD8, an APP0 segment (16 bytes long), then a baseline "start of frame" holding the size
const jpeg = (width, height) => {
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
};

const rejects = (name, buffer, status, pattern) => assert.throws(() => checkUpload(name, buffer), (e) => e.status === status && pattern.test(e.message));

test('the real type comes from the first bytes', () => {
  assert.equal(sniffKind(Buffer.from('%PDF-1.7 ...')), 'pdf');
  assert.equal(sniffKind(png(10, 10)), 'png');
  assert.equal(sniffKind(jpeg(10, 10)), 'jpg');
  assert.equal(sniffKind(Buffer.from('MZ executable')), null);
});

test('image sizes are read from the headers', () => {
  assert.deepEqual(pngSize(png(1200, 800)), { width: 1200, height: 800 });
  assert.deepEqual(jpegSize(jpeg(3000, 2000)), { width: 3000, height: 2000 });
});

test('good files pass', () => {
  assert.equal(checkUpload('scan.PDF', Buffer.from('%PDF-1.4 body')), 'pdf');
  assert.equal(checkUpload('photo.jpeg', jpeg(4000, 3000)), 'jpg');
  assert.equal(checkUpload('photo.png', png(2000, 3000)), 'png');
});

test('wrong, empty and oversized files are refused with a clear reason', () => {
  rejects('x.pdf', Buffer.alloc(0), 400, /empty/);
  rejects('notes.txt', Buffer.from('hello'), 415, /Only PDF, PNG and JPG/);
  rejects('invoice.png', Buffer.from('%PDF-1.4 body'), 415, /contents are PDF/);
  rejects('noext', Buffer.from('%PDF-1.4 body'), 415, /no extension/);
  rejects('big.pdf', Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(MAX_BYTES)]), 413, /larger than/);
});

test('a small file that claims a huge canvas is refused', () => {
  rejects('bomb.png', png(30000, 30000), 413, /too many pixels/);
  rejects('bomb.jpg', jpeg(30000, 30000), 413, /too many pixels/);
});

test('a truncated image is refused', () => {
  rejects('cut.png', png(10, 10).subarray(0, 12), 400, /could not be read/);
});

const { parsePageSizes, dpiFor } = require('../src/textsource');

test('page sizes are read from pdfinfo output', () => {
  const text = 'Pages: 2\nPage    1 size: 612 x 792 pts (letter)\nPage    2 size: 595.276 x 841.89 pts (A4)\n';
  assert.deepEqual(parsePageSizes(text), [{ page: 1, width: 612, height: 792 }, { page: 2, width: 595.276, height: 841.89 }]);
  assert.deepEqual(parsePageSizes('nothing here'), []);
});

test('resolution is lowered for big pages and never for normal ones', () => {
  assert.equal(dpiFor(612, 792, 220, 25e6), 220);          // letter stays at the wanted resolution
  assert.equal(dpiFor(595, 842, 110, 12e6), 110);          // A4 display stays too
  const big = dpiFor(2000, 2000, 220, 25e6);               // a 28-inch square page is scaled down
  assert.ok(big < 220 && big >= 50);
  const pixels = ((2000 / 72) * big) ** 2;
  assert.ok(pixels <= 25e6, `pixels ${pixels}`);
  assert.equal(dpiFor(99999, 99999, 220, 25e6), 50);       // never below the floor
});
