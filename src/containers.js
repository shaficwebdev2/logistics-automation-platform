'use strict';

// Finds container numbers anywhere on the pages and reads the table around each one:
// seal, packages and weight. Every container is checked against the ISO 6346 check digit.
//
// For each container the table is read in this order, and the first answer wins:
//   1. the same row                      "MSCU1234567   SL-88421   30 Cartons   198.0 KG"
//   2. the column under its header       "No. Pkgs" / "Gross Wt (kg)" with the number in that column
//   3. (weights only) by order           when the leftover weights match the leftover containers one for one
// A weight matched by order, or one whose digits OCR damaged, is always flagged for review.

const { buildLines, mean } = require('./layout');
const parsers = require('./parsers');

// Also accepts characters OCR commonly confuses with digits (O I L S B @ $) in the number part.
// A repair is only trusted when the corrected number passes the ISO 6346 check digit.
const CONTAINER_RE = /\b[A-Z]{3}[UJZ][\s-]?[0-9OILSB@$]{6}[\s-]?[0-9OILSB@$]\b/g;
const OCR_DIGIT = { O: '0', I: '1', L: '1', S: '5', B: '8', '@': '0', $: '5' };

const PACKAGE_UNITS = 'cartons?|ctns?|bags?|pallets?|pkgs?|packages?|drums?|boxes|crates?|bales?|pcs|pieces|rolls?|bundles?';
const WEIGHT_RE = new RegExp(`(?:${parsers.AMOUNT})\\s*(?:${parsers.WEIGHT_UNIT_PATTERN})\\b`, 'gi');
const PACKAGES_BEFORE_RE = new RegExp(`(${parsers.AMOUNT})\\s*(${PACKAGE_UNITS})\\b`, 'gi');          // 30 Cartons
// "DRUMS 160"; but never "BAGS 50 KG", where the number is a weight
const PACKAGES_AFTER_RE = new RegExp(`\\b(${PACKAGE_UNITS})\\s+(${parsers.AMOUNT})(?!\\d)(?!\\s*(?:${parsers.WEIGHT_UNIT_PATTERN})\\b)`, 'gi');
const SEAL_RE = /^[A-Z]{1,4}-?\d{4,9}$/;
const SEAL_LABEL_RE = /^seal(\s*(no\.?|number))?:?$/i;
const HEADER_PACKAGES_RE = /^(no\.?\s*(of\s*)?(pkgs?|packages)|number of packages|packages|pkgs)\.?$/i;
const HEADER_WEIGHT_RE = /^(gross\s*(cargo|wt|weight)|weight\b)/i;
const BLOCK_END_RE = /\b(freight|carrier'?s receipt|declared value|signed)\b/i;
const MAX_BLOCK_LINES = 8;

function readContainerNumber(text) {
  const m = String(text).toUpperCase().match(/^([A-Z]{3}[UJZ])[\s-]?([0-9OILSB@$]{6})[\s-]?([0-9OILSB@$])$/);
  if (!m) return null;
  const printedDigits = m[2] + m[3];
  const digits = printedDigits.replace(/[OILSB@$]/g, (c) => OCR_DIGIT[c]);
  return { number: m[1] + digits, repaired: digits !== printedDigits, printed: `${m[1]}${printedDigits}` };
}

// Runs a regex over the words of a line and returns each match with the words it covers.
function findMatches(words, regex, { upper = false } = {}) {
  const parts = [];
  let text = '';
  for (const word of words) {
    if (text) text += ' ';
    parts.push({ word, start: text.length, end: text.length + word.text.length });
    text += word.text;
  }
  const haystack = upper ? text.toUpperCase() : text;
  const found = [];
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let m;
  while ((m = re.exec(haystack))) {
    const covered = parts.filter((p) => p.start < m.index + m[0].length && p.end > m.index).map((p) => p.word);
    found.push({ text: m[0], groups: m.slice(1), words: covered });
    if (m[0].length === 0) re.lastIndex++;
  }
  return found;
}

function boxOf(words, page) {
  return {
    page,
    x0: Math.min(...words.map((w) => w.x0)), y0: Math.min(...words.map((w) => w.y0)),
    x1: Math.max(...words.map((w) => w.x1)), y1: Math.max(...words.map((w) => w.y1)),
  };
}

const withoutWords = (words, remove) => words.filter((w) => !remove.includes(w));
const lineWords = (line) => line.segments.flatMap((s) => s.words);
const overlapsColumn = (segment, column, slack) => segment.x1 >= column.x0 - slack && segment.x0 <= column.x1 + slack;

// ---- weights ----

// OCR often prints a zero as "@" or "O". Such a token is repaired only to be matched, and the
// result is always flagged because no check digit exists to confirm it.
const repairToken = (text) => (/\d/.test(text) && /[@O]/.test(text) && /^[0-9@O.,'’]+$/.test(text) ? text.replace(/[@O]/g, '0') : text);

function findWeights(words) {
  const exact = findMatches(words, WEIGHT_RE);
  if (exact.length > 0) return exact.map((m) => ({ ...m, repaired: false }));
  const fixed = words.map((w) => ({ ...w, text: repairToken(w.text), printed: w.text }));
  return findMatches(fixed, WEIGHT_RE)
    .filter((m) => m.words.some((w) => w.printed !== w.text))
    .map((m) => ({ ...m, repaired: true, printed: m.words.map((w) => w.printed).join(' ') }));
}

function weightFrom(match, page, source, extra = {}) {
  const weight = parsers.parseWeight(match.text);
  if (!weight) return null;
  return {
    kg: weight.kg, text: match.text, ambiguous: weight.ambiguous || weight.kg === null, source,
    repaired: match.repaired || false, printed: match.printed || null,
    evidence: boxOf(match.words, page), conf: mean(match.words.map((w) => w.conf)), ...extra,
  };
}

// ---- seal ----

// The seal printed after a "Seal" / "Seal No." label. Label words like "Number" are skipped, and
// a seal must contain a digit, so the word "NUMBER" can never be read as one.
function sealAfterLabel(words, labelIndex) {
  const rest = words.slice(labelIndex + 1).filter((w) => !/^(no\.?|number|nr\.?|#):?$/i.test(w.text));
  const word = rest.find((w) => { const t = w.text.replace(/[^A-Za-z0-9-]/g, ''); return t.length >= 4 && /\d/.test(t); });
  return word ? { value: word.text.replace(/[^A-Za-z0-9-]/g, '').toUpperCase(), word } : null;
}

function findSeal(lines, row, wordHeight, pageIndex) {
  for (const word of withoutWords(lineWords(lines[row.line]), row.numberWords)) {
    const token = word.text.replace(/[^A-Za-z0-9-]/g, '').toUpperCase();
    if (SEAL_RE.test(token)) return { value: token, evidence: boxOf([word], pageIndex) };
  }
  for (let i = row.line + 1; i <= row.blockEnd; i++) {
    for (const segment of lines[i].segments) {
      const at = segment.words.findIndex((w) => SEAL_LABEL_RE.test(w.text.replace(/[^A-Za-z.:]/g, '')));
      if (at < 0) continue;
      // "SEAL: SL415771" on one segment
      const same = sealAfterLabel(segment.words, at);
      if (same) return { value: same.value, evidence: boxOf([same.word], pageIndex) };
      // "Seal Number:" with the value on a following line, in the same column
      for (let j = i + 1; j <= Math.min(i + 2, row.blockEnd); j++) {
        const below = lines[j].segments.find((s) => Math.abs(s.x0 - segment.x0) <= wordHeight * 2.5);
        const word = below && below.words.find((w) => SEAL_RE.test(w.text.replace(/[^A-Za-z0-9-]/g, '').toUpperCase()));
        if (word) return { value: word.text.replace(/[^A-Za-z0-9-]/g, '').toUpperCase(), evidence: boxOf([word], pageIndex) };
      }
    }
  }
  return null;
}

// ---- table columns ----

const unitIn = (text) => (String(text).match(/\b(kgs?|kgm|mt|lbs?)\b/i) || [])[1] || null;

// Looks above the first container row for the "No. Pkgs" and "Gross Wt" column headers.
function findColumns(lines, firstRow, wordHeight) {
  const columns = {};
  const slack = wordHeight * 2;
  for (let i = Math.max(0, firstRow - 8); i < firstRow; i++) {
    for (const segment of lines[i].segments) {
      const text = segment.text.replace(/^\d{1,2}[.)]\s*/, '').trim();
      if (!columns.packages && HEADER_PACKAGES_RE.test(text)) columns.packages = { x0: segment.x0, x1: segment.x1, line: i };
      if (!columns.weight && HEADER_WEIGHT_RE.test(text)) columns.weight = { x0: segment.x0, x1: segment.x1, line: i, unit: unitIn(text) };
    }
  }
  if (columns.weight && !columns.weight.unit) {
    // the unit may be printed on a line under the header, e.g. "(kg)"
    for (let i = columns.weight.line + 1; i <= columns.weight.line + 2 && i < firstRow; i++) {
      for (const segment of lines[i].segments) {
        if (overlapsColumn(segment, columns.weight, slack) && unitIn(segment.text)) columns.weight.unit = unitIn(segment.text);
      }
    }
  }
  return columns;
}

// Numeric cells under a column header, top to bottom. Total rows are left out.
function columnCells(lines, column, fromLine, toLine, slack) {
  const cells = [];
  for (let i = fromLine; i <= toLine; i++) {
    if (lines[i].segments.some((s) => /\btotal\b/i.test(s.text))) continue;
    for (const segment of lines[i].segments) {
      if (overlapsColumn(segment, column, slack) && /^\d/.test(segment.text.trim())) cells.push({ segment, line: i });
    }
  }
  return cells;
}

function readPackagesCell(cell, pageIndex) {
  const count = parsers.parseNumber((cell.segment.text.match(new RegExp(parsers.AMOUNT)) || [''])[0].trim());
  if (!count) return null;
  return { value: count.value, unit: '', ambiguous: count.ambiguous, evidence: boxOf(cell.segment.words, pageIndex), conf: cell.segment.conf };
}

function readWeightCell(cell, column, pageIndex) {
  const own = findWeights(cell.segment.words)[0];
  if (own) return weightFrom(own, pageIndex, 'column');
  if (!column.unit) return null; // a bare number with no unit anywhere is not a weight we can trust
  const last = cell.segment.words[cell.segment.words.length - 1];
  const withUnit = findWeights([...cell.segment.words, { ...last, text: column.unit }])[0];
  return withUnit ? weightFrom({ ...withUnit, words: cell.segment.words }, pageIndex, 'column', { unitFromHeader: column.unit }) : null;
}

// Fills a field the same-row pass missed, from the cells under its column header.
// When the cells and the containers still lacking the field match one for one, they are paired in
// order (tables often print a container's numbers a line or two off its row). Any pair that is not
// on the container's own row is marked source "order", which is always flagged for review.
function fillFromColumn(containers, lines, column, kind, slack, pageIndex) {
  const lacking = containers.filter((c) => !c[kind]);
  if (lacking.length === 0 || !column) return;
  const used = containers.filter((c) => c[kind]).map((c) => c[kind].evidence);
  const last = containers[containers.length - 1].row.blockEnd;
  const parsed = columnCells(lines, column, column.line + 1, last, slack)
    .filter((cell) => { const box = boxOf(cell.segment.words, pageIndex); return !used.some((u) => u.x0 === box.x0 && u.y0 === box.y0); })
    .map((cell) => ({ cell, value: kind === 'packages' ? readPackagesCell(cell, pageIndex) : readWeightCell(cell, column, pageIndex) }))
    .filter((item) => item.value);

  if (parsed.length === lacking.length) {
    lacking.forEach((container, i) => {
      container[kind] = { ...parsed[i].value, source: parsed[i].cell.line === container.row.line ? 'column' : 'order' };
    });
    return;
  }
  for (const container of lacking) {
    const onOwnRow = parsed.filter((item) => item.cell.line === container.row.line);
    if (onOwnRow.length === 1) container[kind] = { ...onOwnRow[0].value, source: 'column' };
  }
}

// ---- one page ----

function containerRows(lines) {
  const rows = [];
  lines.forEach((line, index) => {
    for (const match of findMatches(lineWords(line), CONTAINER_RE, { upper: true })) {
      const read = readContainerNumber(match.text);
      if (read) rows.push({ line: index, read, numberWords: match.words });
    }
  });
  rows.forEach((row, i) => {
    const next = rows.slice(i + 1).find((r) => r.line > row.line);
    let end = next ? next.line - 1 : Math.min(lines.length - 1, row.line + MAX_BLOCK_LINES);
    for (let l = row.line + 1; l <= end; l++) {
      if (lines[l].segments.some((s) => BLOCK_END_RE.test(s.text))) { end = l - 1; break; }
    }
    row.blockEnd = Math.max(row.line, end);
  });
  return rows;
}

function readPage(page, seen) {
  const { lines, wordHeight } = buildLines(page);
  const rows = containerRows(lines).filter((row) => !seen.has(row.read.number));
  const containers = [];
  const slack = wordHeight * 2;

  // 1. the same row
  for (const row of rows) {
    seen.add(row.read.number);
    const check = parsers.checkContainer(row.read.number);
    const seal = findSeal(lines, row, wordHeight, page.index);
    // The seal's own digits must not take part in reading the count after them: in "SL-100200 320 Bags" the
    // text "100200 320" looks like one number written with a space for thousands, and the count turns ambiguous.
    const insideSeal = (w) => Boolean(seal) && w.x0 >= seal.evidence.x0 - 0.5 && w.x1 <= seal.evidence.x1 + 0.5 && w.y0 >= seal.evidence.y0 - 0.5 && w.y1 <= seal.evidence.y1 + 0.5;
    const rest = withoutWords(lineWords(lines[row.line]), row.numberWords).filter((w) => !insideSeal(w));
    const container = {
      number: row.read.number, valid: check.valid, expected: check.expected, repaired: row.read.repaired, printed: row.read.printed,
      evidence: boxOf(row.numberWords, page.index), conf: mean(row.numberWords.map((w) => w.conf)),
      seal, packages: null, weight: null, row,
    };

    const before = findMatches(rest, PACKAGES_BEFORE_RE)[0];
    const after = before ? null : findMatches(rest, PACKAGES_AFTER_RE)[0];
    const packages = before ? { count: before.groups[0], unit: before.groups[1], words: before.words } : after && { count: after.groups[1], unit: after.groups[0], words: after.words };
    if (packages) {
      const count = parsers.parseNumber(packages.count.trim());
      // "477 477" is most likely one count printed twice. Suggest it, but it is always flagged.
      const twice = count && count.ambiguous && packages.count.trim().match(/^(\d+)\s+\1$/);
      container.packages = {
        value: twice ? Number(twice[1]) : (count ? count.value : null), unit: packages.unit.toLowerCase(),
        ambiguous: !count || count.ambiguous, repeated: Boolean(twice),
        evidence: boxOf(packages.words, page.index), conf: mean(packages.words.map((w) => w.conf)),
      };
    }
    // A packing-list row often shows net and gross weight side by side. Keep every weight the row shows, so
    // step 2 can pick the one under the gross column; until then the first one stands in, marked "multiple".
    container.rowWeights = findWeights(rest);
    if (container.rowWeights.length > 0) container.weight = weightFrom(container.rowWeights[0], page.index, 'row', container.rowWeights.length > 1 ? { multiple: true } : {});
    containers.push(container);
  }
  if (containers.length === 0) return containers;

  // 2. the column under its header
  const columns = findColumns(lines, containers[0].row.line, wordHeight);
  // A row with several weights: the one standing under the weight column's heading is the container's.
  // If the column cannot settle it, the first weight stays and is flagged for a person (see evaluate.js).
  for (const container of containers) {
    if (!container.weight || !container.weight.multiple || !columns.weight) continue;
    const underHeading = container.rowWeights.filter((m) => overlapsColumn({ x0: Math.min(...m.words.map((w) => w.x0)), x1: Math.max(...m.words.map((w) => w.x1)) }, columns.weight, slack));
    if (underHeading.length === 1) container.weight = weightFrom(underHeading[0], page.index, 'column');
  }
  fillFromColumn(containers, lines, columns.packages, 'packages', slack, page.index);
  fillFromColumn(containers, lines, columns.weight, 'weight', slack, page.index);

  // 3. weights by order: only when the leftover weights and leftover containers match one for one
  const lacking = containers.filter((c) => !c.weight);
  if (lacking.length > 0) {
    const first = containers[0].row.line;
    const last = containers[containers.length - 1].row.blockEnd;
    const used = containers.filter((c) => c.weight).map((c) => c.weight.evidence);
    const cells = [];
    for (let i = first; i <= last; i++) {
      if (lines[i].segments.some((s) => /\btotal\b/i.test(s.text))) continue;
      for (const segment of lines[i].segments) {
        for (const match of findWeights(segment.words)) {
          const box = boxOf(match.words, page.index);
          if (!used.some((u) => u.x0 === box.x0 && u.y0 === box.y0)) cells.push(weightFrom(match, page.index, 'order'));
        }
      }
    }
    const usable = cells.filter(Boolean);
    if (usable.length === lacking.length) lacking.forEach((container, i) => { container.weight = usable[i]; });
  }

  for (const container of containers) { delete container.row; delete container.rowWeights; }
  return containers;
}

// Returns a list of containers in reading order, without duplicates.
function extractContainers(pages) {
  const seen = new Set();
  const containers = pages.flatMap((page) => readPage(page, seen));
  containers.warnings = [...unlinkedSealWarnings(pages, containers), ...invalidCategoryWarnings(pages, containers)];
  return containers;
}

// Four letters + seven digits that is not a valid container number because the fourth letter
// (the equipment category) is not U, J or Z. It may be a typo or a misread letter; either way a
// person should look instead of the container being skipped without a word.
function invalidCategoryWarnings(pages, containers) {
  const known = new Set(containers.map((c) => c.number));
  const warnings = [];
  const reported = new Set();
  for (const page of pages) {
    for (const line of buildLines(page).lines) {
      for (const match of findMatches(lineWords(line), /\b[A-Z]{4}[\s-]?\d{6}[\s-]?\d\b/g, { upper: true })) {
        const printed = match.text.replace(/[\s-]/g, '');
        if (known.has(printed) || reported.has(printed) || readContainerNumber(match.text)) continue;
        reported.add(printed);
        warnings.push(`"${printed}" looks like a container number but its fourth letter is not U, J or Z. A container may have been misread or missed.`);
      }
    }
  }
  return warnings;
}

// A labeled seal ("SEAL: SL415771") that no detected container owns means a container row
// was probably missed or misread. Say so instead of silently dropping it.
function unlinkedSealWarnings(pages, containers) {
  const owned = new Set(containers.map((c) => c.seal && c.seal.value).filter(Boolean));
  const warnings = [];
  const reported = new Set();
  for (const page of pages) {
    for (const line of buildLines(page).lines) {
      for (const segment of line.segments) {
        const words = segment.words;
        const at = words.findIndex((w) => SEAL_LABEL_RE.test(w.text.replace(/[^A-Za-z.:]/g, '')));
        if (at < 0) continue;
        const found = sealAfterLabel(words, at);
        if (!found) continue;
        const value = found.value;
        if (owned.has(value) || reported.has(value)) continue;
        reported.add(value);
        warnings.push(`Seal ${value} is printed on the document but no container number was matched to it. A container may have been misread or missed.`);
      }
    }
  }
  return warnings;
}

module.exports = { extractContainers, findMatches };
