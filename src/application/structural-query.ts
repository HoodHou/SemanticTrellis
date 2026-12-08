import type {
  SourceContext,
  StructuralBuildMetrics,
  StructuralSymbol,
  StructuralTrace,
  TraceDirection,
} from "../domain/structural.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import {
  declaredMembers,
  followStructuralChain,
  holdsMembers,
  nearestOfTrace,
  symbolsForFile,
  traceReadingOrder,
  traceStructuralGraph,
  type DeclaredMembers,
} from "../structural/queries.js";
import { cjkBigrams } from "../structural/source-evidence.js";
import { readVerifiedSource } from "../infrastructure/source-cache.js";
import { grepIndex, isStaleSourceError, type LineSpan } from "./structural-grep.js";
import { withStructuralIndex } from "./structure.js";

export interface StructuralSourceOptions {
  includeBody?: boolean;
  maxSourceCharacters?: number;
  maxLinesPerSymbol?: number | undefined;
  query?: string | undefined;
  repairStale?: boolean;
}

export interface StructuralSymbolSource {
  symbolId: string;
  path: string;
  context: SourceContext;
}

export interface FileSymbolsResult {
  file: string;
  symbols: StructuralSymbol[];
  sourceContexts: StructuralSymbolSource[];
  build: StructuralBuildMetrics;
}

/** What a class or table in the focus of a trace declares. */
export interface TraceMembers {
  /** The qualified name the members are declared under. */
  of: string;
  /** Functions and methods first, then the rest; each part in file order. */
  members: StructuralSymbol[];
  /** Members that exist and are not listed. */
  omitted: number;
}

/** Lines of one symbol that name the focus of a trace. */
export interface TraceMentionGroup {
  /** The innermost symbol that contains the lines. */
  symbolId: string;
  path: string;
  /** Lines of the symbol that match, listed or not. */
  totalHits: number;
  hits: Array<{ line: number; text: string }>;
}

/**
 * Lines that name the focus of a trace in text. They are not edges: nothing
 * says that a line means this symbol and not another of the same name.
 */
export interface TraceMentions {
  /** The regular expression that was searched; a grep accepts it as it is. */
  pattern: string;
  /** Lines that match outside the declarations of the focus, listed or not. */
  total: number;
  groups: TraceMentionGroup[];
  /**
   * Given when the name alone is on too many lines to be told apart, and
   * `pattern` therefore asks for the name behind its class or table: the
   * search for the name alone and its lines.
   */
  broader?: { pattern: string; total: number };
}

export interface TraceResult {
  /** For a followed chain, `depth` is the number of levels that are listed. */
  trace: StructuralTrace;
  /**
   * Symbols the trace reached and does not list: those farther than
   * `maxSymbols` and, in a followed chain, those its source budget did not
   * reach. Above 0 the chain goes on past what is listed.
   */
  omittedSymbols: number;
  /**
   * The members of each class or table in the focus, unless the returned
   * source already shows all of them.
   */
  members: TraceMembers[];
  /**
   * Text that names the focus, searched only when its callers were asked for
   * and no resolved reference leads to it. Null when no search ran, or when a
   * file changed while it ran.
   */
  mentions: TraceMentions | null;
  sourceContexts: StructuralSymbolSource[];
  build: StructuralBuildMetrics;
}

