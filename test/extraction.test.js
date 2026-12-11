'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractFromPages } = require('../src/pipeline');
const { classify } = require('../src/classify');

// Lays text out on a fake page: each row is a list of { x, text } pieces, rows 20 units apart.
// Words are 6 units per character wide and 10 tall, so gaps between pieces become column breaks.
function page(rows, conf = 100) {
  const words = [];
  rows.forEach((row, rowIndex) => {
    for (const piece of row) {
      let x = piece.x;
      for (const text of piece.text.split(' ')) {
        words.push({ text, x0: x, y0: 100 + rowIndex * 20, x1: x + text.length * 6, y1: 110 + rowIndex * 20, conf: piece.conf ?? conf });
        x += text.length * 6 + 6;
      }
    }
  });
  return { index: 1, width: 600, height: 800, words };
}
const at = (x, text, conf) => ({ x, text, conf });
const field = (result, key) => result.fields.find((f) => f.key === key);

test('a "Label: value" on one line is read as the value', () => {
  const result = extractFromPages([page([[at(50, 'B/L Number: MAEU 2026 HKG 04517')]])], 'bill_of_lading');
  assert.equal(field(result, 'bl_number').display, 'MAEU 2026 HKG 04517');
  assert.equal(field(result, 'bl_number').status, 'confirm');
});

