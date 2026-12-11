'use strict';

// Gets a photo or scan ready to be read. Tesseract reads straight, upright text at roughly 300 dpi, and a phone
// photo is rarely any of those: it is often sideways (the phone stores the pixels sideways and adds a rotation
// flag), a little crooked, and too small once WhatsApp has shrunk it. On the stress pack (demo/stress) a sideways
// photo read NOTHING and a 6-degree tilt read about a quarter of the fields.
//
// What happens, in order, when ImageMagick is installed ("magick" or "convert"):
//   1. apply the phone's rotation flag, flatten transparency, bring the image to a size Tesseract likes
//   2. ask Tesseract which way up the text is (its orientation check, --psm 0) and turn the image if needed
//   3. straighten small tilts, add a white border
//   4. make a grey, contrast-stretched copy for reading, and a colour copy for the review screen
// The colour copy shown to the reviewer is the SAME image the boxes were measured on, so highlights line up.
//
// Without ImageMagick nothing here fails: the file is read as before, and a sideways photo is DETECTED
// (rotation flag or Tesseract's orientation check) so the reviewer is told why it could not be read.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TARGET_LONG_SIDE = Number(process.env.PREP_LONG_SIDE) || 3000; // pixels; A4 at 300 dpi is 3508
const MAX_LONG_SIDE = 4200;                                          // larger photos are shrunk to this
const DISPLAY_LONG_SIDE = 2200;                                      // the copy the reviewer zooms into
const MIN_ORIENTATION_CONFIDENCE = 2;                                // Tesseract's own scale; clean pages score 9-15
const TOOL_TIMEOUT_MS = 90000;

// ---- pure helpers (no files, no processes: unit-tested directly) ----

