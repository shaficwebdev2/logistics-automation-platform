'use strict';

// Pure functions that turn text into typed values. They never guess: when a value could be
// read two ways (for example 1.200 kg, or 03/04/2026) they say "ambiguous" so a person decides.

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function isRealDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function iso(year, month, day) {
  if (!isRealDate(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Returns { iso } for a clear date, { ambiguous: true } for 03/04/2026 style, or null if none found.
function parseDate(text) {
  const t = String(text);
  let m;

  // 2026-02-12, 2026/02/12, 2026.02.12
  if ((m = t.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/))) {
    const value = iso(+m[1], +m[2], +m[3]);
    return value ? { iso: value } : null;
  }
  // 12 February 2026, 12-Feb-2026, 20-MAR-2026, 12th Feb 2026
  if ((m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})\b/)) && MONTHS[m[2].toLowerCase()]) {
    const value = iso(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
    return value ? { iso: value } : null;
  }
  // February 12, 2026, Feb 12 2026
  if ((m = t.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/)) && MONTHS[m[1].toLowerCase()]) {
    const value = iso(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
    return value ? { iso: value } : null;
  }
  // 12.02.2026 (dots mean day.month.year)
  if ((m = t.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/))) {
    const value = iso(+m[3], +m[2], +m[1]);
    return value ? { iso: value } : null;
  }
  // 12/02/2026 or 02/12/2026: only certain when one side cannot be a month or both are equal
  if ((m = t.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/))) {
    const a = +m[1];
    const b = +m[2];
    if (a === b || a > 12) { const value = iso(+m[3], b, a); return value ? { iso: value } : null; }
    if (b > 12) { const value = iso(+m[3], a, b); return value ? { iso: value } : null; }
    return { ambiguous: true };
  }
  return null;
}

