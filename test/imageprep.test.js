'use strict';

// Photos and scans: the phone's rotation flag, Tesseract's orientation report, and the whole path for a
// sideways image. The end-to-end tests need ImageMagick and skip themselves when it is not installed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const prep = require('../src/imageprep');
const { readDocument } = require('../src/textsource');

const ROOT = path.join(__dirname, '..');
const haveImageTool = !!prep.converter();

// A minimal JPEG whose only header is an EXIF note with the given orientation (byte order selectable).
function jpegWithOrientation(value, littleEndian = false) {
  const u16 = (n) => (littleEndian ? [n & 0xff, n >> 8] : [n >> 8, n & 0xff]);
  const u32 = (n) => (littleEndian ? [n & 0xff, (n >> 8) & 0xff, 0, 0] : [0, 0, (n >> 8) & 0xff, n & 0xff]);
  const tiff = Buffer.from([
    ...(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8),
    ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(value), 0, 0, ...u32(0),
  ]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body, Buffer.from([0xff, 0xd9])]);
}

test('the phone rotation flag is read from a JPEG in either byte order', () => {
  for (const value of [1, 3, 6, 8]) {
    assert.equal(prep.exifOrientation(jpegWithOrientation(value)), value);
    assert.equal(prep.exifOrientation(jpegWithOrientation(value, true)), value);
  }
});

test('no flag, a damaged flag, or something that is not a JPEG all mean "upright", and never throw', () => {
  assert.equal(prep.exifOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0, 0, 0, 0, 0, 0, 0])), 1);
  assert.equal(prep.exifOrientation(jpegWithOrientation(9)), 1); // not a valid orientation
  assert.equal(prep.exifOrientation(jpegWithOrientation(6).subarray(0, 24)), 1); // cut off mid-header
  assert.equal(prep.exifOrientation(Buffer.from('not an image at all')), 1);
  assert.equal(prep.exifOrientation(Buffer.alloc(0)), 1);
  assert.equal(prep.exifOrientation(null), 1);
});

test("Tesseract's orientation report is read, and only a confident 90/180/270 turn is applied", () => {
  const report = (rotate, confidence) => prep.parseOrientation(`Page number: 0\nOrientation in degrees: 90\nRotate: ${rotate}\nOrientation confidence: ${confidence}\nScript: Latin\n`);
  assert.deepEqual(report(270, '14.61'), { rotate: 270, confidence: 14.61 });
  assert.equal(prep.turnFrom(report(270, '14.61')), 270);
  assert.equal(prep.turnFrom(report(180, '9.57')), 180);
  assert.equal(prep.turnFrom(report(90, '13.2')), 90);
  assert.equal(prep.turnFrom(report(0, '13.5')), 0);      // already upright
  assert.equal(prep.turnFrom(report(270, '0.8')), 0);     // not sure: leave it alone
  assert.equal(prep.parseOrientation('Too few characters. Skipping this page'), null);
  assert.equal(prep.turnFrom(null), 0);
});

test('small images are enlarged to a size Tesseract likes, huge ones shrunk, the rest left alone', () => {
  assert.equal(prep.workingLongSide(1100), 3000);
  assert.equal(prep.workingLongSide(1756), 3000);
  assert.equal(prep.workingLongSide(3500), 3500);
  assert.equal(prep.workingLongSide(9000), 4200);
});

// ---- the whole path, on real images ----

function sidewaysCopy(directory, degrees, extension = 'png') {
  const render = path.join(directory, 'render');
  execFileSync('pdftoppm', ['-r', '120', '-png', '-f', '1', '-l', '1', path.join(ROOT, 'demo', 'documents', '1-bill-of-lading-clean.pdf'), render]);
  const source = fs.readdirSync(directory).find((n) => n.startsWith('render') && n.endsWith('.png'));
  const target = path.join(directory, `sideways.${extension}`);
  execFileSync(prep.converter(), [path.join(directory, source), '-rotate', String(degrees), target]);
  return target;
}
const wordsOf = (pages) => pages[0].words.map((w) => w.text.toUpperCase());

test('a sideways image is turned upright and read, and the reviewer is told', { skip: !haveImageTool && 'ImageMagick is not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-'));
  try {
    for (const degrees of [90, 180, 270]) {
      const out = path.join(dir, `out${degrees}`);
      fs.mkdirSync(out);
      const result = readDocument(sidewaysCopy(dir, degrees), 'png', out);
      const words = wordsOf(result.pages);
      for (const expected of ['CONSIGNEE', 'LSOL2026MBA04517', 'CSQU3054383']) assert.ok(words.includes(expected), `${degrees} degrees: "${expected}" not read`);
      assert.match(result.warnings.join(' '), /turned upright/);
      assert.equal(result.pages[0].image, 'page-1.jpg');
      assert.ok(fs.existsSync(path.join(out, 'page-1.jpg')), 'the page image the reviewer sees must exist');
      assert.deepEqual(fs.readdirSync(out).filter((n) => n.startsWith('prep-')), [], 'scratch files are removed');
      assert.ok(result.pages[0].height > result.pages[0].width, 'the page ends up portrait, matching the image shown');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an upright image is not reported as turned', { skip: !haveImageTool && 'ImageMagick is not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-'));
  try {
    const out = path.join(dir, 'out'); fs.mkdirSync(out);
    const result = readDocument(sidewaysCopy(dir, 0), 'png', out);
    assert.ok(wordsOf(result.pages).includes('CONSIGNEE'));
    assert.deepEqual(result.warnings, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('without the image tool a sideways photo is still DETECTED, so the reviewer is told why it will not read', { skip: !haveImageTool && 'needs ImageMagick to build the sideways test image' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-'));
  try {
    const sideways = sidewaysCopy(dir, 90);
    const script = `const { readDocument } = require(${JSON.stringify(path.join(ROOT, 'src', 'textsource'))});
      const r = readDocument(${JSON.stringify(sideways)}, 'png', ${JSON.stringify(dir)});
      console.log(JSON.stringify({ warnings: r.warnings, image: r.pages[0].image }));`;
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, PREP_DISABLE: '1' }, timeout: 120000 });
    assert.equal(child.status, 0, child.stderr);
    const out = JSON.parse(child.stdout.trim().split('\n').pop());
    assert.match(out.warnings.join(' '), /sideways or upside down/);
    assert.match(out.warnings.join(' '), /Take the photo again/);
    assert.equal(out.image, 'page-1.png'); // read as it was, shown as it was
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
