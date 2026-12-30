import type { CuratedPathContext } from "../domain/query.js";
import type { StructuralBridgesResult } from "./bridges.js";
import type { ProjectConfigQueryResult } from "./config-query.js";
import type { ProjectImpactReport } from "./impact.js";
import type {
  FileSymbolsResult,
  StructuralSymbolSource,
  TraceMentions,
  TraceOwner,
  TraceResult,
} from "./structural-query.js";
import type {
  StructuralAskResult,
  StructuralSymbolSearchResult,
} from "./structural-search.js";
import type { TableTypes } from "./table-types.js";
import type { TraceTypeUsers, TraceUserFile } from "./trace-users.js";
import {
  regularSymbolId,
  type StructuralBuildMetrics,
  type StructuralGrepResult,
  type StructuralReferenceKind,
  type StructuralSymbol,
  type StructuralSymbolKind,
} from "../domain/structural.js";
import { traceReadingOrder } from "../structural/queries.js";

/**
 * Compact views of the read results for agents.
 *
 * An agent pays for every character it is sent. The application results repeat
 * each path and symbol id several times, which made a file outline larger than
 * the file it describes. These views say each fact once. A symbol id already
 * holds the path, the kind, and the qualified name, so they are not repeated
 * next to it. The MCP read tools and `strellis --agent` return these views
 * through `agent-read.ts`; the CLI otherwise and the library keep the complete
 * results.
 */

export interface CompactSymbol {
  /** `<path>#<kind>:<qualified name>`; accepted as a trace query. */
  id: string;
  /** First and last line. */
  lines: [number, number];
  /** The declaration text. A file has none: its name says everything. */
  signature?: string;
  partial?: true;
}

export interface CompactFileSymbol {
  kind: StructuralSymbolKind;
  /** The qualified name; the id is `<path>#<kind>:<name>` unless `id` is given. */
  name: string;
  lines: [number, number];
  signature?: string;
  /** Present only when the id does not follow the rule, as for a repeated name. */
  id?: string;
  partial?: true;
}

export interface CompactSource {
  symbol: string;
  lines: [number, number];
  text: string;
  truncated?: true;
}

/** What a read had to refresh before it could answer; absent when nothing. */
export interface CompactRefresh {
  parsedFiles: number;
  removedFiles: number;
  durationMs: number;
}

function lines(symbol: StructuralSymbol): [number, number] {
  return [symbol.span.startLine, symbol.span.endLine];
}

function signature(symbol: StructuralSymbol): { signature?: string } {
  return symbol.kind === "file" ? {} : { signature: symbol.signature };
}

export function compactSymbol(symbol: StructuralSymbol): CompactSymbol {
  return {
    id: symbol.id,
    lines: lines(symbol),
    ...signature(symbol),
    ...(symbol.partial ? { partial: true as const } : {}),
  };
}

function compactSource(source: StructuralSymbolSource): CompactSource {
  return {
    symbol: source.symbolId,
    lines: [source.context.startLine, source.context.endLine],
    text: source.context.text,
    ...(source.context.truncated ? { truncated: true as const } : {}),
  };
}

function refreshed(build: StructuralBuildMetrics): { refreshed?: CompactRefresh } {
  if (build.parsedFiles === 0 && build.removedFiles === 0) return {};
  return {
    refreshed: {
      parsedFiles: build.parsedFiles,
      removedFiles: build.removedFiles,
      durationMs: build.durationMs,
    },
  };
}

/**
 * Set when the index could not be written where the read ran, as in a
 * read-only sandbox, so the read used it as stored without checking for
 * changed files; absent otherwise.
 */
function readOnlyIndex(source: { readOnly?: true | undefined }): { readOnlyIndex?: true } {
  return source.readOnly === true ? { readOnlyIndex: true } : {};
}

// The changed files a result names. After a large update a search can meet
// hundreds of them; the ones the result shows something of come first.
const STALE_FILES_LISTED = 20;

