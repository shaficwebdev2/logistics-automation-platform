'use strict';

// Decides which document type a file is, from its printed words. Titles near the top count
// most. If the evidence is thin or tied, the answer is "unknown" and a person picks the type.
// Document types we do not read (cargo manifest, delivery order, air waybill ...) are recognised
// by their title so they are named instead of being forced into the closest supported type.

const { SCHEMAS } = require('./schemas');

const KEYWORDS = {
  bill_of_lading: [['b/l', 2], ['consignee', 2], ['notify party', 2], ['port of loading', 2], ['port of discharge', 2], ['vessel', 1], ['shipper', 1], ['container', 1], ['bill of lading', 3]],
  invoice: [['invoice no', 2], ['invoice number', 2], ['bill to', 2], ['unit price', 2], ['amount due', 2], ['total', 1], ['vat', 1], ['invoice date', 2]],
  packing_list: [['packing list', 3], ['net weight', 2], ['gross weight', 1], ['packages', 2], ['cartons', 1], ['dimensions', 1]],
};

const UNSUPPORTED = {
  cargo_manifest: { label: 'a cargo manifest', titles: ['cargo manifest', 'freight manifest'] },
  delivery_order: { label: 'a delivery order', titles: ['delivery order'] },
  air_waybill: { label: 'an air waybill', titles: ['air waybill', 'airwaybill', 'master awb', 'house awb'] },
  certificate: { label: 'a certificate', titles: ['certificate of origin', 'phytosanitary certificate'] },
};

const TITLE_SCORE = 8;
const MIN_WORDS_FOR_PAGE_CHECK = 25;

// A long file with no title is not trusted on keywords alone. A specification, contract or email that
// merely talks about consignees, vessels and containers would otherwise score as a bill of lading.
// A real bill of lading, invoice or packing list names itself near the top of its first page, so the
// title still wins for long files; only a long file WITHOUT one goes to a person.
const LONG_FILE_PAGES = 4;
const LONG_FILE_WORDS = 1500;

function normalizeText(text) {
  return text.toLowerCase().replace(/[^a-z0-9/# ]+/g, ' ').replace(/\s+/g, ' ');
}

// pages: from textsource. Returns { type, confidence, scores, hint?, hintLabel? }.
function classify(pages) {
  const firstPage = pages[0];
  const topWords = [...firstPage.words].sort((a, b) => a.y0 - b.y0);
  const headText = normalizeText(topWords.slice(0, 40).map((w) => w.text).join(' '));
  const fullText = normalizeText(pages.flatMap((p) => p.words.map((w) => w.text)).join(' '));

  const scores = {};
  const titled = {}; // which types have their own title in the head text
  let supportedTitlePosition = -1; // where the earliest supported title appears in the head text
  for (const [type, schema] of Object.entries(SCHEMAS)) {
    let score = 0;
    for (const title of schema.titleWords) {
      const at = headText.indexOf(title);
      if (at >= 0) {
        score += TITLE_SCORE;
        titled[type] = true;
        if (supportedTitlePosition < 0 || at < supportedTitlePosition) supportedTitlePosition = at;
        break;
      }
    }
    for (const [word, weight] of KEYWORDS[type]) if (fullText.includes(word)) score += weight;
    scores[type] = score;
  }

  // A title naming a type we do not read wins when it comes first on the page. A manifest that
  // merely has a "Bill of lading" column heading further down is still a manifest, and a bill of
  // lading that mentions a delivery order in its small print is still a bill of lading.
  let other = null;
  for (const [hint, info] of Object.entries(UNSUPPORTED)) {
    for (const title of info.titles) {
      const at = headText.indexOf(title);
      if (at >= 0 && (!other || at < other.at)) other = { at, hint, label: info.label };
    }
  }
  if (other && (supportedTitlePosition < 0 || other.at < supportedTitlePosition)) {
    return { type: 'unknown', confidence: 'high', scores, hint: other.hint, hintLabel: other.label };
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [bestType, bestScore] = ranked[0];
  const secondScore = ranked[1][1];
  const wordCount = pages.reduce((total, p) => total + p.words.length, 0);
  const longFile = pages.length >= LONG_FILE_PAGES || wordCount > LONG_FILE_WORDS;
  const clear = bestScore >= 6 && bestScore - secondScore >= 3 && (titled[bestType] === true || !longFile);
  return { type: clear ? bestType : 'unknown', confidence: clear ? 'high' : 'low', scores };
}

// Supported document types that pages of ONE file clearly belong to. More than one means the
// file holds several documents (for example a bill of lading followed by an invoice).
function mixedTypes(pages) {
  const found = new Set();
  for (const page of pages) {
    if (page.words.length < MIN_WORDS_FOR_PAGE_CHECK) continue;
    const result = classify([page]);
    if (result.confidence === 'high' && SCHEMAS[result.type]) found.add(result.type);
  }
  return [...found];
}

module.exports = { classify, mixedTypes };
