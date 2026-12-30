import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { SourcePolicy } from "../domain/model.js";
import {
  STRUCTURAL_SYMBOL_KINDS,
  type LeftOutFiles,
  type SourceContext,
  type StructuralGrepGroup,
  type StructuralGrepResult,
  type StructuralSymbolKind,
} from "../domain/structural.js";
import { loadConfig, loadGraph } from "../infrastructure/project-store.js";
import {
  listRepositoryFiles,
  type RepositoryFileList,
} from "../infrastructure/repository-scanner.js";
import { SourceHashMismatchError } from "../infrastructure/source-cache.js";
import { decodeSourceText } from "../infrastructure/text-decoder.js";
import type {
  IndexedFile,
  StructuralIndexReader,
  SymbolOutline,
} from "../ports/structural-index.js";
import { BoundedBest } from "../structural/bounded-best.js";
import { pathMayHaveStructure } from "../structural/freshness.js";
import { isCallableKind } from "../structural/queries.js";
import { SOURCE_LONG_RUN_TERM, isSourceWord } from "../structural/source-evidence.js";
import { sourceNeedsOf } from "../structural/source-needs.js";
import { isStaleSourceError, readIndexedSource, staleFilesOf } from "./indexed-source.js";
import { buildStructuralIndex, leftOutFiles, withStructuralIndex } from "./structure.js";
import { RETAINED_SOURCE_FILES, sourceExcerpt } from "./source-excerpt.js";

export { isStaleSourceError };

export interface StructuralGrepOptions {
  fixed?: boolean;
  ignoreCase?: boolean;
  /** Prefer named callables, numeric dispatch sites and descriptive file headers. */
  preferDefinitions?: boolean;
  pathPrefix?: string;
  symbolKinds?: readonly string[];
  limit?: number;
  refresh?: boolean;
  repairStale?: boolean;
  /**
   * When true, files modified or deleted after indexing do not abort grep:
   * modified files are searched from disk and reported in `staleFiles`. A
   * search of an index that cannot be written always does this.
   */
  allowStale?: boolean;
  /**
   * Also search the text files that the source policy lists and no adapter
   * reads, each as one group of kind `file`. Every one of them has to be read
   * for every search. `"nearest"` therefore reads a bounded number of them,
   * from the root of the repository or of `pathPrefix` downwards, and the
   * result says when it left some out; true reads all.
   */
  includeUnindexed?: boolean | "nearest";
  contextLines?: number;
  includeBody?: boolean;
  maxSourceCharacters?: number;
  maxHitsPerGroup?: number;
  /**
   * Budget for what the result lists of its hits: the id of each group and
   * the text of each line. Returned source has its own budget. The hits that
   * do not fit are counted in `truncatedHits`.
   */
  maxHitCharacters?: number;
}

// Files read and searched together. Only this many sources are held at once.
const FILE_WINDOW = 16;
// Files whose size is asked for at once.
const STAT_CONCURRENCY = 32;
// Files asked of the index at once when it names the ones that can match.
// Each page costs a look through the term index, and their text is still
// read a window at a time.
const TERM_FILE_PAGE = 1_024;
// When more words than this hold a part of the pattern, the index is not
// asked. Finding the files of thousands of words takes tens of milliseconds,
// and a text that common has its hits in a large part of the repository.
const HOLDING_WORDS = 1_024;
// The characters of a matching line that a hit carries. A line of minified or
// generated source can be a whole file, and every match on it is a hit.
export const HIT_TEXT_CHARACTERS = 240;
// What a result lists of its hits when the caller names no budget, and the
// most a caller may ask for.
const HIT_CHARACTERS = 40_000;
const MAX_HIT_CHARACTERS = 400_000;

/**
 * The text a hit carries of its line: the line without the space around it,
 * or, of a line longer than `HIT_TEXT_CHARACTERS`, that many characters with
 * the match in their middle.
 */
