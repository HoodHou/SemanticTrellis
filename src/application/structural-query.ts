import { curatedContextForPaths, type CuratedPathContext } from "../domain/query.js";
import type {
  SourceContext,
  StructuralBuildMetrics,
  StructuralGrepGroup,
  StructuralSymbol,
  StructuralSymbolKind,
  StructuralTrace,
  TraceDirection,
} from "../domain/structural.js";
import { loadGraph } from "../infrastructure/project-store.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import {
  callPathMembers,
  declaredMembers,
  followStructuralChain,
  holdsMembers,
  isCallableKind,
  nearestOfTrace,
  outlineOrder,
  outlinePage,
  ownerUse,
  symbolsForFile,
  traceReadingOrder,
  traceStructuralGraph,
  traceStructuralSymbols,
  type CallPathMembers,
  type DeclaredMembers,
  type OwnerUse,
} from "../structural/queries.js";
import { withoutComments } from "../structural/comments.js";
import { pathMayHaveStructure } from "../structural/freshness.js";
import { wordOf } from "../structural/name-uses.js";
import { isPlainWord, moduleNameOf } from "../structural/resolver.js";
import { cjkBigrams, isSourceWord } from "../structural/source-evidence.js";
import { typeUsers } from "../structural/type-users.js";
import { NumericAssignments, type AssignmentLine } from "../structural/numeric-assignments.js";
import { isStaleSourceError, readIndexedSource, staleFilesOf } from "./indexed-source.js";
import { RETAINED_SOURCE_FILES, sourceExcerpt } from "./source-excerpt.js";
import { grepIndex, type LineSpan } from "./structural-grep.js";
import { withStructuralIndex } from "./structure.js";
import { dispatchEvidence, type DispatchEvidence } from "./dispatch-evidence.js";
import { traceTypeUsers, type TraceTypeUsers } from "./trace-users.js";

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
  /** Matching numeric assignments in the same verified file, when requested. */
  assignments?: AssignmentLine[];
  directives?: AssignmentLine[];
}

export interface FileSymbolsOptions extends StructuralSourceOptions {
  /**
   * The budget for the listed symbols, 40,000 characters when undefined and
   * at most 400,000. A symbol costs its name, its signature, and 60
   * characters for the rest of its entry.
   */
  maxSymbolCharacters?: number | undefined;
  /** How many symbols of the file to skip, to go on where an outline was cut. */
  offset?: number | undefined;
}

export interface FileSymbolsResult {
  /** The file as it was asked for. */
  file: string;
  /** The path of the one file the request resolved to. */
  path: string;
  /**
   * The listed symbols, in the order of an outline: modules, types,
   * functions, methods, and headings in file order, then fields, properties,
   * events, and variables in file order.
   */
  symbols: StructuralSymbol[];
  /** How many symbols the file holds. */
  totalSymbols: number;
  /** How many symbols were skipped before the first listed one. */
  offset: number;
  /**
   * How many symbols come after the last listed one. They did not fit the
   * budget; asking again with `offset + symbols.length` as the offset lists
   * them.
   */
  omittedSymbols: number;
  /** Those symbols counted by their kind; empty when none is left out. */
  omittedKinds: Partial<Record<StructuralSymbolKind, number>>;
  sourceContexts: StructuralSymbolSource[];
  /**
   * The file, when its source was asked for and it changed or went away after
   * it was indexed. Its symbols are then listed as they were indexed, without
   * their source.
   */
  staleFiles?: string[] | undefined;
  curatedContext?: CuratedPathContext | undefined;
  build: StructuralBuildMetrics;
}

const OUTLINE_CHARACTERS = 40_000;
const MAX_OUTLINE_CHARACTERS = 400_000;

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
  /**
   * Given when the name alone is on too many lines to be told apart and no
   * line writes it behind its class or table, or behind a member that holds
   * a value of that type: the search that found none. A call through such a
   * member would be on one of those lines.
   */
  narrower?: { pattern: string; total: number };
}

/** A name that was asked for and that no symbol carries, and the lines that still write it. */
export interface TraceMissing {
  query: string;
  mentions: TraceMentions;
}

/** One other function or method of the owner of the focus, and one place that references it. */
export interface TraceMemberUse {
  member: StructuralSymbol;
  /** Resolved references to the member. */
  total: number;
  /** The symbol one of them is in, from outside the owner when there is one. */
  symbolId: string;
  path: string;
  line: number;
  /** The text of that line; null when the file could not be read as indexed. */
  text: string | null;
}

/**
 * How the class or table that declares the focus is used. Given for a
 * function or method that no resolved reference leads to and whose name is on
 * too many lines to be told apart: the lines that name it then answer
 * nothing, and whether something may call it without an edge shows in what
 * holds its owner and in which of the owner's other members are called.
 */
export interface TraceOwner {
  /** The qualified name of the owner. */
  of: string;
  /** Lines of text that name the owner; null when they were not searched. */
  mentions: TraceMentions | null;
  /** Its other functions and methods that a resolved reference leads to, the most referenced first. */
  referenced: TraceMemberUse[];
  omittedReferenced: number;
  /** Its other functions and methods that no resolved reference leads to. */
  unreferenced: StructuralSymbol[];
  omittedUnreferenced: number;
}

