'use strict';

// What we look for in each document type. A field is found by its label ("synonyms"): the
// text printed next to or above the value. Kinds decide how the value is read and checked:
//   id      reference numbers (B/L number, invoice number): must contain a digit
//   party   multi-line name + address blocks (shipper, consignee ...)
//   text    short free text (vessel, ports ...)
//   date    calendar dates, never guessed when day/month could be swapped
//   money   amount with currency
//   weight  number with a weight unit, converted to kg
//   number  a plain count

const BILL_OF_LADING = {
  type: 'bill_of_lading',
  title: 'Bill of lading',
  titleWords: ['bill of lading'],
  fields: [
    { key: 'bl_number', label: 'B/L number', kind: 'id', required: true,
      synonyms: ['b/l number', 'b/l no', 'bl number', 'bl no', 'bill of lading number', 'bill of lading no', 'b/l #', 'bol number', 'bol no', 'hbl number', 'hbl no', 'mbl number', 'mbl no', 'house bill of lading no', 'master bill of lading no'] },
    { key: 'booking', label: 'Booking reference', kind: 'id', required: false,
      synonyms: ['booking reference', 'booking ref', 'booking number', 'booking no'] },
    { key: 'shipper', label: 'Shipper', kind: 'party', required: true, synonyms: ['shipper', 'exporter', 'consignor'] },
    { key: 'consignee', label: 'Consignee', kind: 'party', required: true, synonyms: ['consignee'] },
    { key: 'notify_party', label: 'Notify party', kind: 'party', required: false, synonyms: ['notify parties', 'notify party', 'also notify'] },
    { key: 'vessel', label: 'Vessel', kind: 'text', required: false, splitVoyage: true,
      synonyms: ['vessel name', 'ocean vessel / voyage', 'vessel / voyage', 'vessel/voyage', 'vessel and voyage no', 'vessel and voyage', 'vessel & voyage',
        'exporting carrier / vessel', 'exporting vessel', 'ocean vessel', 'vessel'] },
    { key: 'voyage', label: 'Voyage', kind: 'text', required: false, allowShort: true, synonyms: ['voyage number', 'voyage no', 'voy no', 'voyage'] },
    { key: 'port_of_loading', label: 'Port of loading', kind: 'text', required: true, synonyms: ['port of loading', 'loading port'] },
    { key: 'port_of_discharge', label: 'Port of discharge', kind: 'text', required: true, synonyms: ['port of discharge', 'discharge port'] },
    { key: 'place_of_receipt', label: 'Place of receipt', kind: 'text', required: false, maxLines: 2, synonyms: ['place of receipt by pre-carrier', 'place of receipt'] },
    { key: 'place_of_delivery', label: 'Place of delivery', kind: 'text', required: false, maxLines: 2, synonyms: ['place of delivery', 'final destination'] },
    { key: 'date_of_issue', label: 'Date of issue', kind: 'date', required: false, synonyms: ['date of issue of b/l', 'date of issue', 'date of issuance', 'issue date', 'date issued', 'b/l date'] },
    { key: 'shipped_on_board', label: 'Shipped on board', kind: 'date', required: false,
      synonyms: ['shipped on board date', 'shipped on board', 'laden on board', 'on board date'] },
    // The carrier is usually named in the signature block: "Signed for the Carrier, Maersk Line A/S"
    { key: 'carrier', label: 'Carrier', kind: 'text', required: false, stripSuffix: /\s*[,\-–—]?\s*as (?:the )?carrier\.?$/i,
      synonyms: ['signed for and on behalf of the carrier', 'signed on behalf of the carrier', 'signed for the carrier', 'carrier name', 'carrier'],
      anywhere: ['signed for and on behalf of the carrier', 'signed on behalf of the carrier', 'signed for the carrier'] },
    { key: 'gross_weight', label: 'Total gross weight', kind: 'weight', required: false,
      synonyms: ['total gross weight', 'gross weight', 'gross wt', 'total weight'] },
  ],
  hasContainers: true,
};

