'use strict';

// Turns an uploaded file into pages of words with bounding boxes.
//   - PDF pages that have a text layer: words come from pdftotext (exact, confidence 100).
//   - PDF pages without one, and photos/scans (PNG, JPG): words come from tesseract OCR,
//     each with tesseract's own confidence (0-100).
// Coordinates are kept in the page's own units; the UI converts to percentages.

const fs = require('fs');
const path = require('path');
const { run } = require('./tools');
const { prepareImage, detectTurn, exifOrientation } = require('./imageprep');
const { UserFacingError } = require('./errors');

const MAX_PDF_PAGES = 8;          // demo limit; longer files are cut and a warning is recorded
const DISPLAY_DPI = 110;          // page images shown in the review screen
const OCR_DPI = 220;              // page images fed to tesseract
const MIN_WORDS_FOR_TEXT_LAYER = 10;
const MAX_PAGE_POINTS = 2000;     // longest allowed page side, in points (72 per inch): about 28 inches
const MAX_DISPLAY_PIXELS = 12e6;  // a rendered page may never exceed this many pixels, whatever its size
const MAX_OCR_PIXELS = 25e6;
const MIN_DPI = 50;
// tesseract page-segmentation mode. 6 = one uniform block of text; 4 = columns of text; 11 = sparse text.
const OCR_PSM = process.env.OCR_PSM || '6';

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// pdftotext -bbox-layout prints XHTML with one <page> per page and one <word> per word.
function parseBboxLayout(xhtml) {
  const pages = [];
  const pageRe = /<page width="([\d.]+)" height="([\d.]+)">([\s\S]*?)<\/page>/g;
  const wordRe = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([\s\S]*?)<\/word>/g;
  let page;
  while ((page = pageRe.exec(xhtml))) {
    const words = [];
    let word;
    while ((word = wordRe.exec(page[3]))) {
      words.push({ text: decodeEntities(word[5]), x0: +word[1], y0: +word[2], x1: +word[3], y1: +word[4], conf: 100 });
    }
    pages.push({ width: +page[1], height: +page[2], words });
  }
  return pages;
}

// tesseract's TSV output: tab-separated rows; level 1 is the page (gives its size), level 5 is a word.
function parseTesseractTsv(tsv) {
  const page = { width: 0, height: 0, words: [] };
  for (const row of tsv.split('\n').slice(1)) {
    const cols = row.split('\t');
    if (cols.length < 12) continue;
    const level = +cols[0];
    if (level === 1) {
      page.width = +cols[8];
      page.height = +cols[9];
    } else if (level === 5) {
      const text = cols.slice(11).join('\t').trim();
      const conf = +cols[10];
      if (!text || conf < 0) continue;
      const x0 = +cols[6];
      const y0 = +cols[7];
      page.words.push({ text, x0, y0, x1: x0 + +cols[8], y1: y0 + +cols[9], conf });
    }
  }
  return page;
}

// "Page    1 size: 612 x 792 pts (letter)"  ->  [{ page: 1, width: 612, height: 792 }]
function parsePageSizes(pdfinfoText) {
  const sizes = [];
  const re = /^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/gm;
  let m;
  while ((m = re.exec(pdfinfoText))) sizes.push({ page: +m[1], width: +m[2], height: +m[3] });
  return sizes;
}

// The resolution to render a page at: the wanted one, lowered if the page would otherwise exceed
// the pixel budget. A normal letter or A4 page is never lowered.
function dpiFor(widthPt, heightPt, wantedDpi, maxPixels) {
  const inches = (widthPt / 72) * (heightPt / 72);
  const dpi = Math.floor(Math.min(wantedDpi, Math.sqrt(maxPixels / inches)));
  return Math.max(MIN_DPI, dpi);
}

function ocrImage(imagePath) {
  const tsv = run('tesseract', [imagePath, 'stdout', '-l', 'eng', '--psm', OCR_PSM, 'tsv'], { timeoutMs: 180000 });
  return parseTesseractTsv(tsv);
}

// pdftoppm pads page numbers depending on the page count (page-1.png vs page-01.png).
// Return the rendered files keyed by page number so we never depend on the padding.
function renderedPages(dir, prefix) {
  const byNumber = {};
  for (const name of fs.readdirSync(dir)) {
    const match = name.match(new RegExp(`^${prefix}-(\\d+)\\.png$`));
    if (match) byNumber[+match[1]] = path.join(dir, name);
  }
  return byNumber;
}