test('a party block under its label stops at the next printed label', () => {
  const result = extractFromPages([page([
    [at(50, 'Shipper:')], [at(50, 'Oceanic Trading Co.')], [at(50, '12 Harbour Road')], [at(50, 'Consignee:')], [at(50, 'Atlas Imports Ltd')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'shipper').display, 'Oceanic Trading Co.\n12 Harbour Road');
  assert.equal(field(result, 'consignee').display, 'Atlas Imports Ltd');
});

test('two columns on one line keep their own values', () => {
  const result = extractFromPages([page([
    [at(50, 'Port of Loading:'), at(300, 'Port of Discharge:')],
    [at(50, 'Hong Kong'), at(300, 'Rotterdam')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'port_of_loading').display, 'Hong Kong');
  assert.equal(field(result, 'port_of_discharge').display, 'Rotterdam');
});

test('small print printed under a label is skipped, not read as the value', () => {
  const result = extractFromPages([page([
    [at(50, 'Consignee')], [at(50, '(not negotiable unless consigned to order)')], [at(50, 'MAGIC KEY LTD')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'consignee').display, 'MAGIC KEY LTD');
});

test('"CARRIER CODE (SCAC)" is not mistaken for the Carrier label', () => {
  const result = extractFromPages([page([[at(50, 'CARRIER CODE (SCAC')], [at(300, 'CONT')]])], 'bill_of_lading');
  assert.equal(field(result, 'carrier').status, 'empty');
});

test('a very short value is flagged instead of passing silently', () => {
  // Fewer than 4 letters is too short to trust as a name (a real "MSC" is flagged too: a person confirms it).
  const result = extractFromPages([page([[at(50, 'Carrier: AB')]])], 'bill_of_lading');
  assert.equal(field(result, 'carrier').status, 'review');
  assert.match(field(result, 'carrier').reasons[0], /short/i);
});

test('a missing required field is reported missing', () => {
  const result = extractFromPages([page([[at(50, 'Vessel Name: MAERSK EDMONTON')]])], 'bill_of_lading');
  assert.equal(field(result, 'bl_number').status, 'missing');
  assert.equal(result.lane, 'deep');
});

test('vessel and voyage printed together are split', () => {
  const result = extractFromPages([page([[at(50, 'Vessel / Voyage')], [at(50, 'RIO DE LA PLATA - 3208')]])], 'bill_of_lading');
  assert.equal(field(result, 'vessel').display, 'RIO DE LA PLATA');
  assert.equal(field(result, 'voyage').display, '3208');
});

test('dates: clear dates are verified, day/month swaps are flagged', () => {
  const clear = extractFromPages([page([[at(50, 'Date of Issue: February 12, 2026')]])], 'bill_of_lading');
  assert.equal(field(clear, 'date_of_issue').status, 'verified');
  assert.equal(field(clear, 'date_of_issue').value, '2026-02-12');
  const unclear = extractFromPages([page([[at(50, 'Date of Issue: 03/04/2026')]])], 'bill_of_lading');
  assert.equal(field(unclear, 'date_of_issue').status, 'review');
});

test('containers: a correct check digit is verified, a wrong one is flagged with the expected digit', () => {
  const good = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, 'SL-100200'), at(320, '10 Cartons'), at(420, '5,000 KG')]])], 'bill_of_lading');
  assert.equal(field(good, 'container.1.number').status, 'verified');
  assert.equal(field(good, 'container.1.seal').display, 'SL-100200');
  assert.equal(field(good, 'container.1.packages').value, 10);
  assert.equal(field(good, 'container.1.gross_weight').value, 5000);

  const bad = extractFromPages([page([[at(50, 'CSQU3054384')]])], 'bill_of_lading');
  assert.equal(field(bad, 'container.1.number').status, 'review');
  assert.match(field(bad, 'container.1.number').reasons[0], /expected 3/);
});

test('containers: an OCR misread is repaired only when the check digit then passes', () => {
  const repaired = extractFromPages([page([[at(50, 'CSQU3O54383')]])], 'bill_of_lading');
  const number = field(repaired, 'container.1.number');
  assert.equal(number.value, 'CSQU3054383');
  assert.equal(number.status, 'confirm');
  assert.match(number.reasons[0], /misread/);

  const hopeless = extractFromPages([page([[at(50, 'CSQU3O54389')]])], 'bill_of_lading');
  assert.equal(field(hopeless, 'container.1.number').status, 'review');
});

test('a labeled seal with no matching container raises a warning', () => {
  const result = extractFromPages([page([[at(50, 'SEAL: SL999999')]])], 'bill_of_lading');
  const warning = result.fields.find((f) => f.label === 'Container check');
  assert.ok(warning);
  assert.equal(warning.status, 'review');
  assert.match(warning.reasons[0], /SL999999/);
});

test('weights: container weights must add up to a separately printed total', () => {
  const rows = (total) => [
    [at(50, 'CSQU3054383'), at(200, '10,000 KG')],
    [at(50, 'TGHU1234560'), at(200, '5,000 KG')],
    [at(50, `Gross Weight: ${total}`)],
  ];
  const matching = extractFromPages([page(rows('15,000 KG'))], 'bill_of_lading');
  assert.equal(field(matching, 'gross_weight').status, 'verified');
  const mismatch = extractFromPages([page(rows('16,000 KG'))], 'bill_of_lading');
  assert.equal(field(mismatch, 'gross_weight').status, 'review');
  assert.match(field(mismatch, 'gross_weight').reasons[0], /15000 kg/);
});

test('weights: a sum below the printed total says a container row may be missing; a sum above does not', () => {
  const rows = (total, second) => [
    [at(50, 'CSQU3054383'), at(200, '10,000 KG')],
    ...(second ? [[at(50, 'TGHU1234560'), at(200, '5,000 KG')]] : []),
    [at(50, `Gross Weight: ${total}`)],
  ];
  const oneRowLost = extractFromPages([page(rows('15,000 KG', false))], 'bill_of_lading');
  assert.match(field(oneRowLost, 'gross_weight').reasons[0], /may have been missed/);
  assert.match(field(oneRowLost, 'container.1.gross_weight').reasons[0], /may have been missed/);
  const tooMuch = extractFromPages([page(rows('12,000 KG', true))], 'bill_of_lading');
  assert.equal(field(tooMuch, 'gross_weight').status, 'review');
  assert.doesNotMatch(field(tooMuch, 'gross_weight').reasons[0], /missed/);
});

test('weights: an unclear value or unit is flagged', () => {
  const result = extractFromPages([page([[at(50, 'Gross Weight: 24.200 KG')]])], 'bill_of_lading');
  assert.equal(field(result, 'gross_weight').status, 'review');
  const tons = extractFromPages([page([[at(50, 'Gross Weight: 5 TONS')]])], 'bill_of_lading');
  assert.equal(field(tons, 'gross_weight').status, 'review');
});

test('low OCR confidence sends a field to review', () => {
  const result = extractFromPages([page([[at(50, 'B/L Number: MAEU2026HKG04517', 50)]])], 'bill_of_lading');
  assert.equal(field(result, 'bl_number').status, 'review');
  assert.match(field(result, 'bl_number').reasons[0], /Low OCR confidence/);
});

test('an invoice total is never passed as fast-lane until line items are checked', () => {
  const result = extractFromPages([page([
    [at(50, 'Invoice No: INV-2026-0042')], [at(50, 'Invoice Date: 15 April 2026')], [at(50, 'Total Amount Due: EUR 1,250.00')],
  ])], 'invoice');
  assert.equal(field(result, 'invoice_number').display, 'INV-2026-0042');
  assert.equal(field(result, 'invoice_date').status, 'verified');
  assert.equal(field(result, 'total').value, 1250);
  assert.equal(field(result, 'total').status, 'review');
  assert.equal(result.lane, 'deep');
});

test('a document type that is not recognised goes to a person', () => {
  const result = extractFromPages([page([[at(50, 'hello')]])], 'unknown');
  assert.equal(result.lane, 'deep');
  assert.equal(result.fields.length, 0);
});

test('classification uses the title near the top of the first page', () => {
  assert.equal(classify([page([[at(50, 'BILL OF LADING')], [at(50, 'Shipper: X')], [at(50, 'Consignee: Y')]])]).type, 'bill_of_lading');
  assert.equal(classify([page([[at(50, 'COMMERCIAL INVOICE')], [at(50, 'Invoice No: 1')], [at(50, 'Bill To: Z')]])]).type, 'invoice');
  assert.equal(classify([page([[at(50, 'random words')]])]).type, 'unknown');
});

test('vessel and voyage separated by a table border mark are split', () => {
  const result = extractFromPages([page([[at(50, 'Vessel / Voyage')], [at(50, 'MERIDIAN LABREA | 124N')]])], 'bill_of_lading');
  assert.equal(field(result, 'vessel').display, 'MERIDIAN LABREA');
  assert.equal(field(result, 'voyage').display, '124N');
});

test('a border mark left inside a value sends it to review', () => {
  const result = extractFromPages([page([[at(50, 'Carrier: Maersk Line | Mombasa')]])], 'bill_of_lading');
  assert.equal(field(result, 'carrier').status, 'review');
});

test('a package count printed twice side by side is flagged, not read as one big number', () => {
  const result = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, '477 477 CARTONS')]])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.packages').status, 'review');
  assert.equal(field(result, 'container.1.packages').value, 477); // suggested, but still needs a person
  assert.match(field(result, 'container.1.packages').reasons[0], /twice/);
});