function contextForSymbol(
  source: string,
  symbol: StructuralSymbol,
  remainingCharacters: number,
  maxLinesPerSymbol?: number,
  query?: string,
  aroundLine?: number,
): { value: StructuralSymbolSource | null; used: number } {
  if (remainingCharacters <= 0) return { value: null, used: 0 };
  const lines = source.split(/\r?\n/);
  const symbolStartLine = Math.max(1, symbol.span.startLine);
  const symbolEndLine = Math.min(
    lines.length,
    Math.max(symbolStartLine, symbol.span.endLine),
  );
  let startLine = symbolStartLine;
  let endLine = symbolEndLine;
  const lineLimit = maxLinesPerSymbol === undefined
    ? null
    : Math.max(1, Math.min(200, Math.floor(maxLinesPerSymbol)));
  if (lineLimit !== null && symbolEndLine - symbolStartLine + 1 > lineLimit) {
    const rawQuery = query?.trim() ?? "";
    const normalizedQuery = rawQuery.toLowerCase();
    const terms = [...new Set([
      ...rawQuery
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^\p{L}\p{N}_]+/u)
        .filter((term) => term.length >= 3),
      ...cjkBigrams(rawQuery),
    ])];
    // A known line is where to look; otherwise the line that best matches the query.
    const known = aroundLine !== undefined && aroundLine >= symbolStartLine && aroundLine <= symbolEndLine;
    let bestOffset = known ? aroundLine - symbolStartLine : 0;
    let bestScore = 0;
    for (let offset = 0; !known && offset <= symbolEndLine - symbolStartLine; offset += 1) {
      const text = (lines[symbolStartLine - 1 + offset] ?? "").toLowerCase();
      let score = normalizedQuery.length > 0 && text.includes(normalizedQuery) ? 1_000 : 0;
      for (const term of terms) {
        if (text.includes(term)) score += term.length;
      }
      if (score > bestScore) {
        bestScore = score;
        bestOffset = offset;
      }
    }
    const maximumStartOffset = symbolEndLine - symbolStartLine + 1 - lineLimit;
    const startOffset = Math.max(
      0,
      Math.min(maximumStartOffset, bestOffset - Math.floor(lineLimit / 2)),
    );
    startLine = symbolStartLine + startOffset;
    endLine = startLine + lineLimit - 1;
  }
  const complete = lines.slice(startLine - 1, endLine).join("\n");
  const text = complete.slice(0, remainingCharacters);
  return {
    value: {
      symbolId: symbol.id,
      path: symbol.path,
      context: {
        startLine,
        endLine,
        text,
        truncated:
          startLine !== symbolStartLine ||
          endLine !== symbolEndLine ||
          text.length < complete.length,
      },
    },
    used: text.length,
  };
}

/** The indexed source hash of each file that declares one of the symbols. */
export function symbolSourceHashes(
  index: StructuralIndexReader,
  symbols: readonly StructuralSymbol[],
): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const symbol of symbols) {
    if (hashes.has(symbol.path)) continue;
    const file = index.file(symbol.path);
    if (file !== null) hashes.set(symbol.path, file.hash);
  }
  return hashes;
}

/** One symbol whose source is wanted, and how much of it. */
interface SourceRequest {
  symbol: StructuralSymbol;
  /** The most lines to return; the whole symbol when undefined. */
  maxLines?: number | undefined;
  /** Text the returned lines should be centered on when the symbol is longer. */
  around?: string | undefined;
  /** A line the returned lines should be centered on; it wins over `around`. */
  aroundLine?: number | undefined;
}

/** The characters of source one result may return. */
function sourceBudget(maxSourceCharacters: number | undefined): number {
  return Math.max(0, Math.min(200_000, Math.floor(maxSourceCharacters ?? 20_000)));
}

/** Source for each request in order, until the character budget is used up. */
async function collectSourceContexts(
  root: string,
  requests: Iterable<SourceRequest>,
  maxSourceCharacters: number | undefined,
  hashes: ReadonlyMap<string, string>,
): Promise<StructuralSymbolSource[]> {
  let remaining = sourceBudget(maxSourceCharacters);
  const sources = new Map<string, string>();
  const output: StructuralSymbolSource[] = [];
  for (const request of requests) {
    if (remaining <= 0) break;
    const { symbol } = request;
    let source = sources.get(symbol.path);
    if (source === undefined) {
      const hash = hashes.get(symbol.path);
      if (hash === undefined) continue;
      source = await readVerifiedSource(root, symbol.path, hash);
      sources.set(symbol.path, source);
    }
    const taken = contextForSymbol(
      source,
      symbol,
      remaining,
      request.maxLines,
      request.around,
      request.aroundLine,
    );
    if (taken.value !== null) output.push(taken.value);
    remaining -= taken.used;
  }
  return output;
}

