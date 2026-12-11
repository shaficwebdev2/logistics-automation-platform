'use strict';

// Finds labeled fields on a page. A field's value is read from, in order of preference:
//   1. the same text segment, after the label       "B/L Number: MAEU 2026 HKG 04517"
//   2. the next segment on the same line             "Vessel Name:        MAERSK"
//   3. the lines directly below, in the same column  "Shipper:" then the name and address
// Evidence (the words the value came from) is kept for the review screen.

const { buildLines, mean } = require('./layout');
const parsers = require('./parsers');
const { SCHEMAS, STOP_LABELS, TABLE_HEADERS } = require('./schemas');

// Legal small print and label explanations that forms print right where a value is expected.
const BOILERPLATE_RE = /\b(negotiable|unless|clauses?|terms and conditions|bearer|combined transport|subject to|shall|hereby|whereof|applicable)\b/i;
const looksLikeLabelNote = (text) => /^\(/.test(text.trim()) || /^[^()]*\)/.test(text) || BOILERPLATE_RE.test(text);

// Figures that belong to a cargo table (a container number, a weight, a package count), never to a name
// and address. If one turns up inside a party block, the block has probably run into the table below it.
// ("mt" and "lbs" are left out on purpose: "Plot 5 Mt Elgon Road" is an address.)
const TABLE_DATA_RE = /\b[A-Z]{3}[UJZ]\s?\d{6}\s?\d\b|\b\d[\d.,]*\s*(?:kgs?|kgm|tonnes?|cartons?|ctns?|bags?|pallets?|pkgs?|packages?|drums?|crates?|bales?)\b/i;

const INLINE_KINDS = new Set(['id', 'date', 'money', 'weight', 'number']); // may follow a label with no colon
const MAX_PARTY_LINES = 6;

const normWord = (text) => text.toLowerCase().replace(/^[^a-z0-9/]+|[^a-z0-9/]+$/g, '');
const tokenizeLabel = (text) => text.split(/\s+/).map(normWord).filter(Boolean);

function segmentTokens(segment) {
  const tokens = [];
  segment.words.forEach((word, wordIndex) => {
    const norm = normWord(word.text);
    if (norm) tokens.push({ norm, raw: word.text, wordIndex });
  });
  return tokens;
}

// Every label we know about across all schemas, so a value block can tell where it ends.
const ALL_LABELS = [
  ...Object.values(SCHEMAS).flatMap((schema) => schema.fields.flatMap((f) => f.synonyms)),
  ...STOP_LABELS,
].map(tokenizeLabel);

// Skips a leading form number such as "4." in "4. B/L NO."
function firstLabelToken(tokens) {
  const numbered = tokens.length > 1 && /^\d{1,2}$/.test(tokens[0].norm) && /^\d{1,2}[.)]?$/.test(tokens[0].raw);
  return numbered ? 1 : 0;
}

function startsWithLabel(tokens, labelTokens, from) {
  if (from + labelTokens.length > tokens.length) return false;
  return labelTokens.every((token, i) => tokens[from + i].norm === token);
}

function isLabelSegment(segment) {
  const tokens = segmentTokens(segment);
  if (tokens.length === 0) return false;
  const from = firstLabelToken(tokens);
  return ALL_LABELS.some((labelTokens) => startsWithLabel(tokens, labelTokens, from));
}

// A table column heading ("Packages", "Container") on its own. Where a value block meets one, the
// block is over: what follows belongs to the table, not to the box above it.
const TABLE_HEADER_SET = new Set(TABLE_HEADERS);
function isTableHeaderSegment(segment) {
  const tokens = segmentTokens(segment);
  if (tokens.length === 0) return false;
  return TABLE_HEADER_SET.has(tokens.slice(firstLabelToken(tokens)).map((t) => t.norm).join(' '));
}