/**
 * The files whose text a read needed and that are no longer as they were
 * indexed, and how many more there are; absent when it met none.
 */
function staleFiles(
  result: { staleFiles?: string[] | undefined },
): { staleFiles?: string[]; omittedStaleFiles?: number } {
  const files = result.staleFiles ?? [];
  if (files.length === 0) return {};
  return {
    staleFiles: files.slice(0, STALE_FILES_LISTED),
    ...(files.length > STALE_FILES_LISTED ? { omittedStaleFiles: files.length - STALE_FILES_LISTED } : {}),
  };
}

/** A symbol listed under the path of its file. */
function compactFileSymbol(symbol: StructuralSymbol): CompactFileSymbol {
  return {
    kind: symbol.kind,
    name: symbol.qualifiedName,
    lines: lines(symbol),
    ...signature(symbol),
    ...(symbol.id === regularSymbolId(symbol) ? {} : { id: symbol.id }),
    ...(symbol.partial ? { partial: true as const } : {}),
  };
}

function compactCurated(context: CuratedPathContext | undefined) {
  if (context === undefined) return {};
  if (context.nodes.length === 0 && context.invariants.length === 0 && context.skills.length === 0) {
    return {};
  }
  return {
    curated: {
      ...(context.nodes.length > 0
        ? {
          nodes: context.nodes.map((n) => ({
            id: n.id,
            name: n.name,
            kind: n.kind,
            ...(n.locked ? { locked: true as const } : {}),
          })),
        }
        : {}),
      ...(context.invariants.length > 0
        ? {
          invariants: context.invariants.map((inv) => ({
            id: inv.id,
            name: inv.name,
            summary: inv.summary,
          })),
        }
        : {}),
      ...(context.skills.length > 0 ? { skills: context.skills } : {}),
    },
  };
}

export function compactFileSymbols(result: FileSymbolsResult) {
  return {
    // The one file the request resolved to; a base name is answered by its path.
    path: result.path,
    // An outline that was cut says so before its symbols: how many are left,
    // of which kinds, and where they start. A whole outline says none of it.
    ...(result.omittedSymbols > 0
      ? {
          omittedSymbols: result.omittedSymbols,
          omittedKinds: result.omittedKinds,
          nextOffset: result.offset + result.symbols.length,
        }
      : {}),
    symbols: result.symbols.map(compactFileSymbol),
    sourceContexts: result.sourceContexts.map(compactSource),
    ...staleFiles(result),
    ...compactCurated(result.curatedContext),
    ...refreshed(result.build),
    ...readOnlyIndex(result.build),
  };
}

/** The members of the focus by file, each path once. */
function compactMembers(result: TraceResult): Array<{ path: string; symbols: CompactFileSymbol[] }> {
  const files = new Map<string, CompactFileSymbol[]>();
  for (const group of result.members) {
    for (const member of group.members) {
      const symbols = files.get(member.path) ?? [];
      symbols.push(compactFileSymbol(member));
      files.set(member.path, symbols);
    }
  }
  return [...files].map(([path, symbols]) => ({ path, symbols }));
}

/** A symbol of a trace with everything the trace says about it. */
export interface CompactTraceSymbol {
  /** `<path>#<kind>:<qualified name>`; accepted as a trace query. */
  id: string;
  /** First and last line. */
  lines: [number, number];
  /** Set on the symbols the query named. */
  focus?: true;
  /** The declaration text; left out where `source` shows it. */
  signature?: string;
  partial?: true;
  /**
   * The listed symbols that reference this one, by the kind of reference,
   * once each, as `<symbol>:<line>`: the line of the reference in the file of
   * that symbol, and `:<line>,<line>` where it references this one on several
   * lines. A symbol is named by its qualified name, the end of its id; by its
   * id where two listed symbols carry that name, and when it is a file.
   */
  referencedBy?: Partial<Record<StructuralReferenceKind, string[]>>;
  /**
   * The fields, properties, and events that listed calls of this symbol are
   * made through, as in `session.Player.Bag.Clear()`. The index reads those
   * calls from the types the members are declared with.
   */
  through?: CompactSymbol[];
  /** Further such members that are not listed. */
  omittedThrough?: number;
  /** `lines` is given only when the text is not the whole symbol. */
  source?: {
    lines?: [number, number];
    text: string;
    truncated?: true;
    assignments?: StructuralSymbolSource["assignments"];
    directives?: StructuralSymbolSource["directives"];
  };
}