export async function getSymbolSourceContexts(
  root: string,
  symbols: StructuralSymbol[],
  options: StructuralSourceOptions,
  hashes: ReadonlyMap<string, string>,
): Promise<StructuralSymbolSource[]> {
  if (options.includeBody !== true) return [];
  return collectSourceContexts(
    root,
    symbols.map((symbol) => ({
      symbol,
      maxLines: options.maxLinesPerSymbol,
      around: options.query,
    })),
    options.maxSourceCharacters,
    hashes,
  );
}

export interface TraceSourceOptions {
  includeBody?: boolean;
  maxSourceCharacters?: number;
  /** The most lines of a focus symbol to return; the whole symbol when undefined. */
  focusLines?: number | undefined;
  /** The most lines of any other symbol to return; the whole symbol when undefined. */
  neighborLines?: number | undefined;
  /**
   * The most lines of a symbol reached downward, which is what the focus goes
   * on to do; `neighborLines` when undefined.
   */
  calleeLines?: number | undefined;
  /**
   * The most symbols to return, nearest to the focus first. When undefined, a
   * trace returns every symbol it reached and a followed chain returns 30.
   * The result says how many were left out.
   */
  maxSymbols?: number | undefined;
  /**
   * Go on past `depth` along the chain, level after level, for as long as
   * `maxSymbols`, `maxChainSymbols`, and the source budget reach. A depth of
   * 0 asks for the focus alone and follows nothing.
   */
  followChain?: boolean;
  /**
   * The most symbols a followed chain returns from past `depth`; 12 when
   * undefined.
   */
  maxChainSymbols?: number | undefined;
  /** The most members of the focus to list; 40 when undefined. */
  maxMembers?: number | undefined;
  /** The most lines that mention the focus to list; 12 when undefined. */
  maxMentions?: number | undefined;
  /**
   * A repository with more indexed files than this is not searched for
   * mentions: the search reads every file. 20,000 when undefined.
   */
  maxMentionFiles?: number | undefined;
  repairStale?: boolean;
}

// The symbols a followed chain lists when its caller names no number.
const FOLLOWED_SYMBOLS = 30;
// Of them, those past the depth that was asked for. Each costs its entry, its
// edge, and its source, and a chain of short functions would otherwise return
// more names than text for one budget of source.
const CHAIN_SYMBOLS = 12;
const MEMBERS_LISTED = 40;
// The members read for one trace. A search for mentions leaves their lines
// out, so more are read than listed.
const MEMBERS_READ = 2_000;
const MENTIONS_LISTED = 12;
// One symbol that names the focus on many lines does not use up the list: the
// symbols that mention it are what a reader follows next.
const MENTION_LINES_PER_SYMBOL = 3;
// Lines kept from one search, so that the nearest can be listed first.
const MENTION_SEARCH_LINES = 200;
// A name on more lines than this is searched again behind its class or table.
const COMMON_NAME_LINES = 40;
// The most classes or tables one such search names.
const MENTION_QUALIFIERS = 8;
// A trace does not search the text of a repository with more files than this.
const MENTION_SEARCH_FILES = 20_000;
const MENTION_TEXT_CHARACTERS = 200;
const MENTION_PATTERN_CHARACTERS = 256;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The members to list for a trace. A class whose returned source is whole
 * already shows the members inside it; one whose members lie outside its
 * declaration, as those of a Lua table do, or whose source was cut, lists them.
 */