// "(see clause 22)" or "(Local Time)" printed after a label is a note about the label, not its value.
// A note that never closes (it wraps onto the next line) is dropped entirely.
function stripLeadingNote(words) {
  if (words.length === 0 || !/^\(/.test(words[0].text)) return words;
  const close = words.findIndex((w) => /\)[^A-Za-z0-9]*$/.test(w.text));
  return close === -1 ? [] : words.slice(close + 1);
}

// Which of this schema's labels does the segment start with (or contain, for "anywhere" labels)?
// Returns { field, synonym, valueWords, hasColon, lowPriority } or null. Longest label wins.
function identifySegment(segment, entries) {
  const tokens = segmentTokens(segment);
  if (tokens.length === 0) return null;
  const from = firstLabelToken(tokens);

  let best = null;
  for (const entry of entries) {
    const n = entry.tokens.length;
    const anyPosition = entry.anywhere || entry.anywhereColon;
    const starts = anyPosition ? Array.from({ length: Math.max(0, tokens.length - n - from + 1) }, (_, i) => from + i) : [from];
    // anywhereColon labels may sit mid-line ("Acme Ltd   Invoice No: 123") but only with a colon. At the very
    // start of a segment no colon is needed ("INVOICE NO" printed over its value in a boxed form), except for
    // low-priority labels such as a bare "Date", which would otherwise match any table column heading.
    const start = starts.find((s) => startsWithLabel(tokens, entry.tokens, s)
      && (!entry.anywhereColon || (s === from && !entry.lowPriority) || /:$/.test(tokens[s + n - 1].raw)));
    if (start === undefined) continue;
    if (best && n <= best.entry.tokens.length) continue;
    best = { entry, start };
  }
  if (!best) return null;

  const lastToken = tokens[best.start + best.entry.tokens.length - 1];
  const nextWord = segment.words[lastToken.wordIndex + 1];
  const hasColon = /:$/.test(lastToken.raw) || (nextWord ? /^:/.test(nextWord.text) : false);
  let valueWords = segment.words.slice(lastToken.wordIndex + 1);
  while (valueWords.length > 0 && /^[:\-–—|]+$/.test(valueWords[0].text)) valueWords = valueWords.slice(1);
  valueWords = stripLeadingNote(valueWords);

  return { field: best.entry.field, synonym: best.entry.text, valueWords, hasColon, lowPriority: best.entry.lowPriority };
}

function compileEntries(schema) {
  const entries = [];
  for (const field of schema.fields) {
    for (const text of field.synonyms) {
      entries.push({
        field,
        text,
        tokens: tokenizeLabel(text),
        anywhere: (field.anywhere || []).includes(text),
        anywhereColon: (field.anywhereColon || []).includes(text),
        lowPriority: (field.lowPriority || []).includes(text),
      });
    }
  }
  return entries;
}

const joinWords = (words) => words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();

function boxOf(words, page) {
  return {
    page,
    x0: Math.min(...words.map((w) => w.x0)), y0: Math.min(...words.map((w) => w.y0)),
    x1: Math.max(...words.map((w) => w.x1)), y1: Math.max(...words.map((w) => w.y1)),
  };
}

// A weight or count read from under its label is only a document total if it stands alone. When another
// number sits right under it in the same column, the label is a table column heading ("Gross Weight" over
// one row per container) and what was read is just the first row, not a total.
function isColumnHeading(field, segment, lines, valueLine, wordHeight, tolerance) {
  if (valueLine === null || (field.kind !== 'weight' && field.kind !== 'number')) return false;
  const below = lines[valueLine + 1];
  if (!below || below.y0 - lines[valueLine].y1 > wordHeight * 2.2) return false;
  const cell = below.segments.find((s) => Math.abs(s.x0 - segment.x0) <= tolerance);
  return Boolean(cell) && /^\d/.test(cell.text.trim()) && !isLabelSegment(cell);
}

