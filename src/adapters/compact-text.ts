// The characters matched by \s in a JavaScript regular expression, which are
// also the characters String.prototype.trim removes.
function isWhitespace(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  if (code < 0xa0) return false;
  return code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff;
}

/**
 * The first `limit` characters of `source.slice(start, end)` after collapsing
 * every whitespace run to one space and trimming both ends.
 *
 * It equals `text.replace(/\s+/g, " ").trim().slice(0, limit)` but stops
 * reading once the prefix is complete, so a long declaration costs only its
 * first few lines instead of a copy of its whole body.
 */
export function compactPrefix(source: string, start: number, end: number, limit: number): string {
  let output = "";
  let segmentStart = -1;
  let pendingSpace = false;
  const stop = Math.min(end, source.length);
  for (let index = Math.max(0, start); index < stop && output.length < limit; index += 1) {
    if (isWhitespace(source.charCodeAt(index))) {
      if (segmentStart >= 0) {
        output += source.slice(segmentStart, index);
        segmentStart = -1;
        pendingSpace = true;
      }
      continue;
    }
    if (segmentStart < 0) {
      // A space is emitted only once more text follows it, which is what trim does.
      if (pendingSpace && output.length > 0) output += " ";
      pendingSpace = false;
      segmentStart = index;
    }
    if (output.length + (index + 1 - segmentStart) >= limit) {
      output += source.slice(segmentStart, index + 1);
      segmentStart = -1;
      break;
    }
  }
  if (segmentStart >= 0) output += source.slice(segmentStart, stop);
  return output.length > limit ? output.slice(0, limit) : output;
}