// ---- label variants, notes and table layouts seen on real bill-of-lading forms ----

test('a note after a date label is skipped and the date under it is read', () => {
  const result = extractFromPages([page([[at(50, 'Shipped on Board Date (Local Time)')], [at(50, '2026-03-13')]])], 'bill_of_lading');
  assert.equal(field(result, 'shipped_on_board').value, '2026-03-13');
  assert.equal(field(result, 'shipped_on_board').status, 'verified');
});

test('small print right after "Consignee:" is not taken as the consignee', () => {
  const result = extractFromPages([page([[at(50, 'CONSIGNEE: This B/L is not negotiable unless marked "To Order"')], [at(50, 'MAGIC KEY LTD')]])], 'bill_of_lading');
  assert.equal(field(result, 'consignee').display, 'MAGIC KEY LTD');
});

test('in a box layout the text to the right belongs to the next column, not to this label', () => {
  const result = extractFromPages([page([[at(50, 'PORT OF DISCHARGE'), at(300, 'UNRELATED NEIGHBOUR')], [at(50, 'NHAVA SHEVA')]])], 'bill_of_lading');
  assert.equal(field(result, 'port_of_discharge').display, 'NHAVA SHEVA');
});

test('"NOTIFY PARTIES :" with a wrapped note reads the party underneath', () => {
  const result = extractFromPages([page([
    [at(50, 'NOTIFY PARTIES : (No responsibility shall attach to Carrier')], [at(50, 'Clause 20)')], [at(50, 'EMERALD RELOCATIONS')], [at(50, '12 Sixth Street')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'notify_party').display, 'EMERALD RELOCATIONS\n12 Sixth Street');
});

test('"VESSEL AND VOYAGE NO (see Clause 8 & 9)" gives vessel and voyage', () => {
  const result = extractFromPages([page([[at(50, 'VESSEL AND VOYAGE NO (see Clause 8 & 9)')], [at(50, 'RIO DE LA PLATA - 3208')]])], 'bill_of_lading');
  assert.equal(field(result, 'vessel').display, 'RIO DE LA PLATA');
  assert.equal(field(result, 'voyage').display, '3208');
});

test('the carrier is read from the signature line, without "as Carrier"', () => {
  const result = extractFromPages([page([[at(50, 'Signed for and on behalf of the Carrier, Maersk Line A/S - As Carrier')]])], 'bill_of_lading');
  assert.equal(field(result, 'carrier').display, 'Maersk Line A/S');
});

test('a B/L number with no readable label is picked by shape but always flagged', () => {
  const one = extractFromPages([page([[at(50, '“wes')], [at(300, 'BL328420653')], [at(50, '1. SHIPPER')]])], 'bill_of_lading');
  assert.equal(field(one, 'bl_number').display, 'BL328420653');
  assert.equal(field(one, 'bl_number').status, 'review');
  assert.match(field(one, 'bl_number').reasons[0], /shape/);
  const two = extractFromPages([page([[at(50, 'BL328420653')], [at(300, 'HL12345678901')]])], 'bill_of_lading');
  assert.equal(field(two, 'bl_number').status, 'missing');
  const booking = extractFromPages([page([[at(50, 'BKG83420653')]])], 'bill_of_lading');
  assert.equal(field(booking, 'bl_number').status, 'missing');
});

test('a value that a note may have cut short is flagged', () => {
  const result = extractFromPages([page([[at(50, 'PLACE OF RECEIPT:')], [at(50, '8 OBERON CLOSE, WARWICK, GREAT')], [at(50, '(Combined Transport ONLY - see Clause 1')]])], 'bill_of_lading');
  assert.equal(field(result, 'place_of_receipt').status, 'review');
  assert.match(field(result, 'place_of_receipt').reasons[0], /continue/);
});

test('a seal printed under "Seal Number:" is read, and the label word is never the seal', () => {
  const below = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, '465 Package(s)')], [at(50, 'Seal Number:')], [at(50, 'MLGB2683941')]])], 'bill_of_lading');
  assert.equal(field(below, 'container.1.seal').display, 'MLGB2683941');
  const none = extractFromPages([page([[at(50, 'CSQU3054383')], [at(50, 'Seal Number:')]])], 'bill_of_lading');
  assert.equal(field(none, 'container.1.seal').status, 'empty');
});