// Reads the value that belongs to a recognised label. Returns a candidate or null.
function readValue(match, segment, line, lines, wordHeight, pageIndex) {
  const { field } = match;
  const inlineAllowed = match.hasColon || INLINE_KINDS.has(field.kind) || match.anywhere;
  const evidenceOf = (words) => boxOf(words, pageIndex);

  // 1. Inline value after the label
  if (match.valueWords.length > 0 && inlineAllowed) {
    if (field.kind !== 'party') {
      return { raw: joinWords(match.valueWords), words: match.valueWords, evidence: [evidenceOf(match.valueWords)], via: 'inline' };
    }
  }

  // 2. Next segment on the same line
  const segmentIndex = line.segments.indexOf(segment);
  const right = line.segments[segmentIndex + 1];
  const inlineWords = inlineAllowed ? match.valueWords : [];
  // A neighbour to the right is only the value for "Label:   value" rows. In box layouts (label
  // above its value) the neighbour belongs to the next column.
  const rightIsValue = match.hasColon || INLINE_KINDS.has(field.kind);
  if (inlineWords.length === 0 && rightIsValue && right && !isLabelSegment(right) && !looksLikeLabelNote(right.text) && field.kind !== 'party') {
    return { raw: joinWords(right.words), words: right.words, evidence: [evidenceOf(right.words)], via: 'right' };
  }

  // 3. Lines below, aligned with the label's left edge
  const tolerance = wordHeight * 2.5;
  const maxLines = field.maxLines || (field.kind === 'party' ? MAX_PARTY_LINES : 1);
  const collected = [];
  let cutOff = false; // a note printed right after a short value may hide the rest of it
  let previousBottom = line.y1;
  let lastCollected = null; // index of the last line a value was taken from
  // "Shipper: Acme Ltd" starts the block; "Consignee: This B/L is not negotiable..." does not
  const startWords = field.kind === 'party' && inlineWords.length > 0 && !looksLikeLabelNote(joinWords(inlineWords)) ? inlineWords : [];
  if (startWords.length > 0) collected.push({ words: startWords });

  for (let i = line.index + 1; i < lines.length && collected.length < maxLines; i++) {
    const next = lines[i];
    if (next.y0 - previousBottom > wordHeight * 2.2) break;
    const aligned = next.segments.find((s) => Math.abs(s.x0 - segment.x0) <= tolerance);
    if (!aligned) { previousBottom = next.y1; continue; }
    if (isLabelSegment(aligned) || isTableHeaderSegment(aligned)) break;
    if (looksLikeLabelNote(aligned.text)) {
      // a note right after a multi-line value may be hiding the rest of it (OCR merged them)
      if (collected.length > 0 && field.kind !== 'party') { cutOff = true; break; }
      previousBottom = next.y1;
      continue; // explanation of the label, not the value
    }
    collected.push({ words: aligned.words });
    lastCollected = i;
    previousBottom = next.y1;
  }
  if (collected.length === 0) return null;
  const allWords = collected.flatMap((c) => c.words);
  return {
    raw: collected.map((c) => joinWords(c.words)).join('\n'),
    words: allWords,
    evidence: collected.map((c) => evidenceOf(c.words)),
    via: 'below',
    cutOff,
    columnLike: isColumnHeading(field, segment, lines, lastCollected, wordHeight, tolerance),
  };
}

// ---- Turning raw text into a typed value, per field kind ----