const spaces = (text: string): string => text.replace(/\s+/g, " ").trim();

// The lines of one symbol that are written behind its name in `referencedBy`.
const REFERENCE_LINES = 4;

/** `Session.Submit:12` and `Session.Submit:12,40`; past four lines, how many more there are. */
function withLines(name: string, lines: readonly number[], others = 0): string {
  const ordered = [...new Set(lines)].sort((left, right) => left - right);
  const more = Math.max(0, ordered.length - REFERENCE_LINES) + others;
  return `${name}:${ordered.slice(0, REFERENCE_LINES).join(",")}${more > 0 ? `+${more}` : ""}`;
}

/**
 * A file that uses a type: for each member the symbols of the file that
 * reference it, written as in `referencedBy`.
 */
function compactUserFile(file: TraceUserFile) {
  // Collected in a map: a member can be called `constructor`, and every object
  // has a property of that name.
  const uses = new Map<string, string[]>();
  let shown = 0;
  for (const use of file.uses) {
    uses.set(use.member, [
      ...uses.get(use.member) ?? [],
      withLines(use.symbolName, use.lines, use.omittedLines),
    ]);
    shown += use.lines.length + use.omittedLines;
  }
  return {
    path: file.path,
    // Given only when the file holds more references than the listed lines.
    ...(file.references > shown ? { references: file.references } : {}),
    uses: Object.fromEntries(uses),
  };
}

/** Who uses a type of the focus: the files with a reference, then those that only name it. */
function compactUsers(users: TraceTypeUsers, _at: number, all: readonly TraceTypeUsers[]) {
  const omittedMentions = (users.totalMentions ?? 0) - users.mentions.length;
  return {
    // Its id where the answer holds two types of that name.
    of: all.some((other) => other !== users && other.of === users.of) ? users.symbolId : users.of,
    totalFiles: users.totalFiles,
    totalReferences: users.totalReferences,
    files: users.files.map(compactUserFile),
    ...(users.omittedFiles > 0 ? { omittedFiles: users.omittedFiles } : {}),
    // Left out when the name stands for another type too.
    ...(users.totalMentions === null
      ? {}
      : { totalMentions: users.totalMentions, mentions: users.mentions }),
    ...(omittedMentions > 0 ? { omittedMentions } : {}),
  };
}

/** Lines of text that name a symbol, as a trace lists them. */
function compactMentions(mentions: TraceMentions) {
  return {
    pattern: mentions.pattern,
    total: mentions.total,
    groups: mentions.groups.map((group) => ({
      symbol: group.symbolId,
      // Given only when the symbol has more matching lines than listed.
      ...(group.totalHits > group.hits.length ? { totalHits: group.totalHits } : {}),
      hits: group.hits,
    })),
    ...(mentions.broader === undefined ? {} : { broader: mentions.broader }),
    ...(mentions.narrower === undefined ? {} : { narrower: mentions.narrower }),
  };
}

/**
 * How the owner of a focus without callers is used. A member is named by its
 * own name: `of` is the rest of its qualified name.
 */
function compactOwner(owner: TraceOwner) {
  return {
    of: owner.of,
    ...(owner.mentions === null ? {} : { mentions: compactMentions(owner.mentions) }),
    referenced: owner.referenced.map((use) => ({
      member: use.member.name,
      // Given only when more than the one listed reference leads to the member.
      ...(use.total > 1 ? { references: use.total } : {}),
      by: use.symbolId,
      line: use.line,
      ...(use.text === null ? {} : { text: use.text }),
    })),
    ...(owner.omittedReferenced > 0 ? { omittedReferenced: owner.omittedReferenced } : {}),
    unreferenced: [...new Set(owner.unreferenced.map((member) => member.name))],
    ...(owner.omittedUnreferenced > 0 ? { omittedUnreferenced: owner.omittedUnreferenced } : {}),
  };
}