const COMMERCIAL_INVOICE = {
  type: 'invoice',
  title: 'Commercial invoice',
  titleWords: ['commercial invoice', 'invoice', 'tax invoice', 'proforma invoice'],
  fields: [
    { key: 'invoice_number', label: 'Invoice number', kind: 'id', required: true,
      synonyms: ['invoice number', 'invoice no', 'invoice #', 'invoice id', 'inv no', 'inv number'],
      anywhereColon: ['invoice number', 'invoice no', 'invoice #', 'invoice id', 'inv no', 'inv number'] },
    { key: 'invoice_date', label: 'Invoice date', kind: 'date', required: true,
      synonyms: ['invoice date', 'date of invoice', 'date'], lowPriority: ['date'],
      anywhereColon: ['invoice date', 'date of invoice', 'date'] },
    { key: 'seller', label: 'Seller', kind: 'party', required: false, synonyms: ['seller', 'exporter', 'supplier', 'vendor', 'sold by'] },
    { key: 'buyer', label: 'Buyer', kind: 'party', required: false, synonyms: ['buyer', 'bill to', 'sold to', 'importer', 'consignee', 'ship to'] },
    { key: 'total', label: 'Total', kind: 'money', required: true,
      synonyms: ['total amount due', 'amount due', 'grand total', 'invoice total', 'total due', 'total amount', 'total'],
      anywhere: ['total amount due', 'amount due', 'grand total', 'invoice total', 'total due', 'total amount'], lowPriority: ['total'],
      // Nothing yet adds up the line items, so a printed total can be wrong without us noticing.
      crossCheck: 'line items' },
  ],
  hasContainers: false,
};

const PACKING_LIST = {
  type: 'packing_list',
  title: 'Packing list',
  titleWords: ['packing list', 'packing slip'],
  fields: [
    { key: 'pl_number', label: 'Packing list number', kind: 'id', required: false,
      synonyms: ['packing list number', 'packing list no', 'pl number', 'pl no', 'p/l no', 'packing list #'] },
    { key: 'shipper', label: 'Shipper', kind: 'party', required: false, synonyms: ['shipper', 'exporter', 'seller'] },
    { key: 'consignee', label: 'Consignee', kind: 'party', required: false, synonyms: ['consignee', 'buyer', 'importer', 'ship to'] },
    { key: 'total_packages', label: 'Total packages', kind: 'number', required: false,
      synonyms: ['total number of packages', 'total no of packages', 'total packages', 'total cartons', 'total pkgs'] },
    { key: 'gross_weight', label: 'Total gross weight', kind: 'weight', required: false,
      synonyms: ['total gross weight', 'gross weight', 'gross wt', 'g.w'] },
    { key: 'net_weight', label: 'Total net weight', kind: 'weight', required: false,
      synonyms: ['total net weight', 'net weight', 'net wt', 'n.w'] },
  ],
  hasContainers: true,
};

const SCHEMAS = { bill_of_lading: BILL_OF_LADING, invoice: COMMERCIAL_INVOICE, packing_list: PACKING_LIST };

// Printed labels that are not fields we extract but that end a value block, so a shipper
// address never runs on into the next printed label.
const STOP_LABELS = [
  'place of issue', 'flag', 'particulars furnished by shipper', 'container no', 'seal no', 'seal', 'no of packages',
  'description of goods', 'measurement', 'freight prepaid', 'freight collect', 'freight payable', 'freight status',
  'total containers', 'number of original b/ls', 'number of originals', 'signed for', 'as agent for the carrier',
  'description', 'qty', 'quantity', 'unit price', 'amount', 'subtotal', 'due', 'payment terms', 'bank details',
  'export references', 'forwarding agent', 'pre-carriage by', 'type of movement', 'marks and numbers', 'marks',
  'tel', 'phone', 'email', 'vat no', 'tax id',
];

// Column headings of the tables that sit under the header boxes (container lists, item lists). A
// value block never runs into one: "Packages" or "Container" under a Shipper box is the table, not
// the address. Matched against the WHOLE segment only, so a company called "Container Freight
// Services Ltd" is not cut short.
const TABLE_HEADERS = [
  'container', 'containers', 'package', 'packages', 'pkgs', 'no of pkgs', 'kind of packages', 'item', 'items', 'item no',
  'hs code', 'cbm', 'volume', 'weight', 'unit', 'units', 'dimensions', 'seal', 'seals', 'cartons', 'pieces',
];

module.exports = { SCHEMAS, STOP_LABELS, TABLE_HEADERS };