function hitText(line: string, start: number, length: number): { text: string; cut: boolean } {
  const first = line.length - line.trimStart().length;
  const trimmed = line.trim();
  if (trimmed.length <= HIT_TEXT_CHARACTERS) return { text: trimmed, cut: false };
  const match = Math.min(Math.max(0, start - first), trimmed.length);
  const before = Math.max(0, Math.floor((HIT_TEXT_CHARACTERS - Math.min(length, HIT_TEXT_CHARACTERS)) / 2));
  const from = Math.max(0, Math.min(match - before, trimmed.length - HIT_TEXT_CHARACTERS));
  return { text: trimmed.slice(from, from + HIT_TEXT_CHARACTERS), cut: true };
}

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

// A search for a protocol number often finds comments in widely called code
// before the handler or its registration. Rank these before the bounded
// collector drops groups. Keep every original match, including substrings.
function entryRanker(pattern: string, ignoreCase: boolean) {
  if (/^\d{2,32}$/.test(pattern)) {
    const code = new RegExp("(?:^|\\D)" + pattern + "(?!\\d)");
    return (symbol: SymbolOutline, line: string, start: number): number => {
      if (/\d/.test(line.charAt(start - 1)) || /\d/.test(line.charAt(start + pattern.length))) return -1;
      const callable = isCallableKind(symbol.kind);
      if (callable && code.test(symbol.name)) return 2;
      if (/^\s*(?:\/\/|--|#|\/\*|\*)/.test(line)) return 0;
      const before = line.slice(Math.max(0, start - 48), start);
      if (callable && /[(,]\s*$/.test(before)) return 1;
      // A named constant or enum member can be the only link between a
      // numeric search and the command name used at all its call sites.
      // A key inside a generated row (e.g. "[42] = {id=42}") is not a
      // declaration of a command. Check the entire left hand side.
      return start <= HIT_TEXT_CHARACTERS &&
        /^\s*[a-zA-Z_$][\w.$\s]*=\s*$/.test(line.slice(0, start)) ? 1 : 0;
    };
  }
  if (!/^[a-zA-Z_$][\w$]*(?:[.:][\w$]+)*$/.test(pattern)) return undefined;
  const name = new RegExp("(?:^|[.:])" + escapeRegExp(pattern) + "$", ignoreCase ? "i" : "");
  return (symbol: SymbolOutline): number =>
    isCallableKind(symbol.kind) && name.test(symbol.name) ? 2 : 0;
}

// A file described by its opening comment may use other words in its
// function names. Offer a short index of trace targets with that hit.
function headerCallables(symbols: readonly SymbolOutline[]): string[] {
  const names: string[] = [];
  for (const symbol of symbols) {
    if (isCallableKind(symbol.kind)) {
      names.push(symbol.name + ":" + symbol.startLine);
      if (names.length === 24) break;
    }
  }
  return names;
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
  const context = sourceExcerpt(lines, startLine, endLine, remainingCharacters);
  return { context, used: context.text.length };
}

/** A group plus what is needed to rank it and to read its source later. */
interface RankedGroup {
  group: StructuralGrepGroup;
  entryRank: number;
  callables?: string[];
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
      right.entryRank - left.entryRank ||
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
  /**
   * A name that every match holds as a whole word, in the letter case given:
   * no letter, digit, or underscore stands next to it. A file whose indexed
   * text does not hold the word is then not read. The search answers for the
   * text as it was indexed, as a trace does, where it would otherwise fail on
   * a file that changed since.
   */
  word?: string | undefined;
  /**
   * Files that changed or went away after they were indexed are left out of
   * the search and added here, for a caller whose answer is about the source
   * as it was indexed. `allowStale` searches them as they are on disk instead,
   * and without either the search fails.
   */
  leaveOut?: Set<string> | undefined;
}

/**
 * The terms of the source term index of which every file that can match holds
 * one, or null when the index cannot name them and every file has to be read.
 *
 * The pattern says which texts a match holds. A whole word, in the letter
 * case given, is a term as it stands. A part of a word, or a word in any
 * letter case, is looked up in the vocabulary: the terms are then the words
 * that hold it, and with a part also the term of the files that hold a run
 * too long to be a word.
 */
function searchTerms(
  index: StructuralIndexReader,
  pattern: string,
  fixed: boolean,
  ignoreCase: boolean,
): string[] | null {
  const needs = sourceNeedsOf(pattern, fixed);
  if (needs === null) return null;
  const terms = new Set<string>();
  for (const need of needs) {
    const anyCase = ignoreCase && /[A-Za-z]/.test(need.text);
    if (need.whole) terms.add(need.text);
    if (need.whole && !anyCase) continue;
    const words = index.sourceWordsHolding(need.text, HOLDING_WORDS);
    if (words === null) return null;
    const text = anyCase ? need.text.toLowerCase() : need.text;
    for (const word of words) {
      const held = anyCase ? word.toLowerCase() : word;
      if (need.whole ? held === text : held.includes(text)) terms.add(word);
    }
    if (!need.whole) terms.add(SOURCE_LONG_RUN_TERM);
    if (terms.size > HOLDING_WORDS) return null;
  }
  return [...terms];
}

interface UnindexedList extends RepositoryFileList {
  /** The source policy it was made under. */
  policy: string;
  listedAt: number;
  /** How long it is used again. */
  reuseMs: number;
}

/** Lists of the text files outside the index, by root, path prefix, and limit. */
const unindexedLists = new Map<string, UnindexedList>();
const UNINDEXED_LISTS = 16;
/** A list is used again for at least this long. A file created since is not seen. */
const UNINDEXED_LIST_MS = 30_000;
/** And for this many times what making it took, so that listing stays a small part of the time. */
const UNINDEXED_REST_FACTOR = 10;
/**
 * What a search that includes the nearest unindexed files reads of them: at
 * most this many files, and of those the smallest until so many bytes are
 * spent. Text outside the index has no term index, so every file costs a
 * read. In a tree of 41,693 such files this takes about 75 ms, where reading
 * all of them takes 1.5 seconds at best. See ADR 0061.
 */
export const NEAREST_UNINDEXED_FILES = 2_000;
export const NEAREST_UNINDEXED_BYTES = 16 * 1024 * 1024;

/**
 * The size of a regular file, or null when there is none at the path. A
 * symbolic link is none, as in a scan: Git lists the links it tracks, and one
 * can lead out of the repository.
 */
async function regularFileSize(absolutePath: string): Promise<number | null> {
  try {
    const entry = await lstat(absolutePath);
    return entry.isFile() ? entry.size : null;
  } catch {
    return null;
  }
}

/** The text of a file, or null when it is gone, too large, a link, or not text. */
async function readDiskText(
  root: string,
  relativePath: string,
  maxFileBytes: number,
): Promise<string | null> {
  const fullPath = resolve(root, relativePath);
  const size = await regularFileSize(fullPath);
  if (size === null || size > maxFileBytes) return null;
  try {
    const raw = await readFile(fullPath);
    if (raw.subarray(0, 4096).includes(0)) return null;
    return decodeSourceText(raw);
  } catch {
    return null;
  }
}

/**
 * The files that the source policy lists and that no adapter reads, those
 * nearest the root first.
 */
async function listUnindexedFiles(
  root: string,
  source: SourcePolicy,
  git: boolean,
  prefix: string | null,
  limit: number,
): Promise<RepositoryFileList> {
  const key = [root, prefix ?? "", limit].join("\0");
  const policy = JSON.stringify(source);
  const known = unindexedLists.get(key);
  const started = performance.now();
  if (known !== undefined && known.policy === policy && started - known.listedAt < known.reuseMs) {
    return known;
  }
  const list = await listRepositoryFiles(root, source, {
    include: (path) => !pathMayHaveStructure(path),
    pathPrefix: prefix,
    limit,
    git,
  });
  const listedAt = performance.now();
  if (unindexedLists.size >= UNINDEXED_LISTS) unindexedLists.clear();
  unindexedLists.set(key, {
    ...list,
    policy,
    listedAt,
    reuseMs: Math.max(UNINDEXED_LIST_MS, (listedAt - started) * UNINDEXED_REST_FACTOR),
  });
  return list;
}

/**
 * What the configuration keeps out of the index and a search that found
 * nothing may have missed. Of the excluded directories only those count that
 * lie in the searched one, or around it.
 */
function leftOutOfSearch(index: StructuralIndexReader, prefix: string | null): LeftOutFiles {
  const header = index.header();
  if (prefix === null) return leftOutFiles(header);
  const near = Object.entries(header.excludedFiles).filter(([directory]) =>
    `${directory}/`.startsWith(`${prefix}/`) || prefix.startsWith(`${directory}/`));
  return leftOutFiles({
    unlistedFiles: header.unlistedFiles,
    excludedFiles: Object.fromEntries(near),
    excludedFilesTruncated: header.excludedFilesTruncated && near.length > 0,
  });
}

interface UnindexedSearch {
  paths: string[];
  maxFileBytes: number;
  /** Eligible files were left out. */
  truncated: boolean;
}

/** Chooses the unindexed files a search reads: all of them, or a bounded number. */
async function unindexedToSearch(
  root: string,
  git: boolean,
  prefix: string | null,
  bounded: boolean,
): Promise<UnindexedSearch> {
  const { source } = await loadConfig(root);
  const { maxFileBytes } = source;
  const list = await listUnindexedFiles(
    root,
    source,
    git,
    prefix,
    bounded ? NEAREST_UNINDEXED_FILES : Number.POSITIVE_INFINITY,
  );
  if (!bounded) return { paths: list.paths, maxFileBytes, truncated: !list.complete };

  const sizes = await mapWithConcurrency(
    list.paths,
    STAT_CONCURRENCY,
    (path) => regularFileSize(resolve(root, path)),
  );
  // A file over the limit of the policy is no source file, so it is not
  // missed. Of the others the smallest go first: configuration that people
  // write is small, and one export can be as large as a thousand such files.
  const order = list.paths
    .map((path, position) => ({ path, position, size: sizes[position] ?? null }))
    .filter((file): file is { path: string; position: number; size: number } =>
      file.size !== null && file.size <= maxFileBytes)
    .sort((left, right) => left.size - right.size || left.position - right.position);
  let bytes = 0;
  const chosen = order.filter((file) => {
    bytes += file.size;
    return bytes <= NEAREST_UNINDEXED_BYTES;
  });
  return {
    paths: chosen.sort((left, right) => left.position - right.position).map((file) => file.path),
    maxFileBytes,
    truncated: !list.complete || chosen.length < order.length,
  };
}

/**
 * Searches the source of the indexed files through a reader the caller
 * holds. Where the index knows which files hold a text that every match
 * holds, only those are read, and the search answers for the others as they
 * were indexed, as a trace does. The index is neither refreshed nor repaired:
 * a file that is read and changed after it was indexed fails with
 * `SourceHashMismatchError` unless `allowStale` or `leaveOut` is given.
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
  const allowStale = options.allowStale === true;
  const includeUnindexed = options.includeUnindexed ?? false;
  const prefix = normalizePrefix(options.pathPrefix);
  const kinds = symbolKindFilter(options.symbolKinds);
  const limit = Math.max(1, Math.floor(options.limit ?? 2_000));
  const maxHitsPerGroup = Math.max(1, Math.min(limit, Math.floor(options.maxHitsPerGroup ?? 50)));
  const contextLines = Math.max(0, Math.min(20, Math.floor(options.contextLines ?? 0)));
  const stale = options.leaveOut ?? new Set<string>();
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
  // Some clients send every search as a regex, including a single literal.
  const literal = options.preferDefinitions && (fixed || escapeRegExp(pattern) === pattern);
  const entryRank = literal ? entryRanker(pattern, ignoreCase) : undefined;
  const headers = literal && pattern.length >= 2 && /\p{L}/u.test(pattern);
  let sequence = 0;
  let filesSearched = 0;

  const searchFile = (
    file: Pick<IndexedFile, "path" | "hash">,
    source: string,
    unindexed = false,
  ): void => {
    // Most files hold no match. One test of the whole text skips them without
    // splitting it into lines; a pattern that could match across a line break
    // has no such test and is tried on every line.
    if (anywhere !== null && !anywhere.test(source)) return;
    const lines = source.split(/\r?\n/);
    const curatedNodeIds = [...new Set(curatedByPath.get(file.path) ?? [])].sort();
    const groups = new Map<string, RankedGroup>();
    const symbolOfLine = new Map<number, SymbolOutline>();
    const skipped = options.skipSpans?.get(file.path);
    const fallbackFileSymbol = (): SymbolOutline => ({
      id: `${file.path}#file`,
      name: file.path,
      kind: "file",
      startLine: 1,
      endLine: Math.max(1, lines.length),
    });
    let symbols: SymbolOutline[] | null = unindexed ? [fallbackFileSymbol()] : null;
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
          if (!allowStale && current.file?.hash !== file.hash) {
            if (options.leaveOut === undefined) {
              throw new SourceHashMismatchError(file.path, file.hash, current.file?.hash ?? "");
            }
            stale.add(file.path);
            return;
          }
          symbols = current.symbols.length > 0 ? current.symbols : [fallbackFileSymbol()];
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
            entryRank: entryRank ? -1 : 0,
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
        if (entryRank !== undefined && ranked.entryRank < 2) {
          ranked.entryRank = Math.max(ranked.entryRank, entryRank(symbol, text, match.index));
        }
        if (ranked.group.hits.length < maxHitsPerGroup) {
          const shown = hitText(text, match.index, match[0].length);
          ranked.group.hits.push({
            line: lineIndex + 1,
            column: match.index + 1,
            matchLength: match[0].length,
            text: shown.text,
            ...(shown.cut ? { truncated: true as const } : {}),
          });
        }
        if (options.oncePerLine === true) break;
        if (match[0] === "") expression.lastIndex += 1;
      }
    }
    if (groups.size === 0) return;
    const inDegree = index.inDegrees([...groups.keys()]);
    for (const ranked of groups.values()) {
      if (headers && symbols && groups.size > 1 && ranked.group.symbolKind === "file" &&
        ranked.group.hits[0]?.line === 1 && /^\s*(?:--|\/\/|#|\/\*)/.test(lines[0] ?? "")) {
        const callables = headerCallables(symbols);
        if (callables.length) {
          ranked.entryRank = 1;
          ranked.callables = callables;
        }
      }
      ranked.group.inDegree = inDegree.get(ranked.group.symbolId) ?? 0;
      ranked.sequence = sequence;
      sequence += 1;
      const test = isTestPath(ranked.group.path) || isSyntheticTestCallback(ranked.group);
      (preserveTests || !test ? production : tests).add(ranked);
    }
  };

  const textOf = async (path: string, hash: string, sweep: boolean): Promise<string | null> => {
    const met = allowStale || options.leaveOut !== undefined ? stale : undefined;
    const text = await readIndexedSource(root, path, hash, met, { sweep });
    return text === null && allowStale ? readDiskText(root, path, 4_000_000) : text;
  };

  const terms = options.word !== undefined && isSourceWord(options.word)
    ? [options.word]
    : searchTerms(index, pattern, fixed, ignoreCase);
  const pageSize = terms === null ? FILE_WINDOW : TERM_FILE_PAGE;
  let after: string | null = null;
  for (;;) {
    const page: IndexedFile[] = terms === null
      ? index.filePage(after, pageSize, prefix)
      : index.sourceTermFilePage(terms, after, pageSize, prefix);
    for (let start = 0; start < page.length; start += FILE_WINDOW) {
      const files = page.slice(start, start + FILE_WINDOW);
      const sources = await mapWithConcurrency(
        files,
        FILE_WINDOW,
        (file) => textOf(file.path, file.hash, true),
      );
      files.forEach((file, position) => {
        const text = sources[position];
        if (text !== null && text !== undefined) searchFile(file, text);
      });
    }
    filesSearched += page.length;
    // A page that is not full is the last one.
    if (page.length < pageSize) break;
    after = page[page.length - 1]?.path ?? null;
  }
  // The files that were not read are answered for by the index.
  if (terms !== null) filesSearched = index.fileCount(prefix);

  // Text outside the index has no symbols: its hits belong to the file.
  let unindexedTruncated = false;
  if (includeUnindexed !== false && (kinds === null || kinds.has("file"))) {
    const unindexed = await unindexedToSearch(
      root,
      index.header().discoveryMode === "git",
      prefix,
      includeUnindexed === "nearest",
    );
    unindexedTruncated = unindexed.truncated;
    for (let start = 0; start < unindexed.paths.length; start += FILE_WINDOW) {
      const batch = unindexed.paths.slice(start, start + FILE_WINDOW);
      const sources = await mapWithConcurrency(
        batch,
        FILE_WINDOW,
        (path) => readDiskText(root, path, unindexed.maxFileBytes),
      );
      batch.forEach((path, position) => {
        const text = sources[position];
        if (text === null || text === undefined) return;
        filesSearched += 1;
        searchFile({ path, hash: "" }, text, true);
      });
    }
  }

  const selected = production.groups > 0 ? production : tests;
  const selectedGroups: StructuralGrepGroup[] = [];
  let header: { group: StructuralGrepGroup; callables: string[] } | undefined;
  let remainingHits = limit;
  let remainingSourceCharacters = Math.max(
    0,
    Math.min(200_000, Math.floor(options.maxSourceCharacters ?? 20_000)),
  );
  let remainingHitCharacters = Math.max(
    0,
    Math.min(MAX_HIT_CHARACTERS, Math.floor(options.maxHitCharacters ?? HIT_CHARACTERS)),
  );
  const retainedLines = new Map<string, string[]>();
  const linesOf = async (ranked: RankedGroup): Promise<string[]> => {
    // Source is reread only while there is budget left to return it.
    if (remainingSourceCharacters <= 0) return [];
    if (options.includeBody !== true && contextLines === 0) return [];
    let lines = retainedLines.get(ranked.group.path);
    if (lines === undefined) {
      const text = ranked.hash === ""
        ? await readDiskText(root, ranked.group.path, 4_000_000)
        : await textOf(ranked.group.path, ranked.hash, false);
      lines = (text ?? "").split(/\r?\n/);
      if (retainedLines.size >= RETAINED_SOURCE_FILES) retainedLines.clear();
      retainedLines.set(ranked.group.path, lines);
    }
    return lines;
  };
  for (const ranked of selected.ranked()) {
    if (remainingHits <= 0) break;
    const group = ranked.group;
    // A group costs its id and a hit its line. The best groups are listed
    // until the budget is spent; the first hit is listed whatever it costs,
    // so that a match is never answered with nothing.
    const hits: typeof group.hits = [];
    let cost = group.symbolId.length;
    for (const hit of group.hits) {
      if (hits.length >= remainingHits) break;
      const first = selectedGroups.length === 0 && hits.length === 0;
      if (!first && cost + hit.text.length > remainingHitCharacters) break;
      hits.push(hit);
      cost += hit.text.length;
    }
    if (hits.length === 0) break;
    remainingHits -= hits.length;
    remainingHitCharacters -= cost;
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
    if (!header && ranked.callables) header = { group: output, callables: ranked.callables };
  }
  // Hints use only room left after the actual hits, including for a caller
  // that asks for a very small result. At most one outline per search.
  if (header) {
    let room = Math.min(remainingHitCharacters, 720);
    for (const name of header.callables) {
      if (name.length > room) break;
      (header.group.callables ??= []).push(name);
      room -= name.length;
    }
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
    ...staleFilesOf(stale, selectedGroups.map((group) => group.path)),
    ...(unindexedTruncated ? { unindexedTruncated: true as const } : {}),
    ...(totalHits === 0 ? leftOutOfSearch(index, prefix) : {}),
  };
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
      async (index, build) => {
        if (build.readOnly !== true) return grepIndex(root, pattern, index, options);
        // An index that cannot be written cannot be brought up to date either.
        const result = await grepIndex(root, pattern, index, { ...options, allowStale: true });
        return { ...result, readOnly: true as const };
      },
    );
  } catch (error) {
    if (options.repairStale === false || !isStaleSourceError(error)) throw error;
    await buildStructuralIndex(root);
    // A file that changes again, or whose size and time hide that it changed,
    // is stale after a rebuild too. This search then answers and names it.
    return withStructuralIndex(
      root,
      { refresh: false, repairStale: false },
      (index) => grepIndex(root, pattern, index, {
        ...options,
        refresh: false,
        repairStale: false,
        allowStale: true,
      }),
    );
  }
}
