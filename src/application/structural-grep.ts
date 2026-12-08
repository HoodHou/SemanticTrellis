import { performance } from "node:perf_hooks";
import {
  STRUCTURAL_SYMBOL_KINDS,
  type SourceContext,
  type StructuralGrepGroup,
  type StructuralGrepResult,
  type StructuralSymbolKind,
} from "../domain/structural.js";
import { loadGraph } from "../infrastructure/project-store.js";
import {
  readVerifiedSource,
  SourceHashMismatchError,
} from "../infrastructure/source-cache.js";
import type {
  IndexedFile,
  StructuralIndexReader,
  SymbolOutline,
} from "../ports/structural-index.js";
import { BoundedBest } from "../structural/bounded-best.js";
import { buildStructuralIndex, withStructuralIndex } from "./structure.js";

export interface StructuralGrepOptions {
  fixed?: boolean;
  ignoreCase?: boolean;
  pathPrefix?: string;
  symbolKinds?: readonly string[];
  limit?: number;
  refresh?: boolean;
  repairStale?: boolean;
  contextLines?: number;
  includeBody?: boolean;
  maxSourceCharacters?: number;
  maxHitsPerGroup?: number;
}

// Files read and searched together. Only this many sources are held at once.
const FILE_WINDOW = 16;
const RETAINED_SOURCE_FILES = 16;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertSafeRegularExpression(pattern: string): void {
  if (pattern.length > 256) throw new Error("Regular expression exceeds the 256-character safety limit.");
  const nestedQuantifier = /\((?:[^()]|\\.)*[*+](?:[^()]|\\.)*\)\s*(?:[*+]|\{\d*,?\d*\})/;
  if (nestedQuantifier.test(pattern) || /(?:\.\*){2,}|(?:\.\+){2,}/.test(pattern)) {
    throw new Error(
      "Regular expression contains a potentially catastrophic nested quantifier. Use fixed search or simplify the pattern.",
    );
  }
}

function normalizePrefix(value: string | undefined): string | null {
  if (value === undefined) return null;
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return normalized || null;
}

function symbolKindFilter(values: readonly string[] | undefined): Set<StructuralSymbolKind> | null {
  if (values === undefined || values.length === 0) return null;
  const accepted = new Set<string>(STRUCTURAL_SYMBOL_KINDS);
  const kinds = new Set<StructuralSymbolKind>();
  for (const value of values) {
    const kind = value.trim();
    if (!accepted.has(kind)) throw new Error(`Unknown symbol kind: ${kind}`);
    kinds.add(kind as StructuralSymbolKind);
  }
  return kinds;
}

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./i.test(path.replace(/\\/g, "/"));
}

function isSyntheticTestCallback(group: StructuralGrepGroup): boolean {
  return group.symbolKind === "callback" &&
    /^(?:it|test|describe|beforeEach|afterEach|beforeAll|afterAll)\b/.test(group.symbolName);
}

function grepRank(group: StructuralGrepGroup): number {
  let score = group.inDegree * 1_000 + group.totalHits;
  if (isTestPath(group.path)) score *= 0.25;
  if (isSyntheticTestCallback(group)) score *= 0.2;
  return score;
}

// Constructs that can match a line break or look beyond the line they are on:
// lookarounds, negated classes, and escapes for whitespace, non-word,
// non-digit, or an encoded character. A pattern with none of them matches a
// line exactly when it matches inside that line of the whole text.
const CROSSING_CONSTRUCT = /\(\?<?[=!]|\[\^|\\[sWDncxu]/;
// Line feed, carriage return, line separator, and paragraph separator.
const LINE_BREAKS = [0x0a, 0x0d, 0x2028, 0x2029].map((code) => String.fromCharCode(code));

function mayCrossLines(pattern: string): boolean {
  return CROSSING_CONSTRUCT.test(pattern) ||
    LINE_BREAKS.some((character) => pattern.includes(character));
}

/**
 * A test for the whole text of a file that is false only when no line can
 * match, or null when the pattern has to be tried line by line.
 */
function wholeTextTest(pattern: string, fixed: boolean, ignoreCase: boolean): RegExp | null {
  if (fixed) return new RegExp(escapeRegExp(pattern), ignoreCase ? "i" : "");
  if (mayCrossLines(pattern)) return null;
  // With the multiline flag, ^ and $ hold at the same places as on one line.
  return new RegExp(pattern, ignoreCase ? "im" : "m");
}

/**
 * The innermost symbol on a line: a declaration before the file symbol, then
 * the shortest span, then the latest start, then the first one listed.
 */
function containingSymbol(symbols: SymbolOutline[], line: number): SymbolOutline {
  let selected: SymbolOutline | undefined;
  for (const symbol of symbols) {
    if (symbol.startLine > line || symbol.endLine < line) continue;
    if (selected === undefined) {
      selected = symbol;
      continue;
    }
    const selectedIsFile = selected.kind === "file";
    if (selectedIsFile !== (symbol.kind === "file")) {
      if (selectedIsFile) selected = symbol;
      continue;
    }
    const size = symbol.endLine - symbol.startLine;
    const selectedSize = selected.endLine - selected.startLine;
    if (size < selectedSize || (size === selectedSize && symbol.startLine > selected.startLine)) {
      selected = symbol;
    }
  }
  selected ??= symbols.find((symbol) => symbol.kind === "file");
  if (selected === undefined) throw new Error("Structural contribution has no file symbol.");
  return selected;
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  transform: (value: T) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) {
      const index = next;
      next += 1;
      const value = values[index];
      if (value !== undefined) output[index] = await transform(value);
    }
  }));
  return output;
}