function parseByKind(field, raw) {
  const text = raw.replace(/[ \t]+/g, ' ').trim();
  switch (field.kind) {
    case 'id': {
      const value = text.replace(/[.,;:]+$/, '').toUpperCase();
      const ok = /\d/.test(value) && value.length >= 4 && /^[A-Z0-9][A-Z0-9 /._-]*$/.test(value);
      return ok ? { ok: true, value, display: value } : { ok: false, display: text, problem: 'does not look like a reference number' };
    }
    case 'date': {
      const date = parsers.parseDate(text);
      if (date && date.iso) return { ok: true, value: date.iso, display: date.iso };
      if (date && date.ambiguous) return { ok: false, display: text, problem: 'day and month could be swapped; please choose' };
      return { ok: false, display: text, problem: 'could not read a date' };
    }
    case 'money': {
      const money = parsers.parseMoney(text);
      if (!money) return { ok: false, display: text, problem: 'could not read an amount' };
      if (money.ambiguous) return { ok: false, display: text, problem: 'amount could be read two ways (1.200 vs 1,200)' };
      const display = `${money.currency || ''} ${money.value.toFixed(2)}`.trim();
      return { ok: true, value: money.value, currency: money.currency, display };
    }
    case 'weight': {
      const weight = parsers.parseWeight(text);
      if (!weight) return { ok: false, display: text, problem: 'could not read a weight with a unit' };
      if (weight.ambiguous) return { ok: false, display: text, problem: 'weight or unit is unclear (tons? 1.200?)' };
      return { ok: true, value: weight.kg, display: `${weight.kg} kg` };
    }
    case 'number': {
      const m = text.match(/\d[\d.,]*\d|\d/);
      const number = m && parsers.parseNumber(m[0]);
      if (!number || number.ambiguous) return { ok: false, display: text, problem: 'could not read a count' };
      return { ok: true, value: number.value, display: String(number.value) };
    }
    case 'party': {
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      return lines.length ? { ok: true, value: lines.join('\n'), display: lines.join('\n') } : { ok: false, display: '', problem: 'empty' };
    }
    default: {
      let value = text.replace(/[.,;:]+$/, '');
      if (field.stripSuffix) value = value.replace(field.stripSuffix, '').replace(/[.,;:]+$/, '');
      return value ? { ok: true, value, display: value } : { ok: false, display: '', problem: 'empty' };
    }
  }
}

// Finds every field of the schema on all pages.
// Returns { [key]: { found, ok, value, display, problem, evidence, conf, via, alternatives } }.
function extractFields(pages, schema) {
  const entries = compileEntries(schema);
  const candidates = Object.fromEntries(schema.fields.map((f) => [f.key, []]));

  for (const page of pages) {
    const { lines, wordHeight } = buildLines(page);
    for (const line of lines) {
      for (const segment of line.segments) {
        const match = identifySegment(segment, entries);
        if (!match) continue;
        match.anywhere = match.field.anywhere && match.field.anywhere.includes(match.synonym);
        // "CARRIER CODE (SCAC)" is not the label "Carrier". Without a colon, extra words after a
        // text label mean it is some other label, unless they are a note like "(...)" or "/ ...".
        const extra = match.valueWords[0];
        if (!match.hasColon && !match.anywhere && !INLINE_KINDS.has(match.field.kind) && extra && !/^([/|]|(applicable|only|see|if|where|combined)\b)/i.test(extra.text)) continue;
        const read = readValue(match, segment, line, lines, wordHeight, page.index);
        if (!read) continue;
        let { raw } = read;
        let splitVoyage = null;
        if (match.field.splitVoyage) {
          const parts = raw.match(/^(.*\S)\s+[/\-–|]\s+([A-Z0-9]*\d[A-Z0-9]*)$/i);
          if (parts) { raw = parts[1]; splitVoyage = parts[2]; }
        }
        candidates[match.field.key].push({
          ...read, raw, splitVoyage, synonym: match.synonym, lowPriority: match.lowPriority,
          conf: mean(read.words.map((w) => w.conf)),
          minConf: Math.min(...read.words.map((w) => w.conf)),
        });
      }
    }
  }

  if (candidates.bl_number && candidates.bl_number.length === 0) {
    const guess = guessBlNumber(pages[0]);
    if (guess) candidates.bl_number.push(guess);
  }

  const results = {};
  for (const field of schema.fields) {
    let list = candidates[field.key];
    if (list.some((c) => !c.lowPriority)) list = list.filter((c) => !c.lowPriority);
    // The first cell of a table column is not a competing reading of the document total. It only stands in
    // when nothing better was found, and then summarizeCandidates flags it.
    if (list.some((c) => !c.columnLike)) list = list.filter((c) => !c.columnLike);
    results[field.key] = summarizeCandidates(field, list);
  }
  return results;
}

