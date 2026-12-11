'use strict';

// Groups a page's words into lines, and splits each line into "segments" at wide gaps.
// Forms often put two columns on one text line ("Shipper:        Consignee:"), so a line
// becomes several segments that can each be a label or a value.

function median(numbers) {
  if (numbers.length === 0) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const mean = (numbers) => numbers.reduce((sum, n) => sum + n, 0) / (numbers.length || 1);

function makeSegment(words, lineIndex) {
  return {
    text: words.map((w) => w.text).join(' '),
    words,
    x0: Math.min(...words.map((w) => w.x0)),
    y0: Math.min(...words.map((w) => w.y0)),
    x1: Math.max(...words.map((w) => w.x1)),
    y1: Math.max(...words.map((w) => w.y1)),
    conf: mean(words.map((w) => w.conf)),
    lineIndex,
  };
}

// Returns { lines, wordHeight }. Each line: { index, y0, y1, segments }.
function buildLines(page) {
  const words = [...page.words].sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const wordHeight = median(words.map((w) => w.y1 - w.y0)) || 10;

  const rawLines = [];
  for (const word of words) {
    const centre = (word.y0 + word.y1) / 2;
    const current = rawLines[rawLines.length - 1];
    if (current && Math.abs(centre - current.centre) <= wordHeight * 0.6) {
      current.words.push(word);
      current.centre = mean(current.words.map((w) => (w.y0 + w.y1) / 2));
    } else {
      rawLines.push({ words: [word], centre });
    }
  }

  const gapLimit = wordHeight * 1.8;
  const lines = rawLines.map((raw, index) => {
    const ordered = [...raw.words].sort((a, b) => a.x0 - b.x0);
    const groups = [[ordered[0]]];
    for (let i = 1; i < ordered.length; i++) {
      const gap = ordered[i].x0 - ordered[i - 1].x1;
      if (gap > gapLimit) groups.push([ordered[i]]);
      else groups[groups.length - 1].push(ordered[i]);
    }
    const segments = groups.map((group) => makeSegment(group, index));
    return {
      index,
      y0: Math.min(...segments.map((s) => s.y0)),
      y1: Math.max(...segments.map((s) => s.y1)),
      segments,
    };
  });
  return { lines, wordHeight };
}

module.exports = { buildLines, mean };