function listedMembers(
  held: readonly DeclaredMembers[],
  focus: readonly StructuralSymbol[],
  sourceContexts: readonly StructuralSymbolSource[],
  limit: number,
): TraceMembers[] {
  const focusIds = new Set(focus.map((symbol) => symbol.id));
  const whole = sourceContexts.filter((source) =>
    focusIds.has(source.symbolId) && !source.context.truncated);
  const shown = (member: StructuralSymbol): boolean =>
    whole.some((source) =>
      source.path === member.path &&
      source.context.startLine <= member.span.startLine &&
      member.span.endLine <= source.context.endLine);
  let room = Math.max(0, Math.floor(limit));
  const output: TraceMembers[] = [];
  for (const group of held) {
    if (group.members.length === group.total && group.members.every(shown)) continue;
    const members = group.members.slice(0, room);
    room -= members.length;
    output.push({ of: group.of, members, omitted: group.total - members.length });
  }
  return output;
}

/** The name a caller writes in front of the symbol's own: its class or table. */
function qualifierOf(symbol: StructuralSymbol): string | null {
  const end = `.${symbol.name}`;
  if (!symbol.qualifiedName.endsWith(end)) return null;
  const owner = symbol.qualifiedName.slice(0, -end.length);
  const qualifier = owner.slice(owner.lastIndexOf(".") + 1);
  return IDENTIFIER.test(qualifier) ? qualifier : null;
}

/**
 * Lines that name the focus, for a focus that no resolved reference leads to.
 *
 * A property that is only read, a method handed over by its name in a string,
 * and a class that another language names are used without an edge. The text
 * of the repository still names them. The declarations of the focus and of
 * its members are left out: they name it without using it.
 *
 * A name alone can be on hundreds of lines that mean something else. It is
 * then searched behind the class or table that declares it, and those lines
 * are listed when there are any.
 */
async function mentionsOfFocus(
  root: string,
  index: StructuralIndexReader,
  focus: readonly StructuralSymbol[],
  held: readonly DeclaredMembers[],
  limit: number,
  maxFiles: number,
): Promise<TraceMentions | null> {
  const name = focus[0]?.name;
  if (name === undefined || !IDENTIFIER.test(name)) return null;
  if (focus.some((symbol) => symbol.name !== name)) return null;
  if (index.fileCount() > maxFiles) return null;

  const skipSpans = new Map<string, LineSpan[]>();
  const skip = (symbol: StructuralSymbol): void => {
    const spans = skipSpans.get(symbol.path) ?? [];
    spans.push([symbol.span.startLine, symbol.span.endLine]);
    skipSpans.set(symbol.path, spans);
  };
  focus.forEach(skip);
  for (const group of held) group.members.forEach(skip);
  const search = (pattern: string) =>
    grepIndex(root, pattern, index, {
      fixed: false,
      limit: MENTION_SEARCH_LINES,
      maxHitsPerGroup: MENTION_SEARCH_LINES,
      skipSpans,
      oncePerLine: true,
    });

  const named = `\\b${name}\\b`;
  let pattern = named;
  let found = await search(named);
  let broader: TraceMentions["broader"];
  if (found.totalHits > COMMON_NAME_LINES) {
    const qualifiers = [...new Set(
      focus.map(qualifierOf).filter((value): value is string => value !== null),
    )];
    const owner = qualifiers.length === 1 ? qualifiers[0] ?? "" : `(?:${qualifiers.join("|")})`;
    const qualified = `\\b${owner}[.:]${name}\\b`;
    if (
      qualifiers.length > 0 &&
      qualifiers.length <= MENTION_QUALIFIERS &&
      qualified.length <= MENTION_PATTERN_CHARACTERS
    ) {
      const narrowed = await search(qualified);
      if (narrowed.totalHits > 0) {
        broader = { pattern: named, total: found.totalHits };
        pattern = qualified;
        found = narrowed;
      }
    }
  }

  // A member is used most by the file that declares it and a class by other
  // files, so those lines come first when not all can be listed.
  const declaring = new Set(focus.map((symbol) => symbol.path));
  const ownFileFirst = !focus.every(holdsMembers);
  // A member whose name alone is common and is nowhere written behind its
  // class: a line of another file mostly means another symbol of that name,
  // so only the lines of its own file are listed. The total still counts all.
  const ownFileOnly = ownFileFirst && pattern === named && found.totalHits > COMMON_NAME_LINES;
  const groups: TraceMentionGroup[] = [];
  let room = Math.max(0, Math.floor(limit));
  for (const first of ownFileOnly ? [true] : [true, false]) {
    for (const group of found.groups) {
      if (room <= 0) break;
      if ((declaring.has(group.path) === ownFileFirst) !== first) continue;
      const hits = group.hits.slice(0, Math.min(room, MENTION_LINES_PER_SYMBOL)).map((hit) => ({
        line: hit.line,
        text: hit.text.slice(0, MENTION_TEXT_CHARACTERS),
      }));
      room -= hits.length;
      groups.push({
        symbolId: group.symbolId,
        path: group.path,
        totalHits: group.totalHits,
        hits,
      });
    }
  }
  return {
    pattern,
    total: found.totalHits,
    groups,
    ...(broader === undefined ? {} : { broader }),
  };
}

