'use strict';

// The whole read-and-extract pass for one document:
// words (text layer or OCR) -> document type -> fields -> checks -> lane.

const { readDocument } = require('./textsource');
const { classify, mixedTypes } = require('./classify');
const { extractFields } = require('./extract');
const { extractContainers } = require('./containers');
const { evaluate } = require('./evaluate');
const { SCHEMAS } = require('./schemas');

// Extraction from words already read (also used when a person changes the document type).
function extractFromPages(pages, docType, classification = {}) {
  const schema = SCHEMAS[docType];
  if (!schema) {
    const reason = classification.hintLabel
      ? `This looks like ${classification.hintLabel}, which is not supported yet`
      : 'Document type not recognised: choose one';
    return { fields: [], lane: 'deep', laneReasons: [reason] };
  }
  const extraction = extractFields(pages, schema);
  const containers = schema.hasContainers ? extractContainers(pages) : [];
  return evaluate(schema, extraction, containers);
}

// kind: "pdf", "png" or "jpg". outDir receives the page images.
function processFile(filePath, kind, outDir) {
  const text = readDocument(filePath, kind, outDir);
  const classification = classify(text.pages);
  const result = extractFromPages(text.pages, classification.type, classification);
  const mixed = mixedTypes(text.pages);
  if (mixed.length > 1 && classification.type !== 'unknown') {
    const message = `This file seems to contain more than one document (${mixed.map((t) => SCHEMAS[t].title.toLowerCase()).join(' and ')}). Only the first type was read; split the file and upload each document separately.`;
    text.warnings.push(message);
    result.lane = 'deep';
    result.laneReasons = [message, ...result.laneReasons];
  }
  return { text, classification: { ...classification, mixed }, docType: classification.type, ...result };
}

module.exports = { processFile, extractFromPages };