test('packages can be written as "DRUMS 160", but "BAGS 50 KG" is a weight, not a count', () => {
  const drums = extractFromPages([page([[at(50, 'CSQU3054383 CONTAINER DRUMS 160')]])], 'bill_of_lading');
  assert.equal(field(drums, 'container.1.packages').value, 160);
  const bags = extractFromPages([page([[at(50, 'CSQU3054383 BAGS 50 KG')]])], 'bill_of_lading');
  assert.equal(field(bags, 'container.1.packages').status, 'empty');
  assert.equal(field(bags, 'container.1.gross_weight').value, 50);
});

test('a weight whose digit OCR printed as "@" is read but always flagged', () => {
  const result = extractFromPages([page([[at(50, 'CSQU3054383'), at(300, '1901@ KGS')]])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.gross_weight').value, 19010);
  assert.equal(field(result, 'container.1.gross_weight').status, 'review');
  assert.match(field(result, 'container.1.gross_weight').reasons[0], /misread/);
});

test('table cells printed a line off their container row are paired in order and flagged', () => {
  const result = extractFromPages([page([
    [at(50, '14. Marks'), at(200, '15. No. Pkgs'), at(400, '17. Gross Wt')],
    [at(400, '(kg)')],
    [at(50, 'CSQU3054383'), at(200, '510'), at(400, '5,268')],
    [at(200, '114'), at(400, '23,048')],
    [at(50, 'TGHU1234560')],
    [at(200, '311'), at(400, '8,248')],
    [at(50, 'MSKU0000010')],
  ])], 'bill_of_lading');
  const pkg = (n) => field(result, `container.${n}.packages`);
  const kg = (n) => field(result, `container.${n}.gross_weight`);
  assert.deepEqual([pkg(1).value, pkg(2).value, pkg(3).value], [510, 114, 311]);
  assert.deepEqual([kg(1).value, kg(2).value, kg(3).value], [5268, 23048, 8248]);
  assert.equal(pkg(1).status, 'confirm');       // on its own row
  assert.equal(pkg(2).status, 'review');        // paired by order
  assert.match(kg(2).reasons[0], /by order/);
});

test('cells are not paired when their count does not match the containers', () => {
  const result = extractFromPages([page([
    [at(50, 'Marks'), at(200, 'No. Pkgs')],
    [at(50, 'CSQU3054383')],
    [at(200, '114')], [at(200, '311')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.packages').status, 'empty');
});

test('weights printed on the line before their container are paired by order and flagged', () => {
  const result = extractFromPages([page([
    [at(50, 'CSQU3054383 CONTAINER CARTONS 133'), at(400, '19010 KGS')],
    [at(50, 'SEAL: SL415771'), at(400, '11481 KGS')],
    [at(50, 'TGHU1234560 CONTAINER CARTONS 478')],
    [at(50, 'SEAL: SL864399')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.gross_weight').value, 19010);
  assert.equal(field(result, 'container.1.gross_weight').status, 'confirm');
  assert.equal(field(result, 'container.2.gross_weight').value, 11481);
  assert.equal(field(result, 'container.2.gross_weight').status, 'review');
  assert.equal(field(result, 'container.2.seal').display, 'SL864399');
});

test('one shaky word is enough to flag a field, even when the average is high', () => {
  const rows = [[at(50, 'Shipper:')], [at(50, 'TechCorp', 96), at(110, 'P', 62), at(125, 'Inc', 95)]];
  const words = page(rows).words; // the helper applies one confidence per piece, so set the shaky word directly
  const shaky = { index: 1, width: 600, height: 800, words: words.map((w) => (w.text === 'P' ? { ...w, conf: 62 } : w)) };
  const result = extractFromPages([shaky], 'bill_of_lading');
  assert.equal(field(result, 'shipper').status, 'review');
  assert.match(field(result, 'shipper').reasons[0], /low confidence/);
});

// ---- label variants and notes ----

test('a note in brackets after a label is not the value; the value is on the line below', () => {
  const result = extractFromPages([page([[at(50, 'Shipped on Board Date (Local Time)')], [at(50, '2026-03-13')]])], 'bill_of_lading');
  assert.equal(field(result, 'shipped_on_board').value, '2026-03-13');
  assert.equal(field(result, 'shipped_on_board').status, 'verified');
});

test('"Consignee:" followed by small print takes the name from the lines below', () => {
  const result = extractFromPages([page([
    [at(50, 'CONSIGNEE: This B/L is not negotiable unless marked "To Order"')], [at(50, 'MAGIC KEY LTD')], [at(50, '12 Street')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'consignee').display, 'MAGIC KEY LTD\n12 Street');
});

test('in a box layout the neighbouring column is not read as the value', () => {
  const result = extractFromPages([page([
    [at(50, 'PORT OF DISCHARGE'), at(300, 'PLACE OF DELIVERY : (Combined Transport ONLY')],
    [at(50, 'NHAVA SHEVA')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'port_of_discharge').display, 'NHAVA SHEVA');
  assert.equal(field(result, 'place_of_delivery').status, 'empty');
});

test('"Notify Parties" and "Vessel and Voyage No" label variants are understood', () => {
  const notify = extractFromPages([page([
    [at(50, 'NOTIFY PARTIES : (No responsibility shall attach')], [at(50, 'Clause 20)')], [at(50, 'EMERALD RELOCATIONS')], [at(50, '12 Sixth Street')],
  ])], 'bill_of_lading');
  assert.equal(field(notify, 'notify_party').display, 'EMERALD RELOCATIONS\n12 Sixth Street');
  const vessel = extractFromPages([page([[at(50, 'VESSEL AND VOYAGE NO (see Clause 8 & 9)')], [at(50, 'RIO DE LA PLATA - 3208')]])], 'bill_of_lading');
  assert.equal(field(vessel, 'vessel').display, 'RIO DE LA PLATA');
  assert.equal(field(vessel, 'voyage').display, '3208');
});

test('the carrier is read from the signature block and a trailing "as Carrier" is removed', () => {
  const result = extractFromPages([page([[at(50, 'Signed for and on behalf of the Carrier, Maersk Line A/S - as Carrier')]])], 'bill_of_lading');
  assert.equal(field(result, 'carrier').display, 'Maersk Line A/S');
});

test('a B/L number with an unreadable label is picked by its shape but always sent for review', () => {
  const result = extractFromPages([page([
    [at(50, 'COMBINED TRANSPORT BILL OF LADING')], [at(50, '"wes')], [at(300, 'BL328420653')], [at(50, '1. SHIPPER / EXPORTER')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'bl_number').display, 'BL328420653');
  assert.equal(field(result, 'bl_number').status, 'review');
  assert.match(field(result, 'bl_number').reasons[0], /picked by its shape/);
});

test('two different codes near the top are too ambiguous to pick by shape', () => {
  const result = extractFromPages([page([[at(50, 'BL328420653')], [at(50, 'AB123456789')]])], 'bill_of_lading');
  assert.equal(field(result, 'bl_number').status, 'missing');
});

test('a value that a note cuts off is flagged as possibly incomplete', () => {
  const result = extractFromPages([page([
    [at(50, 'PLACE OF RECEIPT: (Combined Transport ONLY - see Clause 1 &')], [at(50, '8 OBERON CLOSE, WARWICK, GREAT')], [at(50, '(Combined Transport ONLY note')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'place_of_receipt').status, 'review');
  assert.match(field(result, 'place_of_receipt').reasons[0], /may continue/);
});

// ---- container tables ----

test('a seal printed under a "Seal Number:" label is found', () => {
  const result = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, '5,000 KG')], [at(50, 'Seal Number:')], [at(50, 'MLGB2683941')]])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.seal').display, 'MLGB2683941');
});

test('packages written as "DRUMS 160" are read, but "BAGS 50 KG" is a weight, not a count', () => {
  const drums = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, 'CONTAINER DRUMS 160')]])], 'bill_of_lading');
  assert.equal(field(drums, 'container.1.packages').value, 160);
  const bags = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, 'BAGS 50 KG')]])], 'bill_of_lading');
  assert.equal(field(bags, 'container.1.packages').status, 'empty');
  assert.equal(field(bags, 'container.1.gross_weight').value, 50);
});

test('a weight whose zero was read as "@" is repaired but sent for review', () => {
  const result = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, '1901@ KGS')]])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.gross_weight').value, 19010);
  assert.equal(field(result, 'container.1.gross_weight').status, 'review');
  assert.match(field(result, 'container.1.gross_weight').reasons[0], /misread/);
});

test('numbers in the packages and weight columns are read, with the unit taken from the header', () => {
  const result = extractFromPages([page([
    [at(50, 'Container No'), at(250, 'No. Pkgs'), at(400, 'Gross Wt')], [at(405, '(kg)')],
    [at(50, 'CSQU3054383'), at(250, '510'), at(400, '5,268')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.packages').value, 510);
  assert.equal(field(result, 'container.1.gross_weight').value, 5268);
  assert.equal(field(result, 'container.1.gross_weight').status, 'confirm');
  assert.match(field(result, 'container.1.gross_weight').reasons[0], /column header/);
});

test('weights printed on the lines between container rows are paired by order, and flagged', () => {
  const result = extractFromPages([page([
    [at(50, 'CSQU3054383'), at(200, 'CARTONS')], [at(300, '10,000 KGS')],
    [at(50, 'TGHU1234560')], [at(300, '5,000 KGS')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.gross_weight').value, 10000);
  assert.equal(field(result, 'container.2.gross_weight').value, 5000);
  assert.equal(field(result, 'container.1.gross_weight').status, 'review');
  assert.match(field(result, 'container.1.gross_weight').reasons[0], /by order/);
});

test('weights are not paired by order when the counts do not match', () => {
  const result = extractFromPages([page([
    [at(50, 'CSQU3054383')], [at(300, '10,000 KGS')], [at(300, '4,000 KGS')], [at(300, '2,000 KGS')],
    [at(50, 'TGHU1234560')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'container.1.gross_weight').status, 'empty');
  assert.equal(field(result, 'container.2.gross_weight').status, 'empty');
});

test('a container-like code with an invalid fourth letter is reported, not skipped', () => {
  const result = extractFromPages([page([[at(50, 'MRDN4455667'), at(200, '10,000 KG')]])], 'bill_of_lading');
  const warning = result.fields.find((f) => f.label === 'Container check');
  assert.ok(warning);
  assert.equal(warning.status, 'review');
  assert.match(warning.reasons[0], /MRDN4455667.*fourth letter/);
  assert.equal(result.lane, 'deep');
});

test('a valid container is not also reported as an invalid one', () => {
  const result = extractFromPages([page([[at(50, 'CSQU3054383')]])], 'bill_of_lading');
  assert.equal(result.fields.some((f) => f.label === 'Container check'), false);
});

// ---- classification of documents we do not read ----

const { mixedTypes } = require('../src/classify');
const hintOf = (rows) => classify([page(rows)]);

test('cargo manifests, delivery orders and air waybills are named, not forced into a supported type', () => {
  const manifest = hintOf([[at(50, 'OUTWARD FOREIGN CARGO MANIFEST')], [at(50, 'Bill of lading Consignee Port of Loading Port of Discharge Shipper vessel container B/L')]]);
  assert.equal(manifest.type, 'unknown');
  assert.equal(manifest.hint, 'cargo_manifest');
  assert.equal(hintOf([[at(50, 'DELIVERY ORDER')], [at(50, 'Consignee container vessel')]]).hint, 'delivery_order');
  assert.equal(hintOf([[at(50, 'MASTER AWB No.')], [at(50, 'AIR WAYBILL')]]).hint, 'air_waybill');
});

test('a bill of lading that mentions a delivery order keeps its own title', () => {
  const result = hintOf([[at(50, 'BILL OF LADING')], [at(50, 'Delivery order will be issued. Shipper: X Consignee: Y Port of Loading: Z')]]);
  assert.equal(result.type, 'bill_of_lading');
});

test('an unsupported type is explained in the lane reasons and has no fields', () => {
  const pages = [page([[at(50, 'OUTWARD FOREIGN CARGO MANIFEST')]])];
  const result = extractFromPages(pages, 'unknown', classify(pages));
  assert.equal(result.fields.length, 0);
  assert.match(result.laneReasons[0], /looks like a cargo manifest/);
});

test('a file holding two kinds of document is noticed', () => {
  const body = (title, extra) => page([[at(50, title)], [at(50, extra)], [at(50, 'a b c d e f g h i j k l m n o p q r s t u v w x y z')]]);
  const types = mixedTypes([
    body('BILL OF LADING', 'Shipper Consignee Port of Loading Port of Discharge vessel container B/L'),
    body('COMMERCIAL INVOICE', 'Invoice No Bill To Unit Price Amount Due total vat'),
  ]);
  assert.deepEqual(types.sort(), ['bill_of_lading', 'invoice']);
  assert.deepEqual(mixedTypes([body('BILL OF LADING', 'Shipper Consignee Port of Loading Port of Discharge vessel container B/L')]), ['bill_of_lading']);
});

// ---- v0.5.1: found by running real-looking documents in a browser ----
// Each test below pins down one defect that the earlier tests did not catch.

test('a boxed "Invoice No" / "Invoice Date" label with no colon reads the value printed under it', () => {
  const result = extractFromPages([page([
    [at(50, 'INVOICE NO'), at(330, 'INVOICE DATE')],
    [at(50, 'INV-2026-0412'), at(330, '10 March 2026')],
  ])], 'invoice');
  assert.equal(field(result, 'invoice_number').display, 'INV-2026-0412');
  assert.equal(field(result, 'invoice_date').display, '2026-03-10');
  assert.equal(field(result, 'invoice_date').status, 'verified');
});

test('a bare "Date" column heading is still not taken for the invoice date', () => {
  const result = extractFromPages([page([[at(50, 'Date')], [at(50, '10 March 2026')]])], 'invoice');
  assert.equal(field(result, 'invoice_date').status, 'missing');
});

test('a seal ending in digits does not swallow a three-digit package count', () => {
  const result = extractFromPages([page([
    [at(50, 'CSQU3054383'), at(180, 'SL-100200'), at(280, '320 Bags'), at(380, '5,000 KG')],
  ])], 'bill_of_lading');
  const packages = field(result, 'container.1.packages');
  assert.equal(packages.value, 320);
  assert.equal(packages.display, '320 bags');
  assert.equal(packages.status, 'confirm');
});

test('a party block stops at the table heading printed under its box', () => {
  const result = extractFromPages([page([
    [at(50, 'Shipper:')], [at(50, 'Oceanic Trading Co.')],
    [at(50, 'Container'), at(200, 'Packages')],
    [at(50, 'CSQU3054383'), at(200, '320 Bags')],
  ])], 'packing_list');
  assert.equal(field(result, 'shipper').display, 'Oceanic Trading Co.');
});

test('a company name that starts with "Container" is not cut short', () => {
  const result = extractFromPages([page([
    [at(50, 'Consignee:')], [at(50, 'Container Freight Services Ltd')], [at(50, 'Plot 5 Mt Elgon Road')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'consignee').display, 'Container Freight Services Ltd\nPlot 5 Mt Elgon Road');
  assert.equal(field(result, 'consignee').status, 'confirm');
});

test('a party block that still picked up cargo-table figures is sent to a person', () => {
  const result = extractFromPages([page([[at(50, 'Shipper:')], [at(50, 'Oceanic Trading Co.')], [at(50, '19,200 KG')]])], 'bill_of_lading');
  assert.equal(field(result, 'shipper').status, 'review');
  assert.match(field(result, 'shipper').reasons[0], /neighbouring table|table below/);
});

test('a weight under a table column heading is flagged, not trusted as the document total', () => {
  const result = extractFromPages([page([[at(50, 'Gross Weight')], [at(50, '19,200 KG')], [at(50, '19,200 KG')]])], 'bill_of_lading');
  assert.equal(field(result, 'gross_weight').status, 'review');
  assert.match(field(result, 'gross_weight').reasons[0], /table column/);
});

test('a labelled total wins over the first cell of a weight column, and the container weights then add up to it', () => {
  const result = extractFromPages([page([
    [at(50, 'Container No'), at(180, 'Gross Weight'), at(320, 'TOTAL GROSS WEIGHT')],
    [at(50, 'CSQU3054383'), at(180, '19,200 KG'), at(320, '38,400 KG')],
    [at(50, 'MSKU3881107'), at(180, '19,200 KG')],
  ])], 'bill_of_lading');
  assert.equal(field(result, 'gross_weight').value, 38400);
  assert.equal(field(result, 'gross_weight').status, 'verified'); // 19,200 + 19,200 = 38,400
});

test('a packing-list row with net and gross weights uses the gross column', () => {
  const result = extractFromPages([page([
    [at(50, 'Container'), at(200, 'Net Weight'), at(320, 'Gross Weight')],
    [at(50, 'CSQU3054383'), at(200, '19,200 KG'), at(320, '19,456 KG')],
    [at(50, 'MSKU3881107'), at(200, '19,200 KG'), at(320, '19,456 KG')],
  ])], 'packing_list');
  assert.equal(field(result, 'container.1.gross_weight').value, 19456);
  assert.equal(field(result, 'container.2.gross_weight').value, 19456);
  assert.equal(field(result, 'container.1.gross_weight').status, 'confirm');
});

test('a row with two weights and no column to tell them apart is flagged', () => {
  const result = extractFromPages([page([[at(50, 'CSQU3054383'), at(200, '19,200 KG'), at(320, '19,456 KG')]])], 'packing_list');
  assert.equal(field(result, 'container.1.gross_weight').status, 'review');
  assert.match(field(result, 'container.1.gross_weight').reasons[0], /more than one weight/);
});

// ---- v0.5.2: a long document that only TALKS about shipping is not a shipping document ----

// Several pages of ordinary prose that happens to use the words a bill of lading uses.
const proseAbout = (title) => Array.from({ length: 5 }, () => page([
  [at(50, title)],
  ...Array.from({ length: 12 }, () => [at(50, 'The consignee and the shipper appear on the b/l together with the notify party, the port of loading and the port of discharge of the vessel')]),
]));

test('a long document with no title that merely mentions shipping words is not read as a bill of lading', () => {
  const result = classify(proseAbout('Overview of the build'));
  assert.equal(result.type, 'unknown');
  assert.equal(result.confidence, 'low');
});

test('a long document that names itself a bill of lading still is one (terms and conditions run long)', () => {
  assert.equal(classify(proseAbout('BILL OF LADING')).type, 'bill_of_lading');
});

test('a short page with shipping words but no title is still read as before', () => {
  const rows = [[at(50, 'Shipper: Oceanic Trading')], [at(50, 'Consignee: Kampala Coffee Ltd')], [at(50, 'Notify Party: Same as consignee')], [at(50, 'B/L No: MAEU1234')]];
  assert.equal(classify([page(rows)]).type, 'bill_of_lading');
});