/**
 * A trace that says each symbol once: the focus first, then level by level in
 * reading order, each with its source and with the symbols that reference it.
 * An id is written where its symbol is listed and nowhere else, because a
 * path is most of an id and an agent pays for every repeat in every request
 * that follows.
 */
export function compactTrace(result: TraceResult) {
  const trace = result.trace;
  const byId = new Map(trace.symbols.map((symbol) => [symbol.id, symbol]));
  const carriers = new Map<string, number>();
  for (const symbol of trace.symbols) {
    carriers.set(symbol.qualifiedName, (carriers.get(symbol.qualifiedName) ?? 0) + 1);
  }
  const named = (id: string): string => {
    const symbol = byId.get(id);
    return symbol !== undefined && symbol.kind !== "file" && carriers.get(symbol.qualifiedName) === 1
      ? symbol.qualifiedName
      : id;
  };
  // Two call sites in one symbol are one entry with both lines: a reader of
  // the graph follows the symbol, and one who cites the call needs the line.
  const references = new Map<string, Partial<Record<StructuralReferenceKind, Map<string, number[]>>>>();
  for (const edge of trace.edges) {
    const kinds = references.get(edge.to) ?? {};
    const from = (kinds[edge.kind] ??= new Map<string, number[]>());
    from.set(edge.from, [...(from.get(edge.from) ?? []), edge.line]);
    references.set(edge.to, kinds);
  }
  const referencedBy = (id: string): CompactTraceSymbol["referencedBy"] => {
    const kinds = references.get(id);
    if (kinds === undefined) return undefined;
    const output: Partial<Record<StructuralReferenceKind, string[]>> = {};
    for (const [kind, from] of Object.entries(kinds) as Array<[StructuralReferenceKind, Map<string, number[]>]>) {
      output[kind] = [...from].map(([symbol, lines]) => withLines(named(symbol), lines));
    }
    return output;
  };
  const through = new Map(result.through.map((path) => [path.symbolId, path]));
  const sources = new Map(result.sourceContexts.map((source) => [source.symbolId, source]));
  const focus = new Set(trace.focus.map((symbol) => symbol.id));
  const symbols = traceReadingOrder(trace).map(({ symbol }): CompactTraceSymbol => {
    const source = sources.get(symbol.id);
    const context = source?.context;
    const fromDeclaration = context !== undefined && context.startLine <= symbol.span.startLine;
    const whole = fromDeclaration && context.endLine === symbol.span.endLine && !context.truncated;
    // A source that starts at the declaration and holds all of it says the
    // signature already.
    const shown = fromDeclaration && spaces(context.text).includes(spaces(symbol.signature));
    const callers = referencedBy(symbol.id);
    const path = through.get(symbol.id);
    return {
      id: symbol.id,
      lines: lines(symbol),
      ...(focus.has(symbol.id) ? { focus: true as const } : {}),
      ...(shown ? {} : signature(symbol)),
      ...(symbol.partial ? { partial: true as const } : {}),
      ...(callers === undefined ? {} : { referencedBy: callers }),
      ...(path === undefined || path.members.length === 0
        ? {}
        : { through: path.members.map(compactSymbol) }),
      ...(path === undefined || path.omitted === 0 ? {} : { omittedThrough: path.omitted }),
      ...(context === undefined
        ? {}
        : {
          source: {
            ...(whole ? {} : { lines: [context.startLine, context.endLine] as [number, number] }),
            text: context.text,
            ...(source?.assignments && { assignments: source.assignments }),
            ...(source?.directives && { directives: source.directives }),
            ...(context.truncated ? { truncated: true as const } : {}),
          },
        }),
    };
  });
  const members = compactMembers(result);
  const omittedMembers = result.members.reduce((total, group) => total + group.omitted, 0);
  const missing = new Map(result.missing?.map(({ query, mentions }) => [query, mentions]));
  // Of a single name that no symbol carries, the lines that still write it
  // stand where those of a focus do.
  const mentions = result.mentions ?? (trace.queries === undefined ? missing.get(trace.query) : undefined);
  return {
    trace: {
      query: trace.query,
      ...(trace.queries && {
        queries: trace.queries.map((asked) => {
          const written = missing.get(asked.query);
          return written === undefined ? asked : { ...asked, mentions: compactMentions(written) };
        }),
      }),
      direction: trace.direction,
      depth: trace.depth,
      found: trace.found,
      ambiguous: trace.ambiguous,
      symbols,
      ...(result.dispatch && { dispatchCandidate: result.dispatch }),
      // Symbols the trace reached that are farther from the focus than the
      // ones listed; absent when every symbol is listed.
      ...(result.omittedSymbols > 0 ? { omittedSymbols: result.omittedSymbols } : {}),
      // The files that use a class or table in the focus, by a reference to
      // it or to a member. Absent for other symbols.
      ...(result.users === undefined ? {} : { users: result.users.map(compactUsers) }),
      ...(result.omittedUsers === undefined ? {} : { omittedUsers: result.omittedUsers }),
      // What a class or table in the focus declares, as a file outline lists
      // it: the id of a member is `<path>#<kind>:<name>` unless `id` is given.
      ...(members.length > 0 ? { members } : {}),
      ...(omittedMembers > 0 ? { omittedMembers } : {}),
      // Lines of text that name a focus without resolved callers, or a name
      // that no symbol carries; they are not edges. Absent when no search ran.
      ...(mentions === undefined ? {} : { mentions: compactMentions(mentions) }),
      // How the class or table that declares a function or method without
      // resolved callers is used: the lines that name it, which of its other
      // methods are referenced and where, and which are not.
      ...(result.owner === null ? {} : { owner: compactOwner(result.owner) }),
      suggestions: trace.suggestions.map((suggestion) => ({
        ...compactSymbol(suggestion.symbol),
        score: suggestion.score,
      })),
    },
    ...staleFiles(result),
    ...compactCurated(result.curatedContext),
    ...refreshed(result.build),
    ...readOnlyIndex(result.build),
  };
}