/**
 * How a trace whose query names no symbol found its focus: in the text of the
 * source. The focus is the first symbols that hold the text. They are not
 * found by a reference, and nothing says that the text means the same thing
 * in each of them.
 *
 * A text that many symbols hold is a common word, not a place. The trace then
 * starts only from the symbols that are named after it; with none, it stays a
 * miss and still lists the first lines.
 */
export interface TraceTextAnchor {
  /** The regular expression that was searched; a grep accepts it as it is. */
  pattern: string;
  /** Lines that match, in the focus and outside it. */
  total: number;
  /** Symbols that hold a matching line. The focus is the first of them. */
  symbols: number;
  /**
   * The symbols that come next after the focus, each with its first matching
   * line. The rest are counted in `symbols` and not listed.
   */
  groups: TraceMentionGroup[];
}

export interface TraceResult {
  dispatch?: DispatchEvidence;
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
   * Who uses each class or table in the focus: the files that reference it or
   * its members, and those that only name it. Given when the callers were
   * asked for, for at most eight types; the edges of the trace lead to the
   * type alone and leave most of its users out.
   */
  users?: TraceTypeUsers[];
  /** Further types in the focus, whose users are not given. */
  omittedUsers?: number;
  /**
   * Text that names the focus, searched only when its callers were asked for
   * and no resolved reference leads to it. Null when no search ran.
   */
  mentions: TraceMentions | null;
  /**
   * The names that were asked for and that no symbol carries, because a
   * change removed them or the caller guessed. Given under the conditions of
   * `mentions`, and only for a query that reads as a name, an id, or a path.
   */
  missing?: TraceMissing[];
  /**
   * How the owner of the focus is used, for a function or method that no
   * resolved reference leads to and that `mentions` cannot tell apart from
   * others of its name. Null otherwise.
   */
  owner: TraceOwner | null;
  /**
   * For each listed symbol that a listed call reaches through members, as in
   * `session.Player.Bag.Clear()`: those members. The edge is read from their
   * declared types.
   */
  through: CallPathMembers[];
  /**
   * Set when the query names no symbol and the source holds it as text. The
   * trace then starts from the symbols that hold it, unless too many do and
   * none is named after it: such a trace is a miss with this set. Null when
   * the query named a symbol, when the text was not searched, and when no
   * line holds it.
   */
  anchor: TraceTextAnchor | null;
  sourceContexts: StructuralSymbolSource[];
  /**
   * Files whose text the trace needed and that changed or went away after they
   * were indexed, those of listed symbols first. The symbols and references of
   * such a file are the indexed ones. Its text is left out: no source of it is
   * returned, and its lines are missing from `mentions`, `owner`, and `anchor`.
   */
  staleFiles?: string[] | undefined;
  curatedContext?: CuratedPathContext | undefined;
  build: StructuralBuildMetrics;
}

