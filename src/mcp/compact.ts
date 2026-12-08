import type {
  FileSymbolsResult,
  StructuralSymbolSource,
  TraceResult,
} from "../application/structural-query.js";
import type {
  StructuralAskResult,
  StructuralSymbolSearchResult,
} from "../application/structural-search.js";
import type {
  StructuralBuildMetrics,
  StructuralGrepResult,
  StructuralReferenceKind,
  StructuralSymbol,
  StructuralSymbolKind,
} from "../domain/structural.js";

/**
 * Compact views of the read results for agents.
 *
 * An agent pays for every character it is sent. The application results repeat
 * each path and symbol id several times, which made a file outline larger than
 * the file it describes. These views say each fact once. A symbol id already
 * holds the path, the kind, and the qualified name, so they are not repeated
 * next to it. The CLI and the library keep the complete results.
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

function regularId(symbol: StructuralSymbol): string {
  return symbol.kind === "file"
    ? `${symbol.path}#file`
    : `${symbol.path}#${symbol.kind}:${symbol.qualifiedName}`;
}

/** A symbol listed under the path of its file. */
function compactFileSymbol(symbol: StructuralSymbol): CompactFileSymbol {
  return {
    kind: symbol.kind,
    name: symbol.qualifiedName,
    lines: lines(symbol),
    ...signature(symbol),
    ...(symbol.id === regularId(symbol) ? {} : { id: symbol.id }),
    ...(symbol.partial ? { partial: true as const } : {}),
  };
}

export function compactFileSymbols(result: FileSymbolsResult) {
  return {
    // The one file the request resolved to; a base name is answered by its path.
    path: result.symbols[0]?.path ?? result.file,
    symbols: result.symbols.map(compactFileSymbol),
    sourceContexts: result.sourceContexts.map(compactSource),
    ...refreshed(result.build),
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

export interface CompactEdges {
  to: string;
  kind: StructuralReferenceKind;
  /** Every symbol that references `to` this way, once each. */
  from: string[];
}

export function compactTrace(result: TraceResult) {
  const groups = new Map<string, CompactEdges>();
  const seen = new Set<string>();
  for (const edge of result.trace.edges) {
    const key = `${edge.kind}\n${edge.to}`;
    // Two call sites in one symbol are the same fact for a reader of the graph.
    const pair = `${key}\n${edge.from}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    const group = groups.get(key) ?? { to: edge.to, kind: edge.kind, from: [] };
    group.from.push(edge.from);
    groups.set(key, group);
  }
  const members = compactMembers(result);
  const omittedMembers = result.members.reduce((total, group) => total + group.omitted, 0);
  const mentions = result.mentions;
  return {
    trace: {
      query: result.trace.query,
      direction: result.trace.direction,
      depth: result.trace.depth,
      found: result.trace.found,
      ambiguous: result.trace.ambiguous,
      focus: result.trace.focus.map((symbol) => symbol.id),
      symbols: result.trace.symbols.map(compactSymbol),
      // Symbols the trace reached that are farther from the focus than the
      // ones listed; absent when every symbol is listed.
      ...(result.omittedSymbols > 0 ? { omittedSymbols: result.omittedSymbols } : {}),
      edges: [...groups.values()],
      // What a class or table in the focus declares, as a file outline lists
      // it: the id of a member is `<path>#<kind>:<name>` unless `id` is given.
      ...(members.length > 0 ? { members } : {}),
      ...(omittedMembers > 0 ? { omittedMembers } : {}),
      // Lines of text that name a focus without resolved callers; they are
      // not edges. Absent when no search ran.
      ...(mentions === null
        ? {}
        : {
          mentions: {
            pattern: mentions.pattern,
            total: mentions.total,
            groups: mentions.groups.map((group) => ({
              symbol: group.symbolId,
              // Given only when the symbol has more matching lines than listed.
              ...(group.totalHits > group.hits.length ? { totalHits: group.totalHits } : {}),
              hits: group.hits,
            })),
            ...(mentions.broader === undefined ? {} : { broader: mentions.broader }),
          },
        }),
      suggestions: result.trace.suggestions.map((suggestion) => ({
        ...compactSymbol(suggestion.symbol),
        score: suggestion.score,
      })),
    },
    sourceContexts: result.sourceContexts.map(compactSource),
    ...refreshed(result.build),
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
    groups: result.groups.map((group) => ({
      symbol: group.symbolId,
      inDegree: group.inDegree,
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
    ...refreshed(result.build),
  };
}

export function compactAsk(result: StructuralAskResult) {
  return {
    query: result.query,
    hits: compactHits(result),
    sourceContexts: result.sourceContexts.map(compactSource),
    calleeCruxes: result.calleeCruxes.map(compactSource),
    curatedNodes: result.curatedNodes,
    ...refreshed(result.build),
  };
}