function readPdf(filePath, outDir) {
  const warnings = [];
  let info;
  try {
    info = run('pdfinfo', [filePath]);
  } catch (error) {
    if (/password/i.test(error.message)) throw new UserFacingError('This PDF is password-protected. Remove the password and upload it again.');
    throw new UserFacingError('This PDF could not be opened; it may be damaged.');
  }
  const totalPages = +(info.match(/^Pages:\s+(\d+)/m) || [])[1];
  if (!totalPages) throw new UserFacingError('The page count could not be read; the PDF may be damaged or password-protected.');
  const pageCount = Math.min(totalPages, MAX_PDF_PAGES);
  if (totalPages > pageCount) warnings.push(`Only the first ${pageCount} of ${totalPages} pages were read (demo limit).`);

  // Check every page's size BEFORE rendering anything: a tiny file can claim an enormous page.
  const sizes = parsePageSizes(run('pdfinfo', ['-f', '1', '-l', String(pageCount), filePath]));
  if (sizes.length < pageCount) throw new UserFacingError('The page sizes could not be read; the PDF may be damaged.');
  for (const size of sizes) {
    if (!(size.width > 0 && size.height > 0)) throw new UserFacingError(`Page ${size.page} has no usable size; the PDF may be damaged.`);
    if (Math.max(size.width, size.height) > MAX_PAGE_POINTS) {
      const inchesWide = Math.round(Math.max(size.width, size.height) / 72);
      throw new UserFacingError(`Page ${size.page} is about ${inchesWide} inches across, which is too large to read. Scan or print it at a normal page size and upload that.`);
    }
  }
  const sizeOf = (n) => sizes.find((size) => size.page === n);

  const layout = parseBboxLayout(run('pdftotext', ['-bbox-layout', '-f', '1', '-l', String(pageCount), filePath, '-']));

  const pages = [];
  let ocrPages = 0;
  for (let n = 1; n <= pageCount; n++) {
    const digital = layout[n - 1];
    const image = `page-${n}.png`;
    const { width, height } = sizeOf(n);
    const displayPrefix = `display${n}`;
    run('pdftoppm', ['-r', String(dpiFor(width, height, DISPLAY_DPI, MAX_DISPLAY_PIXELS)), '-png', '-f', String(n), '-l', String(n), filePath, path.join(outDir, displayPrefix)]);
    fs.renameSync(Object.values(renderedPages(outDir, displayPrefix))[0], path.join(outDir, image));
    if (digital && digital.words.length >= MIN_WORDS_FOR_TEXT_LAYER) {
      pages.push({ index: n, image, method: 'text_layer', ...digital });
      continue;
    }
    // No usable text layer on this page: render it larger and OCR it.
    ocrPages++;
    const ocrPrefix = `ocr${n}`;
    run('pdftoppm', ['-r', String(dpiFor(width, height, OCR_DPI, MAX_OCR_PIXELS)), '-png', '-f', String(n), '-l', String(n), filePath, path.join(outDir, ocrPrefix)]);
    const ocrFile = Object.values(renderedPages(outDir, ocrPrefix))[0];
    const ocr = ocrImage(ocrFile);
    fs.unlinkSync(ocrFile);
    pages.push({ index: n, image, method: 'ocr', ...ocr });
  }
  const method = ocrPages === 0 ? 'text_layer' : ocrPages === pageCount ? 'ocr' : 'mixed';
  return { method, pages, warnings };
}

const SIDEWAYS_NOTICE = 'This photo is sideways or upside down, so most of it could not be read. Take the photo again with the phone held upright, or send it as a PDF.';
const TURNED_NOTICE = 'This photo was sideways or upside down and was turned upright before it was read. Check the page image next to the fields.';

function readImage(filePath, outDir, extension) {
  const prep = prepareImage(filePath, outDir);
  if (prep.prepared) {
    try {
      const ocr = ocrImage(prep.ocrPath);
      const warnings = prep.turnedBy ? [TURNED_NOTICE] : [];
      return { method: 'ocr', pages: [{ index: 1, image: prep.displayName, method: 'ocr', ...ocr }], warnings };
    } finally {
      prep.cleanup();
    }
  }
  // No image tool (or it failed): read the file as it is, but say so when it is sideways, because then it will not read.
  const image = `page-1.${extension}`;
  fs.copyFileSync(filePath, path.join(outDir, image));
  const sideways = (extension === 'jpg' && exifOrientation(fs.readFileSync(filePath)) > 1) || detectTurn(filePath) !== 0;
  const ocr = ocrImage(filePath);
  return { method: 'ocr', pages: [{ index: 1, image, method: 'ocr', ...ocr }], warnings: sideways ? [SIDEWAYS_NOTICE] : [] };
}

// kind is "pdf", "png" or "jpg". outDir must exist.
function readDocument(filePath, kind, outDir) {
  const result = kind === 'pdf' ? readPdf(filePath, outDir) : readImage(filePath, outDir, kind);
  const wordCount = result.pages.reduce((sum, page) => sum + page.words.length, 0);
  if (wordCount === 0) result.warnings.push('No text could be read from this file.');
  return result;
}

module.exports = { readDocument, parseBboxLayout, parseTesseractTsv, parsePageSizes, dpiFor, MAX_PAGE_POINTS };
