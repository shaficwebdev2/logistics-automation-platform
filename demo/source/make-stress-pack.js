'use strict';
// Builds demo/stress/: the three fictional demo documents degraded the way real phones and scanners
// degrade paper (skew, sideways photos, a rotation flag, WhatsApp-style compression, perspective,
// shadow, noise, faded print), plus manifest.json with the correct answers. DEVELOPMENT ONLY: it needs
// ImageMagick ("convert") and poppler; the app itself does not.
//
//   node demo/source/make-stress-pack.js demo/stress
//   node eval/stress.js demo/stress
//
// Everything here is synthetic. It shows how the reader copes with each KIND of damage; it does not
// predict accuracy on your client's real paper.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const out = path.resolve(process.argv[2] || path.join(root, 'demo', 'stress'));
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-'));

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
const size = (file) => run('identify', ['-format', '%w %h', file + '[0]']).toString().trim().split(' ').map(Number);

// Correct answers. mode "text": the normalised text must contain the expected text. mode "num": the number must equal it.
const T = (key, expected, mode = 'text') => ({ key, expected, mode });
const CONTAINERS = [
  T('container.1.number', 'CSQU3054383'), T('container.2.number', 'MSKU3881107'),
];
const DOCS = {
  bl: {
    source: '1-bill-of-lading-clean.pdf', type: 'bill_of_lading',
    truth: [
      T('bl_number', 'LSOL2026MBA04517'), T('booking', 'BKG88213047'), T('shipper', 'Kampala Coffee Exporters Ltd'),
      T('consignee', 'Hamburg Roasting GmbH'), T('notify_party', 'Nordic Freight Agents'), T('vessel', 'MV LAKE VICTORIA'),
      T('voyage', '026E'), T('port_of_loading', 'Mombasa'), T('port_of_discharge', 'Hamburg'), T('place_of_receipt', 'Kampala ICD'),
      T('place_of_delivery', 'Hamburg'), T('date_of_issue', '2026-03-12'), T('shipped_on_board', '2026-03-14'),
      T('carrier', 'Lakeshore Ocean Lines'), T('gross_weight', 38400, 'num'), ...CONTAINERS,
      T('container.1.seal', 'SL-100200'), T('container.1.packages', 320, 'num'), T('container.1.gross_weight', 19200, 'num'),
      T('container.2.seal', 'SL-100201'), T('container.2.packages', 320, 'num'), T('container.2.gross_weight', 19200, 'num'),
    ],
  },
  invoice: {
    source: '3-commercial-invoice.pdf', type: 'invoice',
    truth: [T('invoice_number', 'INV-2026-0412'), T('invoice_date', '2026-03-10'), T('seller', 'Kampala Coffee Exporters Ltd'), T('buyer', 'Hamburg Roasting GmbH'), T('total', 198400, 'num')],
  },
  packing: {
    source: '4-packing-list.pdf', type: 'packing_list',
    truth: [
      T('pl_number', 'PL-2026-0412'), T('shipper', 'Kampala Coffee Exporters Ltd'), T('consignee', 'Hamburg Roasting GmbH'),
      T('total_packages', 640, 'num'), T('gross_weight', 38912, 'num'), T('net_weight', 38400, 'num'), ...CONTAINERS,
      T('container.1.packages', 320, 'num'), T('container.1.gross_weight', 19456, 'num'),
      T('container.2.packages', 320, 'num'), T('container.2.gross_weight', 19456, 'num'),
    ],
  },
};

// A camera that holds the phone sideways stores the pixels sideways and adds a note saying how to turn them
// upright. This writes that note (EXIF Orientation) into a JPEG, so no EXIF tool is needed.
function withExifOrientation(jpeg, orientation) {
  const tiff = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const header = Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]);
  // drop any APP1 the converter wrote, then insert ours right after the start-of-image marker
  let at = 2;
  while (jpeg[at] === 0xff && jpeg[at + 1] === 0xe1) at += 2 + jpeg.readUInt16BE(at + 2);
  return Buffer.concat([jpeg.subarray(0, 2), header, body, jpeg.subarray(at)]);
}

const VARIANTS = {
  clean150: { ext: 'png', note: 'a clean scan at 150 dpi', make: (b, o) => ['convert', [b, o]] },
  skew3: { ext: 'png', note: 'scanned 3 degrees crooked', make: (b, o) => ['convert', [b, '-background', 'white', '-rotate', '3', o]] },
  skew6: { ext: 'png', note: 'scanned 6 degrees crooked', make: (b, o) => ['convert', [b, '-background', 'white', '-rotate', '6', o]] },
  rot90: { ext: 'png', note: 'sideways (turned 90 degrees, no flag)', make: (b, o) => ['convert', [b, '-rotate', '90', o]] },
  rot180: { ext: 'png', note: 'upside down', make: (b, o) => ['convert', [b, '-rotate', '180', o]] },
  exif6: { ext: 'jpg', note: 'phone photo: pixels sideways, rotation flag set', make: (b, o) => ['convert', [b, '-rotate', '270', '-quality', '88', o]], after: (f) => fs.writeFileSync(f, withExifOrientation(fs.readFileSync(f), 6)) },
  whatsapp: { ext: 'jpg', note: 'WhatsApp-style: 1100 px wide, heavy compression', make: (b, o) => ['convert', [b, '-resize', '1100x', '-quality', '35', o]] },
  phone: {
    ext: 'jpg', note: 'phone photo: slight perspective, shadow, noise, blur',
    make: (b, o) => {
      const w = 1600; const [bw, bh] = size(b); const h = Math.round((w * bh) / bw);
      const p = `0,0 28,20  ${w},0 ${w - 14},8  ${w},${h} ${w - 34},${h - 22}  0,${h} 9,${h - 12}`;
      return ['convert', [b, '-resize', `${w}x`, '-virtual-pixel', 'background', '-background', '#cfc8b8', '-distort', 'Perspective', p,
        '(', '-size', `${w}x${h}`, 'gradient:white-gray65', ')', '-compose', 'multiply', '-composite', '+noise', 'Gaussian', '-attenuate', '0.25', '-blur', '0x0.7', '-quality', '55', o]];
    },
  },
  faded: { ext: 'jpg', note: 'faded print, soft focus', make: (b, o) => ['convert', [b, '-level', '35%,80%', '-blur', '0x1.0', '-quality', '70', o]] },
};

const manifest = [];
try {
  for (const [docKey, doc] of Object.entries(DOCS)) {
    const prefix = path.join(work, docKey);
    run('pdftoppm', ['-r', '150', '-png', '-f', '1', '-l', '1', path.join(root, 'demo', 'documents', doc.source), prefix]);
    const base = fs.readdirSync(work).filter((n) => n.startsWith(`${docKey}-`)).map((n) => path.join(work, n))[0];
    for (const [variant, spec] of Object.entries(VARIANTS)) {
      const file = `${docKey}-${variant}.${spec.ext}`;
      const [cmd, args] = spec.make(base, path.join(out, file));
      run(cmd, args);
      if (spec.after) spec.after(path.join(out, file));
      manifest.push({ file, doc: docKey, variant, note: spec.note, type: doc.type, truth: doc.truth });
    }
  }
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  console.log(`${manifest.length} files written to ${out}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