function takeContext(
  lines: string[],
  requestedStartLine: number,
  requestedEndLine: number,
  remainingCharacters: number,
): { context: SourceContext | undefined; used: number } {
  if (remainingCharacters <= 0) return { context: undefined, used: 0 };
  const startLine = Math.max(1, requestedStartLine);
  const endLine = Math.min(lines.length, Math.max(startLine, requestedEndLine));
  const complete = lines.slice(startLine - 1, endLine).join("\n");
  const text = complete.slice(0, remainingCharacters);
  return {
    context: {
      startLine,
      endLine,
      text,
      truncated: text.length < complete.length,
    },
    used: text.length,
  };
}

/** A group plus what is needed to rank it and to read its source later. */
interface RankedGroup {
  group: StructuralGrepGroup;
  hash: string;
  bodyStartLine: number;
  bodyEndLine: number;
  sequence: number;
}

/** Running totals and the best groups of one class of matches. */
class GroupBucket {
  totalHits = 0;
  symbolAttributed = 0;
  curatedAttributed = 0;
  groups = 0;
  private readonly best: BoundedBest<RankedGroup>;

  constructor(limit: number) {
    // At most `limit` groups can be returned, because each contributes a hit.
    this.best = new BoundedBest<RankedGroup>(limit, (left, right) =>
      grepRank(right.group) - grepRank(left.group) ||
      right.group.inDegree - left.group.inDegree ||
      right.group.totalHits - left.group.totalHits ||
      left.group.path.localeCompare(right.group.path) ||
      left.sequence - right.sequence,
    );
  }

  add(ranked: RankedGroup): void {
    const group = ranked.group;
    this.groups += 1;
    this.totalHits += group.totalHits;
    if (group.symbolKind !== "file") this.symbolAttributed += group.totalHits;
    if (group.curatedNodeIds.length > 0) this.curatedAttributed += group.totalHits;
    this.best.offer(ranked);
  }

  ranked(): RankedGroup[] {
    return this.best.values();
  }
}

/** First and last line of a part of a file. */
export type LineSpan = readonly [number, number];

/** What a use case that searches inside its own read of the index may ask for. */
export interface IndexedGrepOptions extends StructuralGrepOptions {
  /** Lines to leave out, by repository-relative path. */
  skipSpans?: ReadonlyMap<string, readonly LineSpan[]> | undefined;
  /** Count a line once however often it matches. */
  oncePerLine?: boolean | undefined;
  /**
   * Leaves out a match the caller does not accept, given its line, where the
   * match starts in it, and its length.
   */
  accept?: ((line: string, start: number, length: number) => boolean) | undefined;
}

/**
 * Searches the source of every indexed file through a reader the caller
 * holds. The index is neither refreshed nor repaired: a file that changed
 * after it was indexed fails with `SourceHashMismatchError`.
 */