function contextForSymbol(
  lines: readonly string[],
  symbol: StructuralSymbol,
  remainingCharacters: number,
  maxLinesPerSymbol?: number,
  query?: string,
  aroundLine?: number,
): StructuralSymbolSource {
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
    for (let offset = 0; !known && rawQuery.length > 0 && offset <= symbolEndLine - symbolStartLine; offset += 1) {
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
  const context = sourceExcerpt(lines, startLine, endLine, remainingCharacters);
  context.truncated ||= startLine !== symbolStartLine || endLine !== symbolEndLine;
  return { symbolId: symbol.id, path: symbol.path, context };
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

/**
 * Source for each request in order, until the character budget is used up. A
 * file that changed since it was indexed gives none and joins `stale`; without
 * `stale` it fails the read.
 */
async function collectSourceContexts(
  root: string,
  requests: readonly SourceRequest[],
  maxSourceCharacters: number | undefined,
  hashes: ReadonlyMap<string, string>,
  stale: Set<string> | undefined,
  shareFirst = 0,
  includeAssignments = false,
): Promise<StructuralSymbolSource[]> {
  let remaining = sourceBudget(maxSourceCharacters);
  const assignments = includeAssignments ? new NumericAssignments(remaining) : undefined;
  let annotated = 0;
  // A trace or outline can ask for hundreds of symbols in the same file.
  const sources = new Map<string, string[]>();
  const read = async (request: SourceRequest, budget: number): Promise<StructuralSymbolSource | null> => {
    const { symbol } = request;
    let lines = sources.get(symbol.path);
    if (lines === undefined) {
      const hash = hashes.get(symbol.path);
      if (hash === undefined) return null;
      const text = await readIndexedSource(root, symbol.path, hash, stale);
      if (text === null) return null;
      lines = text.split(/\r?\n/);
      if (sources.size >= RETAINED_SOURCE_FILES) sources.clear();
      sources.set(symbol.path, lines);
    }
    return contextForSymbol(lines, symbol, budget, request.maxLines, request.around, request.aroundLine);
  };

  // Reserve room for every requested definition. If later definitions are
  // short, finish the clipped ones before spending the rest on neighbors.
  const output: StructuralSymbolSource[] = [];
  const clipped: Array<{ request: SourceRequest; source: StructuralSymbolSource }> = [];
  for (const [i, request] of requests.entries()) {
    if (remaining <= 0) break;
    const budget = Math.ceil(remaining / Math.max(1, shareFirst - i));
    const source = await read(request, budget);
    if (source) {
      output.push(source);
      remaining -= source.context.text.length;
      if (i + 1 < shareFirst && source.context.truncated && source.context.text.length === budget) {
        clipped.push({ request, source });
      }
    }
    if (i + 1 < shareFirst) continue;
    for (const entry of clipped) {
      if (remaining <= 0) break;
      const previous = entry.source.context.text.length;
      const extended = await read(entry.request, previous + remaining);
      if (!extended) continue;
      entry.source.context = extended.context;
      remaining -= extended.context.text.length - previous;
    }
    clipped.length = 0;
    // Finish all requested definitions before using any of the shared
    // budget for lines that explain numbers in those definitions.
    while (assignments && remaining > 0 && annotated < output.length) {
      const entry = output[annotated++];
      if (!entry) continue;
      const lines = sources.get(entry.path);
      if (!lines) continue;
      const matches = assignments.take(lines, entry.context, remaining);
      if (matches.length) {
        entry.assignments = matches;
        for (const match of matches) remaining -= match.text.length;
      }
      const directives = assignments.directives(lines, entry.context, remaining);
      if (directives.length) {
        entry.directives = directives;
        for (const match of directives) remaining -= match.text.length;
      }
    }
  }
  return output;
}

/**
 * Source for the symbols, in order. A file that changed or went away since it
 * was indexed fails the read, unless `stale` is given to collect such files.
 */
export async function getSymbolSourceContexts(
  root: string,
  symbols: StructuralSymbol[],
  options: StructuralSourceOptions,
  hashes: ReadonlyMap<string, string>,
  stale?: Set<string>,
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
    stale,
  );
}

export interface TraceSourceOptions {
  includeDispatch?: boolean;
  /** Include bounded lines assigning numbers to names in returned source. */
  includeAssignments?: boolean;
  /** Additional symbol names to resolve in the same snapshot and walk. */
  also?: readonly string[] | undefined;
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
  /**
   * The most files to list that reference a class or table of the focus or
   * its members, and of those that only name it. When undefined, all of a few
   * and the first ones of many: 20 or 8, and 12 or 6 that only name it.
   */
  maxUserFiles?: number | undefined;
  /**
   * The most lines that mention the focus to list, 12 when undefined, and of
   * those that write a name no symbol carries, 20 when undefined.
   */
  maxMentions?: number | undefined;
  /**
   * A repository with more indexed files than this is not searched for
   * mentions or for a text to start from: the search reads every file. 20,000
   * when undefined.
   */
  maxMentionFiles?: number | undefined;
  /**
   * The most symbols to start from when the query names no symbol and the
   * source holds it as text; 6 when undefined. With 0 the text is not
   * searched and such a query is a miss.
   */
  maxAnchors?: number | undefined;
  /**
   * The most lines to list of the symbols that hold the text and are not
   * started from; 12 when undefined.
   */
  maxAnchorLines?: number | undefined;
  /**
   * A text that more symbols than this hold says little about any of them:
   * the trace then starts only from the symbols that are named after it, and
   * lists the lines of the others. 12 when undefined.
   */
  maxAnchorHolders?: number | undefined;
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
// The lines that write a name no symbol carries are all there is to answer.
const MISSING_LISTED = 20;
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
// The members listed for one symbol that calls reach through them.
const THROUGH_LISTED = 6;
// What is listed of the owner of a focus without callers: its other methods
// with one place each, the names of those nothing calls, and the lines that
// name it.
const OWNER_REFERENCED = 4;
const OWNER_UNREFERENCED = 12;
const OWNER_MENTIONS = 4;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The symbols a trace starts from when its query is found as text. Each is
// shown with its source, and a text that many symbols hold is not told apart
// by listing more of them.
const ANCHORS = 6;
const ANCHOR_LINES_LISTED = 12;
// A text in more symbols than this is a common word, not a place: only a
// symbol named after it is started from.
const ANCHOR_HOLDERS = 12;
// Symbols kept from one search so that they can be put in order.
const ANCHOR_SEARCH_SYMBOLS = 2_000;
// The lines of a symbol that holds the text, around its first matching line,
// when the caller sets no number for a neighbor.
const ANCHOR_LINES = 30;
const ANCHOR_TEXT_CHARACTERS = 200;
const DIGIT = /[0-9]/;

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
 * In a group one name can have resolved callers while another is called
 * through an interface. Keep a small sample of receiver calls to one
 * uncommon method with no incoming edges. A name alone is never an edge.
 */
async function groupedCallMentions(
  root: string,
  index: StructuralIndexReader,
  trace: StructuralTrace,
  limit: number,
  stale: Set<string>,
): Promise<TraceMentions | null> {
  if (!trace.queries || !trace.depth || trace.direction === "outgoing" || limit < 1) return null;
  const candidates = trace.focus.filter(s =>
    s.kind === "method" && s.name.length <= 128 && IDENTIFIER.test(s.name) && isSourceWord(s.name));
  if (!candidates.length) return null;
  const target = index.snapshot(() => {
    const degrees = index.inDegrees(candidates.map(s => s.id));
    return candidates.find(s => {
      if (degrees.get(s.id)) return false;
      const files = index.sourceTermFilePage([s.name], null, 25).length;
      return files > 1 && files < 25;
    });
  });
  if (!target) return null;
  const pattern = "[.:]" + target.name + "[ \\t]*\\(";
  const found = await grepIndex(root, pattern, index, {
    word: target.name,
    fixed: false,
    oncePerLine: true,
    limit: Math.min(3, limit),
    maxHitsPerGroup: 2,
    accept: line => !/^\s*(?:--|#|\/\/|\/\*|\*|(?:local\s+)?function\b)/.test(line),
    leaveOut: stale,
  });
  if (!found.groups.length || found.totalHits > 12) return null;
  return {
    pattern,
    total: found.totalHits,
    groups: found.groups.map(g => ({
      symbolId: g.symbolId,
      path: g.path,
      totalHits: g.totalHits,
      hits: g.hits.map(h => ({ line: h.line, text: h.text.slice(0, MENTION_TEXT_CHARACTERS) })),
    })),
  };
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
 * then searched behind the class or table that declares it, and behind the
 * names in `via`: the members that hold a value of that type, through which
 * an instance method is called. Those lines are listed when there are any,
 * and the search is reported when there are none.
 *
 * The lines of a file that changed since it was indexed are left out: they
 * may have moved, and what is on them now is no part of the trace. The file
 * joins `stale`.
 */
async function mentionsOfFocus(
  root: string,
  index: StructuralIndexReader,
  focus: readonly StructuralSymbol[],
  held: readonly DeclaredMembers[],
  limit: number,
  maxFiles: number,
  stale: Set<string>,
  via: readonly string[] = [],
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
      // Every pattern below has the name between word boundaries.
      word: name,
      leaveOut: stale,
    });

  const named = `\\b${name}\\b`;
  let pattern = named;
  let found = await search(named);
  let broader: TraceMentions["broader"];
  let narrower: TraceMentions["narrower"];
  if (found.totalHits > COMMON_NAME_LINES) {
    const owners = [...new Set(
      focus.map(qualifierOf).filter((value): value is string => value !== null),
    )];
    const holders = owners.length > MENTION_QUALIFIERS
      ? []
      : via.filter((value) => IDENTIFIER.test(value) && !owners.includes(value));
    const qualifiers = [...owners, ...new Set(holders)].slice(0, Math.max(owners.length, MENTION_QUALIFIERS));
    const owner = qualifiers.length === 1 ? qualifiers[0] ?? "" : `(?:${qualifiers.join("|")})`;
    // A member that may hold nothing is called as `member?.Name()`.
    const qualified = `\\b${owner}${holders.length > 0 ? "\\??" : ""}[.:]${name}\\b`;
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
      } else {
        narrower = { pattern: qualified, total: 0 };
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
  const nearest = found.groups.filter((group) => declaring.has(group.path) === ownFileFirst);
  const others = found.groups.filter((group) => declaring.has(group.path) !== ownFileFirst);
  return {
    pattern,
    total: found.totalHits,
    groups: firstLines(ownFileOnly ? nearest : [...nearest, ...others], limit),
    ...(broader === undefined ? {} : { broader }),
    ...(narrower === undefined ? {} : { narrower }),
  };
}

/** The first lines of each symbol a search found, for as long as there is room. */
function firstLines(found: readonly StructuralGrepGroup[], limit: number): TraceMentionGroup[] {
  const groups: TraceMentionGroup[] = [];
  let room = Math.max(0, Math.floor(limit));
  for (const group of found) {
    if (room <= 0) break;
    const hits = group.hits.slice(0, Math.min(room, MENTION_LINES_PER_SYMBOL)).map((hit) => ({
      line: hit.line,
      text: hit.text.slice(0, MENTION_TEXT_CHARACTERS),
    }));
    room -= hits.length;
    groups.push({ symbolId: group.symbolId, path: group.path, totalHits: group.totalHits, hits });
  }
  return groups;
}

/** What a query without a symbol asks for, as code would write it. */
interface AskedName {
  /** The pattern of the name as it was asked for, and a word on each of its lines. */
  whole: string;
  word: string;
  /** The name alone, where `whole` asks for more than that. */
  name?: string;
  /** The class, module, or table that the query writes in front of the name. */
  owner?: string;
}

/**
 * Reads a query as a name, as an id that ends with one, or as a path; null
 * for any other text. A path stands for the name that other files know the
 * file by. Where that is a plain word, `whole` asks for it at the end of a
 * quoted path, as an import writes it.
 */
function askedNameOf(query: string): AskedName | null {
  const [path = "", id] = query.trim().replace(/\\/g, "/").split("#");
  const written = id === undefined ? path : /^\w+:(.*)$/.exec(id)?.[1] ?? "";
  if (id === undefined ? pathMayHaveStructure(path) : written === "") {
    const name = moduleNameOf(path);
    const word = wordOf(name);
    if (word === null) return null;
    const own = escapeRegExp(name);
    return isPlainWord(name)
      ? { whole: `["'\`/.]${own}(?:\\.\\w+)?["'\`]`, word, name }
      : { whole: `(?<!\\w)${own}(?!\\w)`, word };
  }
  // An overload carries `~2` after its name, and Erlang writes the arity: `room:join/2`.
  const names = written.replace(/[~/]\d+$/, "").split(/[.:]+/);
  if (!names.every((name) => IDENTIFIER.test(name) && isSourceWord(name))) return null;
  const [name = "", owner] = names.reverse();
  return owner === undefined
    ? { whole: `\\b${name}\\b`, word: name }
    : { whole: `\\b${owner}[.:]${name}\\b`, word: name, name, owner };
}

/**
 * Lines that name what a query asks for when no symbol carries it: what a
 * change removed is still written where it was used.
 *
 * A member that no line writes behind its owner is searched by the parts of
 * the query that nothing declares, because those are what is gone: the name
 * alone, then the owner. A name that is declared elsewhere too is listed only
 * where few lines hold it. Comments and documents come after the code.
 */
async function mentionsOfMissing(
  root: string,
  index: StructuralIndexReader,
  query: string,
  limit: number,
  maxFiles: number,
  stale: Set<string>,
): Promise<TraceMentions | null> {
  const asked = askedNameOf(query);
  if (asked === null || asked.whole.length > MENTION_PATTERN_CHARACTERS) return null;
  if (index.fileCount() > maxFiles) return null;
  const search = async (pattern: string, word: string): Promise<TraceMentions> => {
    const found = await grepIndex(root, pattern, index, {
      fixed: false,
      limit: MENTION_SEARCH_LINES,
      maxHitsPerGroup: MENTION_SEARCH_LINES,
      oncePerLine: true,
      word,
      leaveOut: stale,
    });
    const written = new RegExp(pattern);
    const inCode = ({ path, hits }: StructuralGrepGroup): StructuralGrepGroup["hits"] =>
      /\.md$/i.test(path) ? [] : hits.filter((hit) => written.test(withoutComments(path, hit.text)));
    const groups = found.groups
      .map((group) => ({ group, code: inCode(group) }))
      .sort((left, right) => Number(right.code.length > 0) - Number(left.code.length > 0))
      .map(({ group, code }) => ({ ...group, hits: [...new Set([...code, ...group.hits])] }));
    return { pattern, total: found.totalHits, groups: firstLines(groups, limit) };
  };
  const whole = await search(asked.whole, asked.word);
  if (whole.total > 0 || asked.name === undefined) return whole;

  const { name, owner } = asked;
  const narrower = { pattern: whole.pattern, total: 0 };
  for (const part of owner === undefined ? [] : [name, owner]) {
    if (index.symbolsByName(part).length > 0) continue;
    const gone = await search(`\\b${part}\\b`, part);
    if (gone.total > 0) return { ...gone, narrower };
  }
  const alone = await search(`\\b${name}\\b`, name);
  if (alone.total === 0) return whole;
  return alone.total <= COMMON_NAME_LINES
    ? { ...alone, narrower }
    : { ...whole, broader: { pattern: alone.pattern, total: alone.total } };
}

/** The lines that name each query of a trace that no symbol answers. The queries share one room for them. */
async function mentionsOfMissed(
  root: string,
  index: StructuralIndexReader,
  trace: StructuralTrace,
  options: TraceSourceOptions,
  stale: Set<string>,
): Promise<TraceMissing[]> {
  const missed = trace.queries === undefined
    ? trace.found ? [] : [trace.query]
    : trace.queries.filter(({ focus, omitted }) => focus.length === 0 && omitted === undefined).map(({ query }) => query);
  const lines = Math.ceil((options.maxMentions ?? MISSING_LISTED) / Math.max(1, missed.length));
  const missing: TraceMissing[] = [];
  try {
    for (const query of missed) {
      const mentions = await mentionsOfMissing(
        root, index, query, lines, options.maxMentionFiles ?? MENTION_SEARCH_FILES, stale,
      );
      if (mentions !== null) missing.push({ query, mentions });
    }
  } catch (error) {
    // Without the curated graph the text is not searched, as for a focus.
    if (!isStaleSourceError(error)) throw error;
  }
  return missing;
}

/**
 * How the owner of a focus without callers is used, with the text that the
 * index does not hold: the lines that name the owner, and the line of each
 * reference that is listed for one of its other members.
 */
async function ownerOfFocus(
  root: string,
  index: StructuralIndexReader,
  use: OwnerUse,
  hashes: ReadonlyMap<string, string>,
  maxFiles: number,
  stale: Set<string>,
): Promise<TraceOwner | null> {
  const of = use.owners[0]?.qualifiedName;
  if (of === undefined) return null;
  const mentions = await mentionsOfFocus(
    root, index, use.owners, use.held, OWNER_MENTIONS, maxFiles, stale,
  );
  const sources = new Map<string, string[]>();
  const referenced: TraceMemberUse[] = [];
  for (const { member, total, edge, from } of use.referenced) {
    let lines = sources.get(from.path);
    if (lines === undefined) {
      const hash = hashes.get(from.path);
      const source = hash === undefined ? null : await readIndexedSource(root, from.path, hash, stale);
      lines = source?.split(/\r?\n/) ?? [];
      sources.set(from.path, lines);
    }
    const text = lines[edge.line - 1]?.trim().slice(0, MENTION_TEXT_CHARACTERS);
    referenced.push({
      member,
      total,
      symbolId: from.id,
      path: from.path,
      line: edge.line,
      text: text === undefined || text.length === 0 ? null : text,
    });
  }
  return {
    of,
    mentions,
    referenced,
    omittedReferenced: use.omittedReferenced,
    unreferenced: use.unreferenced,
    omittedUnreferenced: use.omittedUnreferenced,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A symbol to start a trace from, found by the text it holds. */
interface TextAnchor {
  symbolId: string;
  /** The first line of the symbol that holds the text. */
  line: number;
  /** Whether the name of the symbol holds the text. */
  named: boolean;
}

/**
 * The symbols to start from for a query that names no symbol, found by its
 * text in the indexed source.
 *
 * A protocol number, a command value, or a label is how one side of a
 * dispatch refers to the other. No reference connects them, and the text is
 * in both. The symbols that hold it are put in an order a chain is likely to
 * start in: one whose own name holds the text, as a handler named after its
 * number does; then one that is called, because a trace follows calls; then
 * the one more symbols reference; then the one that holds more of the lines.
 *
 * A number that is part of a longer number is another number and does not
 * match. Other text matches wherever it is written.
 *
 * A text in more symbols than `maxHolders` is started from only where a
 * symbol is named after it. The focus may then be empty.
 *
 * A file that changed since it was indexed is not searched and joins `stale`.
 */
async function anchorsInText(
  root: string,
  index: StructuralIndexReader,
  query: string,
  maxAnchors: number,
  maxLines: number,
  maxHolders: number,
  maxFiles: number,
  stale: Set<string>,
): Promise<{ anchor: TraceTextAnchor; focus: TextAnchor[] } | null> {
  const text = query.trim();
  // An id that matches no symbol is a miss, not a text.
  if (text.length === 0 || text.length > ANCHOR_TEXT_CHARACTERS || /[\r\n#]/.test(text)) return null;
  if (index.fileCount() > maxFiles) return null;
  const leading = DIGIT.test(text.charAt(0));
  const trailing = DIGIT.test(text.charAt(text.length - 1));
  const found = await grepIndex(root, text, index, {
    fixed: true,
    limit: ANCHOR_SEARCH_SYMBOLS,
    maxHitsPerGroup: 1,
    oncePerLine: true,
    leaveOut: stale,
    ...(leading || trailing
      ? {
        accept: (line: string, start: number, length: number) =>
          !(leading && DIGIT.test(line.charAt(start - 1))) &&
          !(trailing && DIGIT.test(line.charAt(start + length))),
      }
      : {}),
  });
  if (found.groups.length === 0) return null;
  const ranked = found.groups
    .map((group, order) => ({
      group,
      order,
      named: group.symbolName.includes(text),
      callable: isCallableKind(group.symbolKind),
    }))
    .sort((left, right) =>
      Number(right.named) - Number(left.named) ||
      Number(right.callable) - Number(left.callable) ||
      right.group.inDegree - left.group.inDegree ||
      right.group.totalHits - left.group.totalHits ||
      left.order - right.order);
  // A text that many symbols hold is started from only where it is a name.
  const specific = found.totalGroups <= maxHolders;
  const first = ranked
    .filter((item) => specific || item.named)
    .slice(0, Math.max(1, Math.floor(maxAnchors)));
  const groups: TraceMentionGroup[] = ranked
    .slice(first.length, first.length + Math.max(0, Math.floor(maxLines)))
    .map(({ group }) => ({
      symbolId: group.symbolId,
      path: group.path,
      totalHits: group.totalHits,
      hits: group.hits.slice(0, 1).map((hit) => ({
        line: hit.line,
        text: hit.text.slice(0, MENTION_TEXT_CHARACTERS),
      })),
    }));
  return {
    anchor: {
      pattern: `${leading ? "(?<![0-9])" : ""}${escapeRegExp(text)}${trailing ? "(?![0-9])" : ""}`,
      total: found.totalHits,
      symbols: found.totalGroups,
      groups,
    },
    focus: first.map(({ group, named }) => ({
      symbolId: group.symbolId,
      line: group.hits[0]?.line ?? 1,
      named,
    })),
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
 *
 * A focus symbol that was found by a text it holds is shown around the first
 * line that holds it, in the room of a neighbor: the line is what the trace
 * is about, and the symbol may be a whole file. One whose own name holds the
 * text is shown as a focus is.
 */
async function getTraceSourceContexts(
  root: string,
  trace: StructuralTrace,
  options: TraceSourceOptions,
  hashes: ReadonlyMap<string, string>,
  stale: Set<string>,
  anchors: readonly TextAnchor[] = [],
): Promise<StructuralSymbolSource[]> {
  if (options.includeBody !== true) return [];
  const anchored = new Map(anchors.map((anchor) => [anchor.symbolId, anchor]));
  const requests: SourceRequest[] = [];
  for (const step of traceReadingOrder(trace)) {
    if (step.importOnly) continue;
    const anchor = step.level === 0 ? anchored.get(step.symbol.id) : undefined;
    requests.push({
      symbol: step.symbol,
      maxLines: step.level === 0
        ? anchor === undefined || anchor.named
          ? options.focusLines
          : options.neighborLines ?? ANCHOR_LINES
        // A symbol reached downward has no line to be shown around.
        : step.line === null
          ? options.calleeLines ?? options.neighborLines
          : options.neighborLines,
      aroundLine: anchor?.line ?? step.line ?? undefined,
    });
  }
  return collectSourceContexts(
    root, requests, options.maxSourceCharacters, hashes, stale,
    trace.queries ? trace.focus.length : 0, options.includeAssignments,
  );
}

function sourceLength(sources: readonly StructuralSymbolSource[]): number {
  let size = 0;
  for (const source of sources) {
    size += source.context.text.length;
    for (const line of source.assignments ?? []) size += line.text.length;
    for (const line of source.directives ?? []) size += line.text.length;
  }
  return size;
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
  const used = sourceLength(sourceContexts);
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

/** What the curated graph says about the paths. A read goes on without it when it cannot be read. */
async function loadCuratedContext(
  root: string,
  paths: Iterable<string>,
): Promise<CuratedPathContext | undefined> {
  try {
    const graph = await loadGraph(root);
    return curatedContextForPaths(graph, paths) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The outline of one file: its modules, types, functions, methods, and
 * headings in file order, and after them its fields, properties, events, and
 * variables.
 *
 * The outline has a budget, `maxSymbolCharacters`. A file that a generator
 * wrote holds thousands of symbols, and an agent pays for each of them in
 * every later request. An outline that does not fit is cut where the budget
 * ends and says how many symbols of which kinds are left; `offset` goes on
 * from there.
 *
 * A file that changed since it was indexed is outlined as it was, without
 * source, and is named in `staleFiles` when its source was asked for.
 */
export async function getFileSymbols(
  root: string,
  file: string,
  refresh = false,
  options: FileSymbolsOptions = {},
): Promise<FileSymbolsResult> {
  const budget = Math.max(
    0,
    Math.min(MAX_OUTLINE_CHARACTERS, Math.floor(options.maxSymbolCharacters ?? OUTLINE_CHARACTERS)),
  );
  return withStructuralIndex(
    root,
    { refresh, repairStale: options.repairStale !== false },
    async (index, build) => {
      const stale = new Set<string>();
      // Symbols and hashes come from one view of the index; the hash then
      // guards every source read against a file that changed afterwards.
      const { path, page, total, omittedKinds, hashes } = index.snapshot(() => {
        const found = outlineOrder(symbolsForFile(index, file));
        const listed = outlinePage(found, options.offset ?? 0, budget);
        // Counted in a map: `constructor` is a kind, and every object has a
        // property of that name.
        const left = new Map<StructuralSymbolKind, number>();
        for (const symbol of found.slice(listed.offset + listed.symbols.length)) {
          left.set(symbol.kind, (left.get(symbol.kind) ?? 0) + 1);
        }
        return {
          path: found[0]?.path ?? file,
          page: listed,
          total: found.length,
          omittedKinds: Object.fromEntries(left) as Partial<Record<StructuralSymbolKind, number>>,
          hashes: symbolSourceHashes(index, listed.symbols),
        };
      });
      const sourceContexts = await getSymbolSourceContexts(root, page.symbols, options, hashes, stale);
      const curatedContext = await loadCuratedContext(root, [path]);
      return {
        file,
        path,
        symbols: page.symbols,
        totalSymbols: total,
        offset: page.offset,
        omittedSymbols: page.omitted,
        omittedKinds,
        sourceContexts,
        ...staleFilesOf(stale, [path]),
        ...(curatedContext === undefined ? {} : { curatedContext }),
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
 * A focus that is a class or a table also answers with its members and with
 * the files that use it, by a reference to one of them as well. A focus whose
 * callers were asked for and that no resolved reference leads to also
 * answers with the lines of text that name it; a function or method whose
 * name is on too many lines for that answers with how its owner is used. A
 * symbol that a call reaches through members answers with those members.
 *
 * A query that names no symbol is searched as text. When the source holds it,
 * the trace starts from the first symbols that do, and says so in `anchor`.
 * With `maxAnchors: 0` it does not, and `missing` lists the lines that write
 * the name.
 *
 * The symbols and references are those of the index. The text of a file that
 * changed since it was indexed is left out, and `staleFiles` names the file.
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
      const stale = new Set<string>();
      const levels = Math.max(0, Math.floor(depth));
      const followed = options.followChain === true && levels > 0;
      const room = options.maxSymbols ?? (followed || options.also?.length ? FOLLOWED_SYMBOLS : undefined);
      const chainRoom = options.maxChainSymbols ?? CHAIN_SYMBOLS;
      const request = options.also?.length
        ? { query, also: options.also, limit: room ?? FOLLOWED_SYMBOLS }
        : query;
      const reach = (given: readonly string[] | null) => index.snapshot(() => {
        const whole = given !== null
          // A trace that starts from a text takes its levels and is not
          // followed past them.
          ? traceStructuralSymbols(index, query, given, direction, depth)
          : followed
            ? followStructuralChain(index, request, direction, room ?? FOLLOWED_SYMBOLS, chainRoom, levels)
            : traceStructuralGraph(index, request, direction, depth);
        const nearest = room === undefined
          ? { trace: whole, omittedSymbols: 0 }
          : followed && given === null
            ? nearestOfTrace(whole, room, chainRoom, levels)
            : nearestOfTrace(whole, room);
        const focusIds = new Set(whole.focus.map((symbol) => symbol.id));
        const callersAsked = given === null && whole.found && levels > 0 && direction !== "outgoing";
        // The callers were asked for and the whole trace found none.
        const unreferenced = callersAsked && !whole.edges.some((edge) => focusIds.has(edge.to));
        const used = unreferenced
          ? ownerUse(index, whole.focus, OWNER_REFERENCED, OWNER_UNREFERENCED)
          : null;
        return {
          ...nearest,
          found: whole.found,
          hashes: symbolSourceHashes(index, nearest.trace.symbols),
          // What a symbol that was found by a text declares was not asked for.
          held: given === null ? declaredMembers(index, whole.focus, MEMBERS_READ) : [],
          unreferenced,
          used,
          usedHashes: symbolSourceHashes(index, used?.referenced.map((item) => item.from) ?? []),
          users: callersAsked ? typeUsers(index, whole.focus, { maxFiles: options.maxUserFiles }) : null,
          through: callPathMembers(index, nearest.trace, THROUGH_LISTED),
        };
      });
      let reached = reach(null);
      // The query names no symbol. The source may still hold it as text.
      let anchored: Awaited<ReturnType<typeof anchorsInText>> = null;
      const maxAnchors = Math.floor(options.maxAnchors ?? ANCHORS);
      if (!reached.found && typeof request === "string" && maxAnchors > 0) {
        try {
          anchored = await anchorsInText(
            root,
            index,
            query,
            maxAnchors,
            options.maxAnchorLines ?? ANCHOR_LINES_LISTED,
            options.maxAnchorHolders ?? ANCHOR_HOLDERS,
            options.maxMentionFiles ?? MENTION_SEARCH_FILES,
            stale,
          );
        } catch (error) {
          // A search of the text also opens the curated graph. Where that
          // file is missing the trace is the miss it was.
          if (!isStaleSourceError(error)) throw error;
        }
        if (anchored !== null && anchored.focus.length > 0) {
          const started = reach(anchored.focus.map((anchor) => anchor.symbolId));
          if (started.found) reached = started;
          else anchored = null;
        }
      }
      const chain = followed && anchored === null;
      const { hashes, held, unreferenced, used, usedHashes } = reached;
      const sourceContexts = await getTraceSourceContexts(
        root,
        reached.trace,
        options,
        hashes,
        stale,
        anchored?.focus ?? [],
      );
      let trace = reached.trace;
      let omittedSymbols = reached.omittedSymbols;
      if (chain) {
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
      let owner: TraceOwner | null = null;
      if (unreferenced) {
        const maxFiles = options.maxMentionFiles ?? MENTION_SEARCH_FILES;
        try {
          mentions = await mentionsOfFocus(
            root,
            index,
            trace.focus,
            held,
            options.maxMentions ?? MENTIONS_LISTED,
            maxFiles,
            stale,
            used?.holders ?? [],
          );
          // Lines that name the focus are the answer where they can be read:
          // few of them, or some behind its class or a member that holds it.
          // A name on more lines than that leaves only its owner to ask.
          if (
            used !== null &&
            mentions !== null &&
            mentions.broader === undefined &&
            mentions.total > COMMON_NAME_LINES
          ) {
            owner = await ownerOfFocus(root, index, used, usedHashes, maxFiles, stale);
          }
        } catch (error) {
          // The curated graph is missing. The trace itself is read from the
          // index and still answers.
          if (!isStaleSourceError(error)) throw error;
        }
      }
      if (options.includeDispatch && options.includeBody && !mentions && !chain &&
        index.fileCount() <= (options.maxMentionFiles ?? MENTION_SEARCH_FILES)) {
        try {
          mentions = await groupedCallMentions(
            root, index, trace, options.maxMentions ?? MENTIONS_LISTED, stale,
          );
        } catch (error) {
          if (!isStaleSourceError(error)) throw error;
        }
      }
      const missing = levels > 0 && direction !== "outgoing" && anchored === null
        ? await mentionsOfMissed(root, index, trace, options, stale)
        : [];
      const users = await traceTypeUsers(root, reached.users?.users ?? [], options.maxUserFiles, stale);
      const omittedUsers = reached.users?.omittedTypes ?? 0;
      const listed = new Set(trace.symbols.map((symbol) => symbol.id));
      const dispatch = options.includeDispatch && options.includeBody && !chain
        ? await dispatchEvidence(root, index, trace, hashes, Math.min(1_200, sourceBudget(options.maxSourceCharacters) - sourceLength(sourceContexts)), stale)
        : undefined;
      const curatedContext = await loadCuratedContext(
        root,
        trace.symbols.map((symbol) => symbol.path),
      );
      return {
        trace,
        ...(dispatch && { dispatch }),
        omittedSymbols,
        members: listedMembers(
          held,
          trace.focus,
          sourceContexts,
          options.maxMembers ?? MEMBERS_LISTED,
        ),
        ...(users.length === 0 ? {} : { users }),
        ...(omittedUsers === 0 ? {} : { omittedUsers }),
        mentions,
        ...(missing.length === 0 ? {} : { missing }),
        owner,
        through: reached.through.filter((path) => listed.has(path.symbolId)),
        anchor: anchored?.anchor ?? null,
        sourceContexts,
        ...staleFilesOf(stale, trace.symbols.map((symbol) => symbol.path)),
        ...(curatedContext === undefined ? {} : { curatedContext }),
        build,
      };
    },
  );
}
