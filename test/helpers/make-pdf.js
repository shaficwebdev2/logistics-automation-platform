'use strict';

// A one-page PDF built in memory. lines: [x, y, text] (y counts up from the bottom). mediaBox sets the page size in points.
function makePdf(lines, mediaBox = '[0 0 612 792]') {
  const escape = (text) => text.replace(/[()\\]/g, '\\$&');
  const content = lines.map(([x, y, text]) => `BT /F1 10 Tf ${x} ${y} Td (${escape(text)}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox ${mediaBox} /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// A clean bill of lading that reads in a fraction of a second (it has a text layer).
const BILL = makePdf([
  [50, 750, 'BILL OF LADING'],
  [50, 720, 'B/L Number: TEST12345'],
  [50, 690, 'Shipper:'], [50, 675, 'Oceanic Trading Co.'], [50, 660, '12 Harbour Road'],
  [50, 630, 'Consignee:'], [50, 615, 'Atlas Imports Ltd'],
  [50, 585, 'Port of Loading:'], [300, 585, 'Port of Discharge:'],
  [50, 570, 'Hong Kong'], [300, 570, 'Mombasa'],
  [50, 520, 'CSQU3054383'], [180, 520, 'SL-100200'], [280, 520, '10 Cartons'], [380, 520, '5,000 KG'],
  [50, 490, 'Gross Weight: 5,000 KG'],
]);

// A blank page the size of a large poster: it has no text layer, so it goes through OCR, which takes seconds.
// Used where a test needs a document that is still being read a moment after upload.
const SLOW = makePdf([], '[0 0 1900 1900]');

module.exports = { makePdf, BILL, SLOW };