/**
 * Source for a trace in its reading order, so that a small budget is spent on
 * the focus and its nearest callers and callees first.
 *
 * A caller that is longer than its share is shown around the line of its
 * reference to the symbol it reaches; that is the line the trace is about. A
 * symbol that only imports its neighbor, or is only imported by it, is
 * skipped: the edge already says all that its source would.
 */
async function getTraceSourceContexts(
  root: string,
  trace: StructuralTrace,
  options: TraceSourceOptions,
  hashes: ReadonlyMap<string, string>,
): Promise<StructuralSymbolSource[]> {
  if (options.includeBody !== true) return [];
  const requests: SourceRequest[] = [];
  for (const step of traceReadingOrder(trace)) {
    if (step.importOnly) continue;
    requests.push({
      symbol: step.symbol,
      maxLines: step.level === 0
        ? options.focusLines
        // A symbol reached downward has no line to be shown around.
        : step.line === null
          ? options.calleeLines ?? options.neighborLines
          : options.neighborLines,
      aroundLine: step.line ?? undefined,
    });
  }
  return collectSourceContexts(root, requests, options.maxSourceCharacters, hashes);
}

/**
 * The part of a followed chain that its source reached.
 *
 * A chain is followed to be read. A symbol past the levels that were asked
 * for that comes after the last one whose source fitted the budget would be a
 * name without its source, and a caller would ask for it again; the edge that
 * leads to it is in the source of the symbol before it. The symbols within
 * those levels stay listed as a trace of that depth lists them.
 */
function chainWithinSource(
  trace: StructuralTrace,
  sourceContexts: readonly StructuralSymbolSource[],
  maxSourceCharacters: number | undefined,
  levels: number,
): { trace: StructuralTrace; dropped: number } {
  const used = sourceContexts.reduce((total, source) => total + source.context.text.length, 0);
  // The budget was not used up, so no symbol went without source for it.
  if (used < sourceBudget(maxSourceCharacters)) return { trace, dropped: 0 };
  const steps = traceReadingOrder(trace);
  const withSource = new Set(sourceContexts.map((source) => source.symbolId));
  let last = -1;
  steps.forEach((step, index) => {
    if (withSource.has(step.symbol.id)) last = index;
  });
  const listed = steps.filter((step, index) => step.level <= levels || index <= last);
  const kept = new Set(listed.map((step) => step.symbol.id));
  return {
    trace: {
      ...trace,
      symbols: trace.symbols.filter((symbol) => kept.has(symbol.id)),
      edges: trace.edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to)),
    },
    dropped: trace.symbols.length - kept.size,
  };
}