// Values that were read cleanly but look wrong for what the field is: legal small print,
// a fragment, or a value too short to be a name. They go to a person instead of passing silently.
function suspicionOf(field, display) {
  if (field.kind !== 'party' && field.kind !== 'text') return null;
  const first = display.split('\n')[0];
  if (BOILERPLATE_RE.test(display)) return 'Looks like printed small print, not a value';
  if (display.includes('|')) return 'Contains a table border mark; it may include a neighbouring cell';
  if (field.kind === 'party' && TABLE_DATA_RE.test(display)) return 'Contains container, weight or package figures; it may include part of the table below';
  if (/^[^()]*\)/.test(first) || /^\(/.test(first.trim())) return 'Looks like part of a sentence or note, not a value';
  if (!field.allowShort && first.replace(/[^A-Za-z]/g, '').length < 4) return 'Very short; may be cut off';
  if (field.kind === 'text' && first.split(/\s+/).length > 12) return 'Looks like a sentence, not a short value';
  return null;
}

// Last resort when the "B/L No." label itself was unreadable: a single code near the top of the
// page shaped like letters + 8 to 12 digits. It is always sent to a person, never passed.
const NOT_BL_PREFIX = /^(BKG|BOOK|EXP|REF|INV|PO|SCAC|HS|TEL|FAX)/;
function guessBlNumber(page) {
  if (!page) return null;
  const { lines } = buildLines(page);
  const found = [];
  for (const line of lines.slice(0, 12)) {
    for (const word of line.segments.flatMap((s) => s.words)) {
      const token = word.text.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (/^[A-Z]{2,4}\d{8,12}$/.test(token) && !NOT_BL_PREFIX.test(token) && !found.some((f) => f.token === token)) found.push({ token, word });
    }
  }
  if (found.length !== 1) return null;
  const { token, word } = found[0];
  return {
    raw: token, words: [word], evidence: [boxOf([word], page.index)], via: 'pattern', conf: word.conf, synonym: 'shape',
    lowPriority: false, splitVoyage: null,
    weakReason: 'No "B/L No." label could be read. This number was picked by its shape; check it against the page.',
  };
}

function summarizeCandidates(field, list) {
  if (list.length === 0) return { found: false };
  // An explicit "label: value" beats a value found under a table header
  const VIA_ORDER = { inline: 0, right: 1, below: 2, pattern: 3 };
  const ordered = [...list].sort((a, b) => VIA_ORDER[a.via] - VIA_ORDER[b.via]);
  const parsed = ordered.map((candidate) => ({ candidate, parsed: parseByKind(field, candidate.raw) }));
  const usable = parsed.filter((p) => p.parsed.ok);
  const chosen = (usable.length > 0 ? usable : parsed)[0];
  const distinct = new Set(usable.map((p) => String(p.parsed.value)));
  const alternatives = [...new Set(usable.map((p) => p.parsed.display))].filter((d) => d !== chosen.parsed.display);
  return {
    found: true,
    ok: chosen.parsed.ok,
    value: chosen.parsed.value,
    display: chosen.parsed.display,
    currency: chosen.parsed.currency,
    problem: chosen.parsed.problem,
    conflict: distinct.size > 1,
    alternatives,
    evidence: chosen.candidate.evidence,
    conf: chosen.candidate.conf,
    minConf: chosen.candidate.minConf,
    via: chosen.candidate.via,
    raw: chosen.candidate.raw,
    splitVoyage: chosen.candidate.splitVoyage,
    suspicion: chosen.parsed.ok ? suspicionOf(field, chosen.parsed.display) : null,
    weakReason: chosen.candidate.weakReason
      || (chosen.candidate.columnLike ? 'This label heads a table column with several rows; only the first row was read, which may not be the document total. Check the page' : null)
      || (chosen.candidate.cutOff ? 'The value may continue on the next line (a note interrupts it); check the page' : null),
  };
}

module.exports = { extractFields, parseByKind };