// The phone's rotation flag (EXIF Orientation, 1-8) in a JPEG, or 1 when there is none or it cannot be read.
// 1 means upright; 3 upside down; 6 and 8 sideways.
function exifOrientation(buffer) {
  try {
    if (!buffer || buffer.length < 12 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return 1;
    let at = 2;
    while (at + 4 <= buffer.length && buffer[at] === 0xff) {
      const marker = buffer[at + 1];
      if (marker === 0xda || marker === 0xd9) break; // the picture itself starts here; no more headers
      const length = buffer.readUInt16BE(at + 2);
      if (marker === 0xe1 && buffer.toString('latin1', at + 4, at + 10) === 'Exif\0\0') {
        const tiff = at + 10;
        const little = buffer.toString('latin1', tiff, tiff + 2) === 'II';
        const u16 = (o) => (little ? buffer.readUInt16LE(o) : buffer.readUInt16BE(o));
        const u32 = (o) => (little ? buffer.readUInt32LE(o) : buffer.readUInt32BE(o));
        if (u16(tiff + 2) !== 42) return 1;
        const ifd = tiff + u32(tiff + 4);
        const count = u16(ifd);
        for (let i = 0; i < count; i++) {
          const entry = ifd + 2 + i * 12;
          if (u16(entry) === 0x0112) {
            const value = u16(entry + 8);
            return value >= 1 && value <= 8 ? value : 1;
          }
        }
        return 1;
      }
      at += 2 + length;
    }
  } catch { /* a damaged header means "no usable flag" */ }
  return 1;
}

// Tesseract's orientation report ("--psm 0"):  Rotate: 270 / Orientation confidence: 14.61
// "Rotate" is how many degrees CLOCKWISE the image must be turned to be upright.
function parseOrientation(text) {
  const rotate = /Rotate:\s*(\d+)/.exec(text);
  const confidence = /Orientation confidence:\s*([\d.]+)/.exec(text);
  if (!rotate || !confidence) return null;
  return { rotate: Number(rotate[1]) % 360, confidence: Number(confidence[1]) };
}

// The turn to apply, or 0: only 90, 180 or 270, and only when Tesseract is confident.
function turnFrom(report) {
  if (!report || report.confidence < MIN_ORIENTATION_CONFIDENCE) return 0;
  return [90, 180, 270].includes(report.rotate) ? report.rotate : 0;
}

// The long side to work at: small images are enlarged to the target, huge ones shrunk, the rest left alone.
function workingLongSide(longSide) {
  if (longSide < TARGET_LONG_SIDE) return TARGET_LONG_SIDE;
  return Math.min(longSide, MAX_LONG_SIDE);
}

// ---- tools ----

let converterName; // 'magick' | 'convert' | null, looked up once
function converter() {
  if (converterName !== undefined) return converterName;
  converterName = null;
  if (process.env.PREP_DISABLE) return converterName;
  for (const name of ['magick', 'convert']) {
    const probe = spawnSync(name, ['-version'], { encoding: 'utf8', timeout: 10000 });
    if (!probe.error && probe.status === 0 && /ImageMagick/i.test(probe.stdout)) { converterName = name; break; }
  }
  return converterName;
}

function convert(args) {
  const result = spawnSync(converter(), args, { encoding: 'utf8', timeout: TOOL_TIMEOUT_MS, maxBuffer: 50 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`image tool failed: ${result.error ? result.error.message : String(result.stderr).slice(0, 200)}`);
  return result.stdout;
}

// Which way is the text turned? Returns the clockwise degrees needed (0, 90, 180, 270). Never throws.
function detectTurn(imagePath) {
  const result = spawnSync('tesseract', [imagePath, 'stdout', '--psm', '0'], { encoding: 'utf8', timeout: TOOL_TIMEOUT_MS });
  if (result.error) return 0;
  return turnFrom(parseOrientation(`${result.stdout}\n${result.stderr}`));
}

// Prepares inputPath inside workDir. Returns { prepared: false } when ImageMagick is missing or fails (the caller
// then reads the file as it is), otherwise { prepared: true, ocrPath, displayName, turnedBy, cleanup }.
function prepareImage(inputPath, workDir, displayName = 'page-1.jpg') {
  if (!converter()) return { prepared: false, reason: 'no image tool' };
  const scratch = fs.mkdtempSync(path.join(workDir, 'prep-'));
  const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true });
  try {
    const source = `${inputPath}[0]`; // first frame only
    const [width, height] = convert([source, '-auto-orient', '-format', '%w %h', 'info:']).trim().split(/\s+/).map(Number);
    if (!(width > 0 && height > 0)) throw new Error('image tool gave no size');
    const factor = workingLongSide(Math.max(width, height)) / Math.max(width, height);
    const base = path.join(scratch, 'base.png');
    convert([source, '-auto-orient', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-colorspace', 'sRGB',
      '-filter', 'Lanczos', '-resize', `${Math.round(width * factor)}x${Math.round(height * factor)}!`, base]);

    const turnedBy = detectTurn(base);
    const geometry = path.join(scratch, 'upright.png');
    convert([base, '-background', 'white', ...(turnedBy ? ['-rotate', String(turnedBy)] : []), '-deskew', '40%', '+repage',
      '-bordercolor', 'white', '-border', '30x30', geometry]);

    const ocrPath = path.join(scratch, 'ocr.png');
    convert([geometry, '-colorspace', 'Gray', '-normalize', ocrPath]);
    // The copy the reviewer sees is this same upright image, so the boxes drawn on it are in the right place.
    convert([geometry, '-resize', `${DISPLAY_LONG_SIDE}x${DISPLAY_LONG_SIDE}>`, '-quality', '85', path.join(workDir, displayName)]);
    return { prepared: true, ocrPath, displayName, turnedBy, cleanup };
  } catch (error) {
    cleanup();
    return { prepared: false, reason: error.message };
  }
}

module.exports = { prepareImage, detectTurn, exifOrientation, parseOrientation, turnFrom, workingLongSide, converter };