export async function getFileSymbols(
  root: string,
  file: string,
  refresh = false,
  options: StructuralSourceOptions = {},
): Promise<FileSymbolsResult> {
  return withStructuralIndex(
    root,
    { refresh, repairStale: options.repairStale !== false },
    async (index, build) => {
      // Symbols and hashes come from one view of the index; the hash then
      // guards every source read against a file that changed afterwards.
      const { symbols, hashes } = index.snapshot(() => {
        const found = symbolsForFile(index, file).sort(
          (left, right) => left.span.startLine - right.span.startLine,
        );
        return { symbols: found, hashes: symbolSourceHashes(index, found) };
      });
      return {
        file,
        symbols,
        sourceContexts: await getSymbolSourceContexts(root, symbols, options, hashes),
        build,
      };
    },
  );
}

/**
 * Follows the references of a symbol and returns the chain with its source.
 *
 * The trace takes `depth` levels. With `followChain` it then goes on along the
 * chain, level after level, nearest first, for as long as its room and the
 * source budget reach. The caller then does not have to know how long the
 * chain is, and does not ask again for the level after the one it guessed.
 *
 * A focus that is a class or a table also answers with its members. A focus
 * whose callers were asked for and that no resolved reference leads to also
 * answers with the lines of text that name it.
 */
export async function traceProjectStructure(
  root: string,
  query: string,
  direction: TraceDirection = "incoming",
  depth = 1,
  refresh = false,
  options: TraceSourceOptions = {},
): Promise<TraceResult> {
  return withStructuralIndex(
    root,
    { refresh, repairStale: options.repairStale !== false },
    async (index, build) => {
      const levels = Math.max(0, Math.floor(depth));
      const followed = options.followChain === true && levels > 0;
      const room = options.maxSymbols ?? (followed ? FOLLOWED_SYMBOLS : undefined);
      const chainRoom = options.maxChainSymbols ?? CHAIN_SYMBOLS;
      const reached = index.snapshot(() => {
        const whole = followed
          ? followStructuralChain(index, query, direction, room ?? FOLLOWED_SYMBOLS, chainRoom, levels)
          : traceStructuralGraph(index, query, direction, depth);
        const nearest = room === undefined
          ? { trace: whole, omittedSymbols: 0 }
          : followed
            ? nearestOfTrace(whole, room, chainRoom, levels)
            : nearestOfTrace(whole, room);
        const focusIds = new Set(whole.focus.map((symbol) => symbol.id));
        return {
          ...nearest,
          hashes: symbolSourceHashes(index, nearest.trace.symbols),
          held: declaredMembers(index, whole.focus, MEMBERS_READ),
          // The callers were asked for and the whole trace found none.
          unreferenced: whole.found &&
            levels > 0 &&
            direction !== "outgoing" &&
            !whole.edges.some((edge) => focusIds.has(edge.to)),
        };
      });
      const { hashes, held, unreferenced } = reached;
      const sourceContexts = await getTraceSourceContexts(root, reached.trace, options, hashes);
      let trace = reached.trace;
      let omittedSymbols = reached.omittedSymbols;
      if (followed) {
        if (options.includeBody === true) {
          const within = chainWithinSource(
            trace,
            sourceContexts,
            options.maxSourceCharacters,
            levels,
          );
          trace = within.trace;
          omittedSymbols += within.dropped;
        }
        // The levels that are listed, which may be fewer than were walked.
        trace = {
          ...trace,
          depth: Math.max(0, ...traceReadingOrder(trace).map((step) => step.level)),
        };
      }
      let mentions: TraceMentions | null = null;
      if (unreferenced) {
        try {
          mentions = await mentionsOfFocus(
            root,
            index,
            trace.focus,
            held,
            options.maxMentions ?? MENTIONS_LISTED,
            options.maxMentionFiles ?? MENTION_SEARCH_FILES,
          );
        } catch (error) {
          // A file changed while its text was searched. The trace itself is
          // read from the index and still answers; the next one searches again.
          if (!isStaleSourceError(error)) throw error;
        }
      }
      return {
        trace,
        omittedSymbols,
        members: listedMembers(
          held,
          trace.focus,
          sourceContexts,
          options.maxMembers ?? MEMBERS_LISTED,
        ),
        mentions,
        sourceContexts,
        build,
      };
    },
  );
}
