'use strict';

const { parentPort } = require('node:worker_threads');

function firstBoundary(ends, length) {
  let low = 0, high = ends.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ends[middle] < length) low = middle + 1;
    else high = middle;
  }
  return low;
}

function matchBoundaries(patterns, text, ends) {
  // Service-supplied ends are sorted UTF-16 offsets. Keep the direct-call
  // semantics of slice/indexOf for other inputs instead of guessing.
  const sorted = typeof text === 'string' && Array.isArray(ends) && ends.every((end, i) =>
    Number.isInteger(end) && end >= 0 && end <= text.length && (!i || ends[i - 1] <= end))
    && Array.isArray(patterns) && patterns.every(item => item.literal === undefined || typeof item.literal === 'string');
  const boundaries = sorted ? ends : [...ends];
  let lastBoundary = boundaries.length - 1, literal = null;
  const regexp = [];
  if (sorted && ends.length) {
    const lastText = text.slice(0, ends[lastBoundary]);
    patterns.forEach((item, caseIndex) => {
      if (item.literal === undefined) { regexp.push(caseIndex); return; }
      const index = lastText.indexOf(item.literal);
      if (index < 0) return;
      const boundary = firstBoundary(ends, index + item.literal.length);
      if (boundary > lastBoundary || (boundary === lastBoundary && literal && index >= literal.index)) return;
      literal = { index, text: item.literal, value: item.literal, caseIndex };
      lastBoundary = boundary;
    });
    if (!regexp.length) return literal;
  } else {
    // Older callers could supply any iterable for ends.
    for (let i = 0; i < patterns.length; i++) regexp.push(i);
  }

  // A successful literal limits how far to scan, not which regexps to run on
  // its boundary. A transient match or empty delimiter there still counts.
  for (let boundary = 0; boundary <= lastBoundary; boundary++) {
    const unread = text.slice(0, boundaries[boundary]);
    let selected = boundary === lastBoundary ? literal : null;
    for (const caseIndex of regexp) {
      const item = patterns[caseIndex];
      let match;
      if (item.literal !== undefined) {
        const index = unread.indexOf(item.literal);
        if (index !== -1) match = { index, text: item.literal, value: item.literal };
      } else {
        const found = item.regex.exec(unread);
        if (found) {
          if (!found[0].length) throw new Error('empty delimiter');
          match = { index: found.index, text: found[0], value: found[1] ?? found[0] };
        }
      }
      if (match && (!selected || match.index < selected.index ||
          (match.index === selected.index && caseIndex < selected.caseIndex))) selected = { ...match, caseIndex };
    }
    if (selected) return selected;
  }
  return null;
}

parentPort.on('message', ({ id, patterns, text, ends }) => {
  try { parentPort.postMessage({ type: 'result', id, match: matchBoundaries(patterns, text, ends) }); }
  catch {
    // Do not propagate pattern text, received text or native exception messages.
    parentPort.postMessage({ type: 'result', id, invalid: true });
  }
});