export async function grepIndex(
  root: string,
  pattern: string,
  index: StructuralIndexReader,
  options: IndexedGrepOptions,
): Promise<StructuralGrepResult> {
  const queryStarted = performance.now();
  const fixed = options.fixed ?? true;
  const ignoreCase = options.ignoreCase ?? false;
  const prefix = normalizePrefix(options.pathPrefix);
  const kinds = symbolKindFilter(options.symbolKinds);
  const limit = Math.max(1, Math.floor(options.limit ?? 2_000));
  const maxHitsPerGroup = Math.max(1, Math.min(limit, Math.floor(options.maxHitsPerGroup ?? 50)));
  const contextLines = Math.max(0, Math.min(20, Math.floor(options.contextLines ?? 0)));
  let expression: RegExp;
  let anywhere: RegExp | null;
  try {
    if (!fixed) assertSafeRegularExpression(pattern);
    expression = new RegExp(fixed ? escapeRegExp(pattern) : pattern, ignoreCase ? "gi" : "g");
    anywhere = wholeTextTest(pattern, fixed, ignoreCase);
  } catch (error) {
    throw new Error(`Invalid or unsafe regular expression: ${error instanceof Error ? error.message : String(error)}`);
  }

  const graph = await loadGraph(root);
  const curatedByPath = new Map<string, string[]>();
  for (const node of graph.nodes) {
    for (const source of node.sources) {
      const values = curatedByPath.get(source.path) ?? [];
      values.push(node.id);
      curatedByPath.set(source.path, values);
    }
  }

  // Tests and production are ranked apart unless the caller asked for tests:
  // test groups are returned only when no production group matched.
  const preserveTests = (prefix !== null && isTestPath(prefix)) || kinds?.has("callback") === true;
  const production = new GroupBucket(limit);
  const tests = new GroupBucket(limit);
  let sequence = 0;
  let filesSearched = 0;

  const searchFile = (file: IndexedFile, source: string): void => {
    // Most files hold no match. One test of the whole text skips them without
    // splitting it into lines; a pattern that could match across a line break
    // has no such test and is tried on every line.
    if (anywhere !== null && !anywhere.test(source)) return;
    const lines = source.split(/\r?\n/);
    const curatedNodeIds = [...new Set(curatedByPath.get(file.path) ?? [])].sort();
    const groups = new Map<string, RankedGroup>();
    const symbolOfLine = new Map<number, SymbolOutline>();
    const skipped = options.skipSpans?.get(file.path);
    let symbols: SymbolOutline[] | null = null;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const text = lines[lineIndex] ?? "";
      expression.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = expression.exec(text)) !== null) {
        if (skipped?.some(([first, last]) => lineIndex + 1 >= first && lineIndex + 1 <= last)) break;
        if (options.accept !== undefined && !options.accept(text, match.index, match[0].length)) {
          if (match[0] === "") expression.lastIndex += 1;
          continue;
        }
        if (symbols === null) {
          // The symbols are read only for a file that matches, together with
          // the hash they belong to.
          const current = index.snapshot(() => ({
            file: index.file(file.path),
            symbols: index.symbolOutlines(file.path),
          }));
          if (current.file?.hash !== file.hash) {
            throw new SourceHashMismatchError(file.path, file.hash, current.file?.hash ?? "");
          }
          symbols = current.symbols;
        }
        let symbol = symbolOfLine.get(lineIndex);
        if (symbol === undefined) {
          symbol = containingSymbol(symbols, lineIndex + 1);
          symbolOfLine.set(lineIndex, symbol);
        }
        if (kinds !== null && !kinds.has(symbol.kind)) {
          if (match[0] === "") expression.lastIndex += 1;
          continue;
        }
        let ranked = groups.get(symbol.id);
        if (ranked === undefined) {
          const declared = symbols.find((candidate) => candidate.id === symbol.id) ?? symbol;
          ranked = {
            group: {
              path: file.path,
              symbolId: symbol.id,
              symbolName: symbol.name,
              symbolKind: symbol.kind,
              inDegree: 0,
              curatedNodeIds,
              totalHits: 0,
              truncatedHits: 0,
              hits: [],
            },
            hash: file.hash,
            bodyStartLine: declared.startLine,
            bodyEndLine: declared.endLine,
            sequence: 0,
          };
          groups.set(symbol.id, ranked);
        }
        ranked.group.totalHits += 1;
        if (ranked.group.hits.length < maxHitsPerGroup) {
          ranked.group.hits.push({
            line: lineIndex + 1,
            column: match.index + 1,
            matchLength: match[0].length,
            text: text.trim(),
          });
        }
        if (options.oncePerLine === true) break;
        if (match[0] === "") expression.lastIndex += 1;
      }
    }
    if (groups.size === 0) return;
    const inDegree = index.inDegrees([...groups.keys()]);
    for (const ranked of groups.values()) {
      ranked.group.inDegree = inDegree.get(ranked.group.symbolId) ?? 0;
      ranked.sequence = sequence;
      sequence += 1;
      const test = isTestPath(ranked.group.path) || isSyntheticTestCallback(ranked.group);
      (preserveTests || !test ? production : tests).add(ranked);
    }
  };

  let after: string | null = null;
  for (;;) {
    const page = index.filePage(after, FILE_WINDOW, prefix);
    if (page.length === 0) break;
    const sources = await mapWithConcurrency(
      page,
      FILE_WINDOW,
      (file) => readVerifiedSource(root, file.path, file.hash, { sweep: true }),
    );
    page.forEach((file, position) => {
      searchFile(file, sources[position] ?? "");
    });
    filesSearched += page.length;
    after = page[page.length - 1]?.path ?? null;
  }

  const selected = production.groups > 0 ? production : tests;
  const selectedGroups: StructuralGrepGroup[] = [];
  let remainingHits = limit;
  let remainingSourceCharacters = Math.max(
    0,
    Math.min(200_000, Math.floor(options.maxSourceCharacters ?? 20_000)),
  );
  const retainedLines = new Map<string, string[]>();
  const linesOf = async (ranked: RankedGroup): Promise<string[]> => {
    // Source is reread only while there is budget left to return it.
    if (remainingSourceCharacters <= 0) return [];
    if (options.includeBody !== true && contextLines === 0) return [];
    let lines = retainedLines.get(ranked.group.path);
    if (lines === undefined) {
      lines = (await readVerifiedSource(root, ranked.group.path, ranked.hash)).split(/\r?\n/);
      if (retainedLines.size >= RETAINED_SOURCE_FILES) retainedLines.clear();
      retainedLines.set(ranked.group.path, lines);
    }
    return lines;
  };
  for (const ranked of selected.ranked()) {
    if (remainingHits <= 0) break;
    const group = ranked.group;
    const hits = group.hits.slice(0, remainingHits);
    remainingHits -= hits.length;
    const lines = await linesOf(ranked);
    const output: StructuralGrepGroup = {
      ...group,
      hits,
      truncatedHits: group.totalHits - hits.length,
    };
    if (options.includeBody === true) {
      const taken = takeContext(
        lines,
        ranked.bodyStartLine,
        ranked.bodyEndLine,
        remainingSourceCharacters,
      );
      output.sourceContext = taken.context;
      remainingSourceCharacters -= taken.used;
    }
    if (contextLines > 0) {
      for (const hit of hits) {
        const taken = takeContext(
          lines,
          hit.line - contextLines,
          hit.line + contextLines,
          remainingSourceCharacters,
        );
        hit.context = taken.context;
        remainingSourceCharacters -= taken.used;
      }
    }
    selectedGroups.push(output);
  }
  const totalHits = selected.totalHits;
  const storedHits = selectedGroups.reduce((total, group) => total + group.hits.length, 0);
  return {
    pattern,
    filesSearched,
    totalHits,
    totalGroups: selected.groups,
    groups: selectedGroups,
    truncatedHits: Math.max(0, totalHits - storedHits),
    symbolAttributionRate: totalHits === 0 ? 0 : selected.symbolAttributed / totalHits,
    curatedAttributionRate: totalHits === 0 ? 0 : selected.curatedAttributed / totalHits,
    queryDurationMs: Number((performance.now() - queryStarted).toFixed(3)),
  };
}

/** Whether a read failed because a file changed or went away after it was indexed. */
export function isStaleSourceError(error: unknown): boolean {
  return error instanceof SourceHashMismatchError ||
    (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT");
}

export async function grepStructure(
  root: string,
  pattern: string,
  options: StructuralGrepOptions = {},
): Promise<StructuralGrepResult> {
  if (!pattern) throw new Error("Search pattern must not be empty.");
  try {
    return await withStructuralIndex(
      root,
      { refresh: options.refresh === true, repairStale: options.repairStale !== false },
      (index) => grepIndex(root, pattern, index, options),
    );
  } catch (error) {
    if (options.repairStale === false || !isStaleSourceError(error)) throw error;
    await buildStructuralIndex(root);
    return withStructuralIndex(
      root,
      { refresh: false, repairStale: false },
      (index) => grepIndex(root, pattern, index, { ...options, refresh: false, repairStale: false }),
    );
  }
}