export function compactGrep(result: StructuralGrepResult) {
  return {
    pattern: result.pattern,
    filesSearched: result.filesSearched,
    totalHits: result.totalHits,
    truncatedHits: result.truncatedHits,
    symbolAttributionRate: result.symbolAttributionRate,
    curatedAttributionRate: result.curatedAttributionRate,
    queryDurationMs: result.queryDurationMs,
    ...staleFiles(result),
    ...(result.unindexedTruncated === true ? { unindexedTruncated: true as const } : {}),
    ...(result.unlistedFiles === undefined ? {} : { unlistedFiles: result.unlistedFiles }),
    ...(result.excludedFiles === undefined ? {} : { excludedFiles: result.excludedFiles }),
    ...(result.excludedFilesTruncated === true ? { excludedFilesTruncated: true as const } : {}),
    ...readOnlyIndex(result),
    groups: result.groups.map((group) => ({
      symbol: group.symbolId,
      inDegree: group.inDegree,
      ...(group.callables && { callables: group.callables }),
      ...(group.curatedNodeIds.length === 0 ? {} : { curatedNodeIds: group.curatedNodeIds }),
      // The hit count of a group is the length of `hits` unless some were cut.
      ...(group.truncatedHits === 0
        ? {}
        : { totalHits: group.totalHits, truncatedHits: group.truncatedHits }),
      ...(group.sourceContext === undefined
        ? {}
        : {
          source: {
            lines: [group.sourceContext.startLine, group.sourceContext.endLine] as [number, number],
            text: group.sourceContext.text,
            ...(group.sourceContext.truncated ? { truncated: true as const } : {}),
          },
        }),
      hits: group.hits.map((hit) => ({
        line: hit.line,
        text: hit.text,
        // The line is longer; `text` is the part around the match.
        ...(hit.truncated === true ? { truncated: true as const } : {}),
        ...(hit.context === undefined
          ? {}
          : {
            context: {
              lines: [hit.context.startLine, hit.context.endLine] as [number, number],
              text: hit.context.text,
              ...(hit.context.truncated ? { truncated: true as const } : {}),
            },
          }),
      })),
    })),
  };
}

