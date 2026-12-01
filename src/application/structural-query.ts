import type {
  SourceContext,
  StructuralBuildMetrics,
  StructuralSymbol,
  StructuralTrace,
  TraceDirection,
} from "../domain/structural.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import {
  nearestOfTrace,
  symbolsForFile,
  traceReadingOrder,
  traceStructuralGraph,
} from "../structural/queries.js";
import { cjkBigrams } from "../structural/source-evidence.js";
import { readVerifiedSource } from "../infrastructure/source-cache.js";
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

export interface TraceResult {
  trace: StructuralTrace;
  /** Symbols the trace reached and `maxSymbols` left out; 0 without that option. */
  omittedSymbols: number;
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

/** Source for each request in order, until the character budget is used up. */
async function collectSourceContexts(
  root: string,
  requests: Iterable<SourceRequest>,
  maxSourceCharacters: number | undefined,
  hashes: ReadonlyMap<string, string>,
): Promise<StructuralSymbolSource[]> {
  let remaining = Math.max(
    0,
    Math.min(200_000, Math.floor(maxSourceCharacters ?? 20_000)),
  );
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
   * The most symbols to return, nearest to the focus first; every symbol the
   * trace reached when undefined. The result says how many were left out.
   */
  maxSymbols?: number | undefined;
  repairStale?: boolean;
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
      maxLines: step.level === 0 ? options.focusLines : options.neighborLines,
      aroundLine: step.line ?? undefined,
    });
  }
  return collectSourceContexts(root, requests, options.maxSourceCharacters, hashes);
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
      const { trace, omittedSymbols, hashes } = index.snapshot(() => {
        const whole = traceStructuralGraph(index, query, direction, depth);
        const nearest = options.maxSymbols === undefined
          ? { trace: whole, omittedSymbols: 0 }
          : nearestOfTrace(whole, options.maxSymbols);
        return { ...nearest, hashes: symbolSourceHashes(index, nearest.trace.symbols) };
      });
      return {
        trace,
        omittedSymbols,
        sourceContexts: await getTraceSourceContexts(root, trace, options, hashes),
        build,
      };
    },
  );
}
