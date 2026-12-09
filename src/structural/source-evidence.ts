import type { StructuralSymbol } from "../domain/structural.js";
import type { SymbolOutline } from "../ports/structural-index.js";

// Identifiers are matched by name. Text in a script without word boundaries
// (Chinese, Japanese, Korean) lives in comments, so queries in those scripts
// are matched against source text as overlapping two-character terms.
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

// One bit per term in a 32-bit mask.
export const MAX_SOURCE_TERMS = 30;

// No CJK term starts below Hangul Jamo, so most source characters are skipped
// after one comparison.
const FIRST_CJK_CODE_UNIT = 0x1100;
const MAX_LEADING_COMMENT_LINES = 60;
// A comment wraps, so terms within this many consecutive lines count together.
const STATEMENT_WINDOW_LINES = 4;
// Rarity-weighted evidence at which a match counts as complete: about two terms
// that are rare in a large repository, or one specific three-character word.
const CONFIDENT_EVIDENCE = 16;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--|"""|'''|<!--)/;
const ANNOTATION_LINE = /^\s*(?:\[[^\]]*\]|@[\w.]+(?:\(.*\))?)\s*$/;
const CONTAINER_KINDS = new Set<StructuralSymbol["kind"]>([
  "file",
  "module",
  "class",
  "interface",
  "struct",
  "record",
  "type",
  "enum",
]);

/** A symbol given either in full or as the outline a reader returns. */
export type EvidenceSymbol = Pick<StructuralSymbol, "id" | "kind" | "span"> | SymbolOutline;

function outlineOf(symbol: EvidenceSymbol): SymbolOutline {
  if (!("span" in symbol)) return symbol;
  return {
    id: symbol.id,
    name: "",
    kind: symbol.kind,
    startLine: symbol.span.startLine,
    endLine: symbol.span.endLine,
  };
}

/**
 * Evidence one symbol collected: every matched term, and the terms matched on
 * each line as alternating line number and term mask, in line order.
 */
export interface SymbolTermEvidence {
  union: number;
  lines: number[];
}

/** Query terms prepared for a single pass over source text. */
export interface SourceTermMatcher {
  terms: readonly string[];
  firstCodeUnits: Uint8Array;
  pairBits: Map<number, number>;
  longTerms: Array<{ term: string; bit: number }>;
}

/** Overlapping two-character terms from every CJK run in a query, in first-seen order. */
export function cjkBigrams(value: string): string[] {
  const terms = new Set<string>();
  for (const run of value.match(CJK_RUN) ?? []) {
    const characters = [...run];
    for (let index = 0; index + 1 < characters.length; index += 1) {
      terms.add(`${characters[index]}${characters[index + 1]}`);
      if (terms.size >= MAX_SOURCE_TERMS) return [...terms];
    }
  }
  return [...terms];
}

/**
 * Every two-character term a text can match: the adjacent pairs of each CJK
 * run. A text contains a term of `cjkBigrams` exactly when the term is in this
 * list, so an index of these terms tells which files a question can match.
 */
export function sourceTermsOf(source: string): string[] {
  const terms = new Set<string>();
  for (const run of source.match(CJK_RUN) ?? []) {
    let previous: string | null = null;
    for (const character of run) {
      if (previous !== null) terms.add(`${previous}${character}`);
      previous = character;
    }
  }
  return [...terms];
}

/** A run of name characters longer than this is generated text, not a word, and is not stored. */
export const MAX_SOURCE_WORD_CHARACTERS = 64;
const SOURCE_WORD = /^[A-Za-z0-9_]+$/;

/**
 * Stands in the words of a text for a run of name characters too long to be
 * stored. A search for a part of a word cannot rule such a text out, so it
 * reads every text that holds this term.
 */
export const SOURCE_LONG_RUN_TERM = "*";

/** Whether an index of `sourceWordsOf` can tell which files hold the word. */
export function isSourceWord(word: string): boolean {
  return word.length <= MAX_SOURCE_WORD_CHARACTERS && SOURCE_WORD.test(word);
}

function isNameCodeUnit(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) || code === 0x5f;
}

/**
 * Every word of a text: each longest run of ASCII letters, digits, and
 * underscores of at most `MAX_SOURCE_WORD_CHARACTERS` characters, a number
 * as much as a name. A text holds a word of `isSourceWord` between two
 * characters that are not of that kind exactly when the word is in this
 * list, so an index of these words tells which files a search for a whole
 * word can match, and which files hold a word that a part of a word is in.
 *
 * A text with a longer run also yields `SOURCE_LONG_RUN_TERM`: what that run
 * holds is not known.
 */
export function sourceWordsOf(source: string): string[] {
  const words = new Set<string>();
  let start = -1;
  for (let index = 0; index <= source.length; index += 1) {
    if (index < source.length && isNameCodeUnit(source.charCodeAt(index))) {
      if (start < 0) start = index;
      continue;
    }
    if (start < 0) continue;
    words.add(
      index - start <= MAX_SOURCE_WORD_CHARACTERS ? source.slice(start, index) : SOURCE_LONG_RUN_TERM,
    );
    start = -1;
  }
  return [...words];
}

export function createSourceTermMatcher(terms: readonly string[]): SourceTermMatcher {
  const firstCodeUnits = new Uint8Array(65_536);
  const pairBits = new Map<number, number>();
  const longTerms: Array<{ term: string; bit: number }> = [];
  terms.slice(0, MAX_SOURCE_TERMS).forEach((term, index) => {
    const bit = 1 << index;
    if (term.length === 2) {
      const first = term.charCodeAt(0);
      firstCodeUnits[first] = 1;
      const key = first * 65_536 + term.charCodeAt(1);
      pairBits.set(key, (pairBits.get(key) ?? 0) | bit);
    } else if (term.length > 2) {
      // Characters outside the Basic Multilingual Plane take two code units each.
      longTerms.push({ term, bit });
    }
  });
  return { terms, firstCodeUnits, pairBits, longTerms };
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let index = source.indexOf("\n"); index >= 0; index = source.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

function lineNumberAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

function contains(outer: SymbolOutline, inner: SymbolOutline): boolean {
  return outer.startLine <= inner.startLine && outer.endLine >= inner.endLine;
}

function innermostSymbol(
  symbols: readonly SymbolOutline[],
  line: number,
): SymbolOutline | null {
  let best: SymbolOutline | null = null;
  let bestSize = Number.POSITIVE_INFINITY;
  for (const symbol of symbols) {
    if (symbol.startLine > line || symbol.endLine < line) continue;
    const size = symbol.kind === "file"
      ? Number.MAX_SAFE_INTEGER
      : symbol.endLine - symbol.startLine;
    if (size < bestSize) {
      best = symbol;
      bestSize = size;
    }
  }
  return best;
}

/** Offsets and term masks of every term occurrence, as alternating values in offset order. */
function termOccurrences(source: string, matcher: SourceTermMatcher): number[] {
  const { firstCodeUnits, pairBits, longTerms } = matcher;
  const found: number[] = [];
  for (let index = 0, last = source.length - 1; index < last; index += 1) {
    const first = source.charCodeAt(index);
    if (first < FIRST_CJK_CODE_UNIT || firstCodeUnits[first] === 0) continue;
    const bit = pairBits.get(first * 65_536 + source.charCodeAt(index + 1));
    if (bit !== undefined) found.push(index, bit);
  }
  if (longTerms.length === 0) return found;
  const extra: Array<[number, number]> = [];
  for (const { term, bit } of longTerms) {
    for (let at = source.indexOf(term); at >= 0; at = source.indexOf(term, at + 1)) {
      extra.push([at, bit]);
    }
  }
  if (extra.length === 0) return found;
  for (let index = 0; index < found.length; index += 2) {
    extra.push([found[index] ?? 0, found[index + 1] ?? 0]);
  }
  extra.sort((left, right) => left[0] - right[0]);
  return extra.flat();
}

/**
 * Records which terms occur in each symbol of one file.
 *
 * A match belongs to the innermost symbol containing its line. A comment line
 * that sits directly above a declaration, with only comments, blank lines, or
 * annotations between them, belongs to that declaration instead; this is how
 * documentation comments, which precede a symbol's span, reach their symbol.
 *
 * The symbols may be given as a function, which is called only when the source
 * contains a term, so a caller reading from a store skips files without one.
 */
export function collectTermEvidence(
  fileSymbols: readonly EvidenceSymbol[] | (() => readonly EvidenceSymbol[]),
  source: string,
  matcher: SourceTermMatcher,
  evidence: Map<string, SymbolTermEvidence>,
): void {
  const occurrences = termOccurrences(source, matcher);
  if (occurrences.length === 0) return;

  const symbols = (typeof fileSymbols === "function" ? fileSymbols() : fileSymbols)
    .map(outlineOf);
  const starts = lineStarts(source);
  const textOf = (line: number): string =>
    source.slice(starts[line - 1] ?? source.length, starts[line] ?? source.length);
  const declarations = symbols
    .filter((symbol) => symbol.kind !== "file")
    .sort((left, right) => left.startLine - right.startLine);

  const documentedSymbol = (line: number, container: SymbolOutline | null): SymbolOutline | null => {
    if (container !== null && !CONTAINER_KINDS.has(container.kind)) return null;
    if (!COMMENT_LINE.test(textOf(line))) return null;
    let low = 0;
    let high = declarations.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((declarations[middle]?.startLine ?? 0) > line) high = middle;
      else low = middle + 1;
    }
    const next = declarations[low];
    if (next === undefined || next.startLine - line > MAX_LEADING_COMMENT_LINES) return null;
    if (container !== null && container.kind !== "file" && !contains(container, next)) return null;
    for (let between = line + 1; between < next.startLine; between += 1) {
      const text = textOf(between);
      if (text.trim() === "" || COMMENT_LINE.test(text) || ANNOTATION_LINE.test(text)) continue;
      return null;
    }
    return next;
  };

  let currentLine = 0;
  let currentOwner: string | null = null;
  let currentMask = 0;
  const flush = (): void => {
    if (currentOwner === null || currentMask === 0) return;
    const entry = evidence.get(currentOwner) ?? { union: 0, lines: [] };
    entry.union |= currentMask;
    entry.lines.push(currentLine, currentMask);
    evidence.set(currentOwner, entry);
  };
  for (let index = 0; index < occurrences.length; index += 2) {
    const line = lineNumberAt(starts, occurrences[index] ?? 0);
    if (line !== currentLine) {
      flush();
      const container = innermostSymbol(symbols, line);
      currentLine = line;
      currentOwner = (documentedSymbol(line, container) ?? container)?.id ?? null;
      currentMask = 0;
    }
    currentMask |= occurrences[index + 1] ?? 0;
  }
  flush();
}

/**
 * Turns collected evidence into a score between 0 and 1 per symbol.
 *
 * Terms are weighted by rarity across symbols. Half of a symbol's weight comes
 * from the terms it matched anywhere and half from its best few consecutive
 * lines, so a long symbol with scattered matches ranks below one whose comment
 * states the query. Scores are relative to the best symbol, which keeps
 * question words and the meaningless pairs that overlap word boundaries from
 * diluting a match, and the best symbol only reaches 1 when its own evidence is
 * substantial.
 */
export function scoreTermEvidence(
  evidence: ReadonlyMap<string, SymbolTermEvidence>,
  terms: readonly string[],
  symbolCount: number,
): Map<string, number> {
  const frequency = new Array<number>(terms.length).fill(0);
  for (const entry of evidence.values()) {
    for (let index = 0; index < terms.length; index += 1) {
      if ((entry.union & (1 << index)) !== 0) frequency[index] = (frequency[index] ?? 0) + 1;
    }
  }
  const weights = frequency.map((count) =>
    count === 0 ? 0 : Math.log((symbolCount + 1) / (count + 1)) + 1,
  );
  const weightOf = (mask: number): number => {
    let matched = 0;
    for (let index = 0; index < terms.length; index += 1) {
      if ((mask & (1 << index)) !== 0) matched += weights[index] ?? 0;
    }
    return matched;
  };
  const raw = new Map<string, number>();
  let best = 0;
  for (const [symbolId, entry] of evidence) {
    let bestStatement = 0;
    for (let start = 0; start < entry.lines.length; start += 2) {
      const firstLine = entry.lines[start] ?? 0;
      let mask = 0;
      for (
        let index = start;
        index < entry.lines.length && (entry.lines[index] ?? 0) - firstLine < STATEMENT_WINDOW_LINES;
        index += 2
      ) {
        mask |= entry.lines[index + 1] ?? 0;
      }
      bestStatement = Math.max(bestStatement, weightOf(mask));
    }
    const value = 0.5 * weightOf(entry.union) + 0.5 * bestStatement;
    raw.set(symbolId, value);
    best = Math.max(best, value);
  }
  const scale = Math.max(best, CONFIDENT_EVIDENCE);
  const scores = new Map<string, number>();
  for (const [symbolId, value] of raw) {
    if (value > 0) scores.set(symbolId, value / scale);
  }
  return scores;
}