function compactHits(result: StructuralSymbolSearchResult) {
  return result.hits.map((hit) => ({
    ...compactSymbol(hit.symbol),
    score: hit.score,
    matchedFields: hit.matchedFields,
    inDegree: hit.inDegree,
    ...(hit.curatedNodeIds.length === 0 ? {} : { curatedNodeIds: hit.curatedNodeIds }),
  }));
}

export function compactSymbolSearch(result: StructuralSymbolSearchResult) {
  return {
    query: result.query,
    hits: compactHits(result),
    ...staleFiles(result),
    ...refreshed(result.build),
    ...readOnlyIndex(result.build),
  };
}

/** These three results say each fact once already; only the metrics of the index go. */
function withoutMetrics<T extends { build: StructuralBuildMetrics }>({ build, ...answer }: T) {
  return { ...answer, ...refreshed(build), ...readOnlyIndex(build) };
}

function withoutTableTypes<T extends TableTypes>({ types, omittedTypes, staleFiles: _, ...answer }: T) {
  return answer;
}

/**
 * The classes that carry the name of a table which no code reads by it, and
 * what to read next: the answer is otherwise as empty as that of a table that
 * nothing uses.
 */
function compactTableTypes(result: TableTypes) {
  if (result.types === undefined) return {};
  return {
    hint: "No code reads a table by this name. `types` are the classes that carry it, as classes generated from " +
      "tables do, with the files that use them. `trace` one by its name for its members and source, with a " +
      "higher `limit` for more of its users.",
    types: result.types.map(compactUsers),
    ...(result.omittedTypes === undefined ? {} : { omittedTypes: result.omittedTypes }),
    ...staleFiles(result),
  };
}

/** What a list left out, said before the list and only when it left something out. */
function omitted<K extends string>(counts: Record<K, number>): Partial<Record<K, number>> {
  return Object.fromEntries(
    Object.entries<number>(counts).filter(([, count]) => count > 0),
  ) as Partial<Record<K, number>>;
}

export function compactConfigQuery(result: ProjectConfigQueryResult) {
  const { table, rowId, query, omittedTables, omittedRows, omittedCodeReaders, ...found } =
    withoutTableTypes(withoutMetrics(result));
  return {
    table,
    rowId,
    query,
    ...omitted({ omittedTables, omittedRows, omittedCodeReaders }),
    ...found,
    ...compactTableTypes(result),
  };
}

export function compactBridges(result: StructuralBridgesResult) {
  const { kinds, targetFilter, offset, omittedEntries, ...found } = withoutTableTypes(withoutMetrics(result));
  return {
    kinds,
    targetFilter,
    ...(omittedEntries > 0 ? { omittedEntries, nextOffset: offset + found.entries.length } : {}),
    ...found,
    ...compactTableTypes(result),
  };
}

export function compactImpact(result: ProjectImpactReport) {
  return withoutMetrics(result);
}

export function compactAsk(result: StructuralAskResult) {
  return {
    query: result.query,
    hits: compactHits(result),
    sourceContexts: result.sourceContexts.map(compactSource),
    calleeCruxes: result.calleeCruxes.map(compactSource),
    ...staleFiles(result),
    curatedNodes: result.curatedNodes,
    ...compactCurated(result.curatedContext),
    ...refreshed(result.build),
    ...readOnlyIndex(result.build),
  };
}