// One number as printed: digits with . , ' separators. A space only counts as a thousands
// separator when exactly three digits follow it ("1 234,50"), so "1,000.00 50" stops after the
// first number instead of swallowing the next one.
const AMOUNT = String.raw`\d(?:[\d.,'’]|[ \u00a0](?=\d{3}(?!\d)))*`;
const trimTrailingSeparators = (token) => token.replace(/[.,'’\s\u00a0]+$/, '');

// Reads one number written in any common style. Returns { value, ambiguous }.
//   1,234.56 and 1.234,56 -> the LAST separator is the decimal point
//   1,234,567            -> thousands separators
//   1,200                -> thousands (English convention)
//   1.200                -> ambiguous (1200 or 1.2?)
//   12,5                 -> decimal comma
//   1'234.50, 1 234,50   -> apostrophe / space thousands (a space with no decimal part is ambiguous)
function parseNumber(token) {
  const cleaned = String(token).replace(/[\s\u00a0'’]/g, '');
  if (!/^\d[\d.,]*$/.test(cleaned) || /[.,]$/.test(cleaned)) return null;
  const dots = (cleaned.match(/\./g) || []).length;
  const commas = (cleaned.match(/,/g) || []).length;

  // "477 477" or "12 500" with no decimal part: one number with a space for thousands, or two
  // numbers side by side (a repeated table cell)? We cannot tell, so a person decides.
  const spaceGrouped = /[\s\u00a0]/.test(String(token).trim());
  if (dots === 0 && commas === 0) return { value: Number(cleaned), ambiguous: spaceGrouped };

  if (dots > 0 && commas > 0) {
    const decimalChar = cleaned.lastIndexOf('.') > cleaned.lastIndexOf(',') ? '.' : ',';
    const thousandsChar = decimalChar === '.' ? ',' : '.';
    const decimalPart = cleaned.split(decimalChar);
    if (decimalPart.length !== 2) return null;
    const whole = decimalPart[0];
    if (whole.split(thousandsChar).slice(1).some((group) => group.length !== 3)) return null;
    return { value: Number(`${whole.split(thousandsChar).join('')}.${decimalPart[1]}`), ambiguous: false };
  }

  const separator = dots > 0 ? '.' : ',';
  const groups = cleaned.split(separator);
  const last = groups[groups.length - 1];
  if (groups.length > 2) {
    // 1,234,567 style: every group after the first must have exactly 3 digits
    if (groups.slice(1).some((group) => group.length !== 3)) return null;
    // 1.234.567 (dots) can only be thousands
    return { value: Number(groups.join('')), ambiguous: false };
  }
  if (/^0/.test(groups[0])) return { value: Number(`${groups[0]}.${last}`), ambiguous: false }; // 0,500 is 0.5
  if (last.length === 3) {
    if (separator === ',' && groups[0].length <= 3) return { value: Number(groups.join('')), ambiguous: false };
    return { value: Number(groups.join('')), ambiguous: true };
  }
  return { value: Number(`${groups[0]}.${last}`), ambiguous: false };
}

const CURRENCIES = { USD: 'USD', EUR: 'EUR', GBP: 'GBP', UGX: 'UGX', KES: 'KES', TZS: 'TZS', RWF: 'RWF', CHF: 'CHF', JPY: 'JPY', CNY: 'CNY', INR: 'INR', AED: 'AED', ZAR: 'ZAR' };
const SYMBOLS = { '$': 'USD', '€': 'EUR', '£': 'GBP' };

// Finds a currency (code or symbol) and the amount next to it, e.g. "is EUR 248,054.76."
// Returns { currency, value, ambiguous } with currency possibly null, or null if no amount.
function parseMoney(text) {
  const t = String(text);
  const before = new RegExp(`\\b([A-Z]{3})\\b\\s*(${AMOUNT})`);        // EUR 1,000.00
  const after = new RegExp(`(${AMOUNT})\\s*\\b([A-Z]{3})\\b`);         // 1,000.00 EUR
  const symbol = new RegExp(`([$€£])\\s*(${AMOUNT})`);                  // $1,000.00
  const bare = new RegExp(AMOUNT);

  let currency = null;
  let amountText = null;
  let m;
  if ((m = t.match(before)) && CURRENCIES[m[1]]) {
    currency = CURRENCIES[m[1]];
    amountText = m[2];
  } else if ((m = t.match(after)) && CURRENCIES[m[2]]) {
    currency = CURRENCIES[m[2]];
    amountText = m[1];
  } else if ((m = t.match(symbol))) {
    currency = SYMBOLS[m[1]];
    amountText = m[2];
  } else if ((m = t.match(bare))) {
    amountText = m[0];
  } else {
    return null;
  }
  const number = parseNumber(trimTrailingSeparators(amountText));
  if (!number) return null;
  return { currency, value: number.value, ambiguous: number.ambiguous };
}

const WEIGHT_UNIT_PATTERN = 'kgs?|kgm|kilos?|kilograms?|mt|tonnes?|tons?|lbs?|t';

const WEIGHT_UNITS = {
  kg: { kg: 1 }, kgs: { kg: 1 }, kgm: { kg: 1 }, kilo: { kg: 1 }, kilos: { kg: 1 }, kilogram: { kg: 1 }, kilograms: { kg: 1 },
  mt: { kg: 1000 }, tonne: { kg: 1000 }, tonnes: { kg: 1000 },
  lb: { kg: 0.45359237 }, lbs: { kg: 0.45359237 },
  // "ton(s)" and a bare "t" can mean short or metric tons, so they are never converted silently
  t: { ambiguous: true }, ton: { ambiguous: true }, tons: { ambiguous: true },
};

// Finds "<number> <unit>" in text. Returns { value, unit, kg, ambiguous } or null.
function parseWeight(text) {
  const m = String(text).match(new RegExp(`(${AMOUNT})\\s*(${WEIGHT_UNIT_PATTERN})\\b`, 'i'));
  if (!m) return null;
  const unit = m[2].toLowerCase();
  const number = parseNumber(trimTrailingSeparators(m[1]));
  if (!number) return null;
  const rule = WEIGHT_UNITS[unit];
  if (rule.ambiguous) return { value: number.value, unit: m[2], kg: null, ambiguous: true };
  return { value: number.value, unit: m[2], kg: Math.round(number.value * rule.kg * 1000) / 1000, ambiguous: number.ambiguous };
}

// ---- Containers (ISO 6346) ----

const LETTER_VALUES = (() => {
  const values = {};
  let n = 10;
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (n % 11 === 0) n++; // 11, 22 and 33 are skipped
    values[letter] = n++;
  }
  return values;
})();

// Check digit for the first 10 characters (4 letters + 6 digits).
function containerCheckDigit(first10) {
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const ch = first10[i];
    const value = /[A-Z]/.test(ch) ? LETTER_VALUES[ch] : Number(ch);
    sum += value * 2 ** i;
  }
  return (sum % 11) % 10;
}

// "msku 123456-7" -> "MSKU1234567"; returns null if it is not shaped like a container number.
function normalizeContainer(text) {
  const m = String(text).toUpperCase().match(/^([A-Z]{3}[UJZ])[\s-]?(\d{6})[\s-]?(\d)$/);
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
}

// { valid, expected } for a normalized container number.
function checkContainer(normalized) {
  const expected = containerCheckDigit(normalized.slice(0, 10));
  return { valid: expected === Number(normalized[10]), expected };
}

module.exports = { AMOUNT, WEIGHT_UNIT_PATTERN, parseDate, parseNumber, parseMoney, parseWeight, containerCheckDigit, normalizeContainer, checkContainer };
