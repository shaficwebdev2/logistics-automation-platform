'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDate, parseNumber, parseMoney, parseWeight, containerCheckDigit, normalizeContainer, checkContainer } = require('../src/parsers');

test('dates: common written formats', () => {
  assert.deepEqual(parseDate('Date of Issue: February 12, 2026'), { iso: '2026-02-12' });
  assert.deepEqual(parseDate('20-MAR-2026'), { iso: '2026-03-20' });
  assert.deepEqual(parseDate('15 April 2026'), { iso: '2026-04-15' });
  assert.deepEqual(parseDate('2026-02-12'), { iso: '2026-02-12' });
  assert.deepEqual(parseDate('12.02.2026'), { iso: '2026-02-12' });
});

test('dates: slash dates are only accepted when they cannot be read two ways', () => {
  assert.deepEqual(parseDate('25/02/2026'), { iso: '2026-02-25' });
  assert.deepEqual(parseDate('02/25/2026'), { iso: '2026-02-25' });
  assert.deepEqual(parseDate('03/04/2026'), { ambiguous: true });
  assert.deepEqual(parseDate('05/05/2026'), { iso: '2026-05-05' });
});

test('dates: impossible dates and non-dates are rejected', () => {
  assert.equal(parseDate('31 February 2026'), null);
  assert.equal(parseDate('no date here'), null);
});

test('numbers: separators', () => {
  assert.deepEqual(parseNumber('1,234.56'), { value: 1234.56, ambiguous: false });
  assert.deepEqual(parseNumber('1.234,56'), { value: 1234.56, ambiguous: false });
  assert.deepEqual(parseNumber("1'234.50"), { value: 1234.5, ambiguous: false });
  assert.deepEqual(parseNumber('1 234,50'), { value: 1234.5, ambiguous: false });
  assert.deepEqual(parseNumber('50,000'), { value: 50000, ambiguous: false });
  assert.deepEqual(parseNumber('1,234,567'), { value: 1234567, ambiguous: false });
  assert.deepEqual(parseNumber('12,5'), { value: 12.5, ambiguous: false });
  assert.deepEqual(parseNumber('198.0'), { value: 198, ambiguous: false });
});

test('numbers: 1.200 is ambiguous and malformed input is rejected', () => {
  assert.equal(parseNumber('24.200').ambiguous, true);
  assert.equal(parseNumber('1.234.56'), null);
  assert.equal(parseNumber('12,34,567'), null);
  assert.equal(parseNumber('abc'), null);
});

test('money: currency and amount in prose', () => {
  assert.deepEqual(parseMoney('is EUR 248,054.76.'), { currency: 'EUR', value: 248054.76, ambiguous: false });
  assert.deepEqual(parseMoney('USD 1,500.00'), { currency: 'USD', value: 1500, ambiguous: false });
  assert.deepEqual(parseMoney('$ 99.50'), { currency: 'USD', value: 99.5, ambiguous: false });
  assert.deepEqual(parseMoney('12.500,00 EUR'), { currency: 'EUR', value: 12500, ambiguous: false });
  assert.equal(parseMoney('no amount'), null);
});

test('weights: units are converted, unclear units are flagged', () => {
  assert.deepEqual(parseWeight('198.0 KG'), { value: 198, unit: 'KG', kg: 198, ambiguous: false });
  assert.equal(parseWeight('50,000 KGS').kg, 50000);
  assert.equal(parseWeight('18,450.00 KGM').kg, 18450);
  assert.equal(parseWeight('12.5 MT').kg, 12500);
  assert.equal(parseWeight('100 LB').kg, 45.359);
  assert.equal(parseWeight('5 TONS').ambiguous, true);
  assert.equal(parseWeight('24.200 KG').ambiguous, true);
  assert.equal(parseWeight('12500'), null);
});

test('containers: ISO 6346 check digit (CSQU3054383 is the standard worked example)', () => {
  assert.equal(containerCheckDigit('CSQU305438'), 3);
  assert.deepEqual(checkContainer('CSQU3054383'), { valid: true, expected: 3 });
  assert.deepEqual(checkContainer('CSQU3054384'), { valid: false, expected: 3 });
});

test('containers: spaces, dashes and case are normalized; other shapes are rejected', () => {
  assert.equal(normalizeContainer('csqu 305438-3'), 'CSQU3054383');
  assert.equal(normalizeContainer('MAEU-4578901'), 'MAEU4578901');
  assert.equal(normalizeContainer('CSQX3054383'), null);
  assert.equal(normalizeContainer('CSQU305438'), null);
});

test('numbers: a leading zero means decimal, not thousands', () => {
  assert.deepEqual(parseNumber('0,500'), { value: 0.5, ambiguous: false });
  assert.deepEqual(parseNumber('0.500'), { value: 0.5, ambiguous: false });
});

test('money and weights do not swallow a neighbouring number', () => {
  assert.equal(parseMoney('Total EUR 1,000.00 50 items').value, 1000);
  assert.equal(parseWeight('5,000 bags 50,000 KG').kg, 50000);
  assert.equal(parseMoney('1 234,50 EUR').value, 1234.5);
});

test('numbers: a space with no decimal part is ambiguous (could be two numbers side by side)', () => {
  assert.equal(parseNumber('477 477').ambiguous, true);
  assert.equal(parseNumber('12 500').ambiguous, true);
  assert.equal(parseWeight('20 603 KGS').ambiguous, true);
  assert.equal(parseNumber('1 234,50').ambiguous, false); // the decimal part settles it
});

test('containers: check digits match published examples from independent sources', () => {
  // ECMU 465749 -> 6 (BIC calculator example); MSKU3881107 (Wolfram blog); TEXU3070079 valid and TEXU3070070 not (container-validator docs)
  assert.equal(containerCheckDigit('ECMU465749'), 6);
  assert.equal(checkContainer('MSKU3881107').valid, true);
  assert.equal(checkContainer('TEXU3070079').valid, true);
  assert.deepEqual(checkContainer('TEXU3070070'), { valid: false, expected: 9 });
});
