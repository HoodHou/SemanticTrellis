import { basename, extname } from "node:path";
import {
  isLowerCaseTestPath,
  regularSymbolId,
  type StructuralEdge,
  type StructuralSymbol,
  type StructuralSymbolKind,
  type StructuralSymbolSearchHit,
  type StructuralSymbolSuggestion,
  type StructuralTrace,
  type TraceDirection,
} from "../domain/structural.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import { BoundedBest } from "./bounded-best.js";
import { structuralReader, type StructuralIndexSource } from "./memory-index.js";
import { membersOnCallPath, type MemberPathLookup } from "./resolver.js";

const CALLABLE_SEARCH_KINDS = new Set<StructuralSymbol["kind"]>([
  "function",
  "method",
  "constructor",
  "operator",
]);
/** Whether a symbol of this kind is called: a function, a method, a constructor, an operator. */
export function isCallableKind(kind: StructuralSymbolKind): boolean {
  return CALLABLE_SEARCH_KINDS.has(kind);
}

const TYPE_SEARCH_KINDS = new Set<StructuralSymbol["kind"]>([
  "class",
  "interface",
  "struct",
  "record",
  "type",
]);
const TEST_INTENT_TERMS = new Set([
  "test",
  "spec",
  "verify",
  "verification",
  "coverage",
]);
const CALLABLE_BONUS = 8;
const TYPE_BONUS = 4;
const TEST_PATH_FACTOR = 0.25;
// Points for the symbol whose comments or body best state the query. One
// generic identifier term matched in every field scores about 200 and an exact
// rare identifier about 450, so source evidence outranks the first but not the
// second.
const SOURCE_EVIDENCE_WEIGHT = 400;
// The most a symbol can score beyond its source evidence when it contains
// neither the query nor a term: in-degree, curated provenance, and kind.
const EVIDENCE_ONLY_BONUS = 12 + 6 + CALLABLE_BONUS;
const EVIDENCE_BATCH = 200;

/**
 * The symbols a query names. A query is read the way people and agents write
 * a symbol, most exact first:
 *
 * 1. a symbol id;
 * 2. a qualified name, also with the colon of a Lua method: `Proxy:Send`;
 * 3. the end of a qualified name, as in `Session.Submit` for
 *    `Game.Host.Session.Submit`;
 * 4. an id whose name is only the end of the qualified name, as an agent
 *    writes it from a path and a class it has seen;
 * 5. a bare name.
 *
 * The first step that finds anything answers; several symbols are an
 * ambiguous answer, not a miss.
 */
export function resolveSymbolQuery(source: StructuralIndexSource, query: string): StructuralSymbol[] {
  const reader = structuralReader(source);
  const byId = reader.symbolsWithId(query);
  if (byId.length > 0) return byId;
  const mark = query.indexOf("#");
  if (mark < 0) {
    // Erlang MFA notation: `room_srv:notify_room/2` or `notify_room/2`.
    const arityMatch = /^(.+)\/(\d+)$/.exec(query);
    if (arityMatch !== null) {
      const baseQuery = arityMatch[1] ?? "";
      const arity = Number(arityMatch[2]);
      const baseHits = resolveSymbolQuery(reader, baseQuery);
      const matchingArity = baseHits.filter(
        (symbol) =>
          symbol.callArity !== null &&
          arity >= symbol.callArity.min &&
          (symbol.callArity.max === null || arity <= symbol.callArity.max),
      );
      if (matchingArity.length > 0) return matchingArity;
    }
    const byQualifiedName = reader.symbolsByQualifiedName(query);
    if (byQualifiedName.length > 0) return byQualifiedName;
    // `Table:method` is how Lua and Erlang write and call a member of a module.
    const dotted = query.replace(/:+/g, ".");
    if (dotted !== query) {
      const byDottedName = reader.symbolsByQualifiedName(dotted);
      if (byDottedName.length > 0) return byDottedName;
    }
    const bySuffix = reader.symbolsByQualifiedSuffix(dotted);
    if (bySuffix.length > 0) return bySuffix;
    return reader.symbolsByName(query);
  }
  // `path#kind:Name`, where Name may leave out the namespace.
  const path = query.slice(0, mark);
  const rest = query.slice(mark + 1);
  const colon = rest.indexOf(":");
  const kind = colon < 0 ? null : rest.slice(0, colon);
  const name = colon < 0 ? rest : rest.slice(colon + 1);
  if (name.length === 0) return [];
  const candidates = [
    ...reader.symbolsByQualifiedName(name),
    ...reader.symbolsByQualifiedSuffix(name),
    ...(name.includes(".") ? [] : reader.symbolsByName(name)),
  ];
  const seen = new Set<string>();
  return candidates.filter((symbol) => {
    if (symbol.path !== path || (kind !== null && symbol.kind !== kind)) return false;
    if (seen.has(symbol.id)) return false;
    seen.add(symbol.id);
    return true;
  });
}

function normalizedWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean);
}

function normalizedSearchTerm(value: string): string {
  if (
    value.length > 4 &&
    value.endsWith("s") &&
    !value.endsWith("ss") &&
    !value.endsWith("us") &&
    !value.endsWith("is")
  ) {
    return value.slice(0, -1);
  }
  return value;
}

/** `normalized` is the trimmed, lower-cased query and `queryWords` its words. */
function suggestionScore(
  symbol: StructuralSymbol,
  normalized: string,
  queryWords: readonly string[],
): number {
  const name = symbol.name.toLowerCase();
  const qualifiedName = symbol.qualifiedName.toLowerCase();
  if (name === normalized || qualifiedName === normalized) return 100;
  if (name.startsWith(normalized)) return 70;
  if (qualifiedName.startsWith(normalized) || qualifiedName.endsWith(`.${normalized}`)) return 60;
  if (name.includes(normalized)) return 45;
  if (qualifiedName.includes(normalized)) return 35;
  const symbolWords = new Set(normalizedWords(`${symbol.name} ${symbol.qualifiedName}`));
  return queryWords.reduce((score, word) => score + (symbolWords.has(word) ? 8 : 0), 0);
}

export function suggestStructuralSymbols(
  source: StructuralIndexSource,
  query: string,
  limit = 5,
): StructuralSymbolSuggestion[] {
  const reader = structuralReader(source);
  const normalized = query.trim().toLowerCase();
  // Every positive suggestion score implies that the query or one of its
  // words occurs in the symbol's name or qualified name.
  const queryWords = normalizedWords(normalized);
  const needles = [...new Set([normalized, ...queryWords])];
  const best = new BoundedBest<StructuralSymbolSuggestion>(
    Math.max(1, Math.floor(limit)),
    (left, right) => right.score - left.score || left.symbol.id.localeCompare(right.symbol.id),
  );
  for (const candidate of reader.searchCandidates(needles, null, false)) {
    const score = suggestionScore(candidate.symbol, normalized, queryWords);
    if (score > 0) best.offer({ symbol: candidate.symbol, score });
  }
  return best.values();
}

interface SearchContext {
  normalized: string;
  queryWords: string[];
  terms: string[];
  idf: Map<string, number>;
  totalQueryWeight: number;
  testIntent: boolean;
  curatedByPath: ReadonlyMap<string, readonly string[]>;
  sourceEvidence: ReadonlyMap<string, number>;
}

function scoreSymbol(
  symbol: StructuralSymbol,
  degree: number,
  context: SearchContext,
): StructuralSymbolSearchHit | null {
  const { normalized, terms, idf, totalQueryWeight, testIntent } = context;
  const name = symbol.name.toLowerCase();
  const qualifiedName = symbol.qualifiedName.toLowerCase();
  const signature = symbol.signature.toLowerCase();
  const path = symbol.path.toLowerCase();
  const matchedFields = new Set<string>();
  const matchedTerms = new Set<string>();
  let score = suggestionScore(symbol, normalized, context.queryWords);
  if (name.includes(normalized)) matchedFields.add("name");
  else if (qualifiedName.includes(normalized)) matchedFields.add("qualifiedName");
  for (const term of terms) {
    const weight = idf.get(term) ?? 1;
    let matched = false;
    if (name.includes(term)) {
      score += 14 * weight;
      matchedFields.add("name");
      matched = true;
    }
    if (qualifiedName.includes(term)) {
      score += 9 * weight;
      matchedFields.add("qualifiedName");
      matched = true;
    }
    if (signature.includes(term)) {
      score += 5 * weight;
      matchedFields.add("signature");
      matched = true;
    }
    if (path.includes(term)) {
      score += 3 * weight;
      matchedFields.add("path");
      matched = true;
    }
    if (matched) matchedTerms.add(term);
  }
  if (matchedTerms.size > 0 && totalQueryWeight > 0) {
    const matchedWeight = [...matchedTerms].reduce(
      (total, term) => total + (idf.get(term) ?? 1),
      0,
    );
    const coverage = matchedWeight / totalQueryWeight;
    score += coverage * 20;
    if (terms.length > 1 && matchedTerms.size === terms.length) score += 12;
  }
  const evidence = context.sourceEvidence.get(symbol.id) ?? 0;
  if (evidence > 0) {
    score += SOURCE_EVIDENCE_WEIGHT * evidence;
    matchedFields.add("source");
  }
  if (score > 0) score += Math.min(12, Math.log2(degree + 1) * 2);
  const curatedNodeIds = [...new Set(context.curatedByPath.get(symbol.path) ?? [])].sort();
  if (curatedNodeIds.length > 0 && score > 0) score += 6;
  if (CALLABLE_SEARCH_KINDS.has(symbol.kind)) {
    score += CALLABLE_BONUS;
  } else if (TYPE_SEARCH_KINDS.has(symbol.kind)) {
    score += TYPE_BONUS;
  }
  if (isLowerCaseTestPath(path) && !testIntent) score *= TEST_PATH_FACTOR;
  if (score <= 0) return null;
  return {
    symbol,
    score: Number(score.toFixed(3)),
    matchedFields: [...matchedFields].sort(),
    inDegree: degree,
    curatedNodeIds,
  };
}

interface KindTier {
  kinds: StructuralSymbolKind[];
  testPath: boolean | null;
  score: number;
}

/**
 * A callable or type that matches nothing still scores by its kind. These
 * tiers list those scores from best to worst, so a search reads a tier only
 * while it can still change the result.
 */
function kindTiers(testIntent: boolean): KindTier[] {
  const callables = [...CALLABLE_SEARCH_KINDS];
  const types = [...TYPE_SEARCH_KINDS];
  if (testIntent) {
    return [
      { kinds: callables, testPath: null, score: CALLABLE_BONUS },
      { kinds: types, testPath: null, score: TYPE_BONUS },
    ];
  }
  return [
    { kinds: callables, testPath: false, score: CALLABLE_BONUS },
    { kinds: types, testPath: false, score: TYPE_BONUS },
    { kinds: callables, testPath: true, score: CALLABLE_BONUS * TEST_PATH_FACTOR },
    { kinds: types, testPath: true, score: TYPE_BONUS * TEST_PATH_FACTOR },
  ];
}

export function searchStructuralSymbols(
  source: StructuralIndexSource,
  query: string,
  limit = 20,
  curatedByPath: ReadonlyMap<string, readonly string[]> = new Map(),
  pathPrefix: string | null = null,
  sourceEvidence: ReadonlyMap<string, number> = new Map(),
): StructuralSymbolSearchHit[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const reader = structuralReader(source);
  const queryWords = normalizedWords(normalized);
  const terms = [...new Set(queryWords.map(normalizedSearchTerm))];
  const prefix = pathPrefix
    ?.replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "") || null;
  return reader.snapshot(() => {
    const statistics = reader.termFrequencies(terms, prefix);
    const documentFrequency = new Map(
      terms.map((term, index) => [term, statistics.frequencies[index] ?? 0]),
    );
    const idf = new Map(
      terms.map((term) => [
        term,
        Math.log((statistics.documents + 1) / ((documentFrequency.get(term) ?? 0) + 1)) + 1,
      ]),
    );
    const searchableTerms = terms.filter((term) => (documentFrequency.get(term) ?? 0) > 0);
    const context: SearchContext = {
      normalized,
      queryWords,
      terms,
      idf,
      totalQueryWeight: searchableTerms.reduce((total, term) => total + (idf.get(term) ?? 1), 0),
      testIntent: terms.some((term) => TEST_INTENT_TERMS.has(term)),
      curatedByPath,
      sourceEvidence,
    };
    const keep = Math.max(1, Math.floor(limit));
    const best = new BoundedBest<StructuralSymbolSearchHit>(
      keep,
      (left, right) => right.score - left.score || left.symbol.id.localeCompare(right.symbol.id),
    );
    // A symbol that contains neither the query nor a term scores only by kind.
    const needles = [...new Set([normalized, ...terms])];
    const scoredEvidence = new Set<string>();
    for (const candidate of reader.searchCandidates(needles, prefix, true)) {
      if (sourceEvidence.has(candidate.symbol.id)) scoredEvidence.add(candidate.symbol.id);
      const hit = scoreSymbol(candidate.symbol, candidate.inDegree, context);
      if (hit !== null) best.offer(hit);
    }
    // Symbols that only source text matches are not among the candidates.
    // They are read from the strongest evidence down, until none can still
    // enter the result.
    const evidenceOnly = [...sourceEvidence]
      .filter(([id, evidence]) => evidence > 0 && !scoredEvidence.has(id))
      .sort((left, right) => right[1] - left[1]);
    for (let start = 0; start < evidenceOnly.length; start += EVIDENCE_BATCH) {
      const batch = evidenceOnly.slice(start, start + EVIDENCE_BATCH);
      const strongest = batch[0]?.[1] ?? 0;
      const worst = best.worst;
      if (
        best.full &&
        worst !== undefined &&
        worst.score > SOURCE_EVIDENCE_WEIGHT * strongest + EVIDENCE_ONLY_BONUS + 0.001
      ) {
        break;
      }
      const ids = batch.map(([id]) => id);
      const degrees = reader.inDegrees(ids);
      for (const symbol of reader.symbolsWithIds(ids)) {
        if (prefix !== null && symbol.path !== prefix && !symbol.path.startsWith(`${prefix}/`)) {
          continue;
        }
        const hit = scoreSymbol(symbol, degrees.get(symbol.id) ?? 0, context);
        if (hit !== null) best.offer(hit);
      }
    }
    for (const tier of kindTiers(context.testIntent)) {
      const worst = best.worst;
      if (best.full && worst !== undefined && worst.score > tier.score) break;
      const firstIds = new BoundedBest<string>(keep, (left, right) => left.localeCompare(right));
      for (const id of reader.unmatchedSymbolIds(needles, tier.kinds, tier.testPath, prefix)) {
        // A symbol with source evidence was scored above.
        if ((sourceEvidence.get(id) ?? 0) > 0) continue;
        firstIds.offer(id);
      }
      const ids = firstIds.values();
      if (ids.length === 0) continue;
      const symbols = reader.symbolsById(ids);
      const degrees = reader.inDegrees(ids);
      for (const id of ids) {
        const symbol = symbols.get(id);
        if (symbol === undefined) continue;
        const hit = scoreSymbol(symbol, degrees.get(id) ?? 0, context);
        if (hit !== null) best.offer(hit);
      }
    }
    return best.values();
  });
}

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./.test(path);
}

function isSyntheticTestCallback(symbol: StructuralSymbol): boolean {
  return symbol.kind === "callback" &&
    /^(?:it|test|describe|beforeEach|afterEach|beforeAll|afterAll)\b/.test(symbol.name);
}

function calleeRoleBias(path: string): number {
  const normalized = path.replace(/\\/g, "/");
  if (/(?:^|\/)domain(?:\/|$)/.test(normalized)) return 40;
  if (/(?:^|\/)infrastructure(?:\/|$)/.test(normalized)) return -20;
  return 0;
}

export function selectCalleeCruxSymbols(
  source: StructuralIndexSource,
  hits: readonly StructuralSymbolSearchHit[],
  query: string,
  limit = 2,
): StructuralSymbol[] {
  const reader = structuralReader(source);
  const selected = new Set(hits.map((hit) => hit.symbol.id));
  return reader.snapshot(() => {
    const outgoing = new Map<string, StructuralEdge[]>();
    const targetIds = new Set<string>();
    for (const edge of reader.edgesFrom([...selected])) {
      if (edge.kind !== "call" && edge.kind !== "invoke" && edge.kind !== "construct") continue;
      const values = outgoing.get(edge.from) ?? [];
      values.push(edge);
      outgoing.set(edge.from, values);
      targetIds.add(edge.to);
    }
    const byId = reader.symbolsById([...targetIds]);
    const inDegree = reader.inDegrees([...targetIds]);
    const terms = [...new Set(normalizedWords(query.trim().toLowerCase()).map(normalizedSearchTerm))];
    const testIntent = terms.some((term) => TEST_INTENT_TERMS.has(term));
    const ranked: Array<{ symbol: StructuralSymbol; score: number; crossFile: boolean }> = [];
    const seen = new Set<string>();
    hits.forEach((hit, hitIndex) => {
      for (const edge of outgoing.get(hit.symbol.id) ?? []) {
        const symbol = byId.get(edge.to);
        if (symbol === undefined || selected.has(symbol.id) || seen.has(symbol.id)) continue;
        if (symbol.kind === "file") continue;
        if (!testIntent && (isTestPath(symbol.path) || isSyntheticTestCallback(symbol))) continue;
        seen.add(symbol.id);
        const haystack = `${symbol.name} ${symbol.qualifiedName} ${symbol.signature}`.toLowerCase();
        const overlap = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
        const importance = Math.log2((inDegree.get(symbol.id) ?? 0) + 1);
        ranked.push({
          symbol,
          crossFile: symbol.path !== hit.symbol.path,
          score: overlap * 10 + importance + calleeRoleBias(symbol.path) + (hits.length - hitIndex),
        });
      }
    });
    const pool = ranked.some((item) => item.crossFile)
      ? ranked.filter((item) => item.crossFile)
      : ranked;
    return pool
      .sort((left, right) => right.score - left.score || left.symbol.id.localeCompare(right.symbol.id))
      .slice(0, Math.max(0, Math.floor(limit)))
      .map((item) => item.symbol);
  });
}

/** The most levels a trace walks on either side of its focus. */
export const MAX_TRACE_DEPTH = 8;

/** How far a followed chain is walked. */
interface ChainRoom {
  /** The levels that are walked whatever they reach. */
  levels: number;
  /** The symbols the walk may reach in all, the focus included. */
  symbols: number;
  /** The symbols it may reach past those levels. */
  beyond: number;
}

/** Related names to walk together, sharing one limit for the returned graph. */
export interface TraceQueries {
  query: string;
  also: readonly string[];
  limit: number;
}

/**
 * Give each name its first match before adding a second match for any name.
 * A common bare name cannot crowd out a specific one. Aliases share a focus.
 */
function groupedFocus(reader: StructuralIndexReader, request: TraceQueries) {
  const names = [...new Set([request.query, ...request.also])];
  const matches = names.map((name) => resolveSymbolQuery(reader, name)
    .sort((a, b) => a.id.localeCompare(b.id)));
  const room = Math.max(names.length, Math.floor(request.limit));
  const focus: StructuralSymbol[] = [];
  const positions = new Map<string, number>();
  const longest = Math.max(...matches.map((group) => group.length));
  for (let i = 0; i < longest && focus.length < room; i += 1) {
    for (const group of matches) {
      const symbol = group[i];
      if (!symbol || positions.has(symbol.id)) continue;
      positions.set(symbol.id, focus.length);
      focus.push(symbol);
      if (focus.length >= room) break;
    }
  }
  const queries = matches.map((group, i) => {
    const indices = group.map((s) => positions.get(s.id)).filter((n) => n !== undefined);
    const omitted = group.length - indices.length;
    return { query: names[i]!, focus: indices, ...(omitted ? { omitted } : {}) };
  });
  return { focus, queries, ambiguous: matches.some((group) => group.length > 1) };
}

/**
 * Walks the references around the symbols a query names, one level at a time.
 * With `room`, the walk is a followed chain: past its first levels it goes on
 * for as long as it has reached no more symbols than its room, and the trace
 * says how many levels it walked. Without it, the walk takes `depth` levels
 * and the trace says so.
 *
 * With `given`, those symbols are the focus and the query is not resolved:
 * the caller found them another way than by their name.
 */
function walkTrace(
  source: StructuralIndexSource,
  request: string | TraceQueries,
  direction: TraceDirection,
  depth: number,
  room: ChainRoom | null,
  given?: readonly StructuralSymbol[],
): StructuralTrace {
  const reader = structuralReader(source);
  const safeDepth = Math.max(0, Math.floor(depth));
  return reader.snapshot(() => {
    const query = typeof request === "string" ? request : request.query;
    const group = typeof request === "string" ? undefined : groupedFocus(reader, request);
    const focus = given ?? group?.focus ?? resolveSymbolQuery(reader, query);
    if (focus.length === 0) {
      return {
        query,
        ...(group && { queries: group.queries }),
        direction,
        depth: room === null ? safeDepth : 0,
        found: false,
        focus: [],
        symbols: [],
        edges: [],
        ambiguous: false,
        suggestions: suggestStructuralSymbols(reader, query),
      };
    }
    const selected = new Set(focus.map((symbol) => symbol.id));
    const traversed = new Map<string, StructuralEdge>();
    // Callers are followed upward and callees downward. A symbol reached
    // downward is not asked for its other callers, and one reached upward is
    // not asked for what else it references: either would leave the chain
    // through the focus, and one shared helper would pull in every symbol
    // that uses it.
    let upward = direction === "outgoing" ? new Set<string>() : new Set(selected);
    let downward = direction === "incoming" ? new Set<string>() : new Set(selected);
    const seenUpward = new Set(upward);
    const seenDownward = new Set(downward);

    let walked = 0;
    let within = 0;
    for (let level = 0; level < safeDepth; level += 1) {
      if (room !== null && level >= room.levels) {
        if (level === room.levels) within = selected.size;
        // A followed chain stops after the level that reached more than can
        // be listed: nothing farther would be.
        if (selected.size > room.symbols || selected.size - within > room.beyond) break;
      }
      const nextUpward = new Set<string>();
      const nextDownward = new Set<string>();
      if (upward.size > 0) {
        for (const edge of reader.edgesTo([...upward])) {
          traversed.set(edge.id, edge);
          if (seenUpward.has(edge.from)) continue;
          seenUpward.add(edge.from);
          nextUpward.add(edge.from);
          selected.add(edge.from);
        }
      }
      if (downward.size > 0) {
        for (const edge of reader.edgesFrom([...downward])) {
          traversed.set(edge.id, edge);
          if (seenDownward.has(edge.to)) continue;
          seenDownward.add(edge.to);
          nextDownward.add(edge.to);
          selected.add(edge.to);
        }
      }
      if (nextUpward.size === 0 && nextDownward.size === 0) break;
      walked = level + 1;
      upward = nextUpward;
      downward = nextDownward;
    }

    const byId = reader.symbolsById([...selected]);
    return {
      query,
      ...(group && { queries: group.queries }),
      direction,
      depth: room === null ? safeDepth : walked,
      found: true,
      // A given focus keeps the order its caller chose.
      focus: given === undefined && group === undefined
        ? [...focus].sort((left, right) => left.id.localeCompare(right.id))
        : [...focus],
      symbols: [...selected]
        .map((id) => byId.get(id))
        .filter((symbol): symbol is StructuralSymbol => symbol !== undefined)
        .sort((left, right) => left.id.localeCompare(right.id)),
      edges: [...traversed.values()].sort((left, right) => left.id.localeCompare(right.id)),
      // Several symbols of one name are an ambiguous answer; a given focus
      // was never a name.
      ambiguous: group?.ambiguous ?? (given === undefined && focus.length > 1),
      suggestions: [],
    };
  });
}

/** The symbols within `depth` references of the symbols a query names. */
export function traceStructuralGraph(
  source: StructuralIndexSource,
  query: string | TraceQueries,
  direction: TraceDirection = "incoming",
  depth = 1,
): StructuralTrace {
  return walkTrace(source, query, direction, depth, null);
}

/**
 * The symbols within `depth` references of the symbols with the given ids, as
 * the trace of a query that names none of them. The focus is those symbols in
 * the order of their ids here; an id the index does not hold is left out. With
 * no symbol left the trace is the miss that `traceStructuralGraph` returns.
 */
export function traceStructuralSymbols(
  source: StructuralIndexSource,
  query: string,
  focusIds: readonly string[],
  direction: TraceDirection = "incoming",
  depth = 1,
): StructuralTrace {
  const reader = structuralReader(source);
  return reader.snapshot(() => {
    const byId = reader.symbolsById([...new Set(focusIds)]);
    const focus = [...new Set(focusIds)]
      .map((id) => byId.get(id))
      .filter((symbol): symbol is StructuralSymbol => symbol !== undefined);
    return focus.length === 0
      ? walkTrace(reader, query, direction, depth, null)
      : walkTrace(reader, query, direction, depth, null, focus);
  });
}

/**
 * The chain through the symbols a query names, as far as it goes: callers of
 * callers upward and callees of callees downward. The first `levels` levels
 * are walked as `traceStructuralGraph` walks them. Past them the walk ends
 * when nothing is left to follow, when `MAX_TRACE_DEPTH` levels are walked, or
 * when it has reached more than `maxSymbols` symbols, or more than `maxBeyond`
 * past those levels. `depth` of the trace is the number of levels that added
 * a symbol.
 *
 * How far a chain goes is not known before it is walked. A caller that had to
 * choose a depth asked again for every level it had guessed too few.
 *
 * The level that passes the room is walked whole, so a trace with more
 * symbols than its room says that the chain goes on, and `nearestOfTrace`
 * keeps the nearest of them. One level costs two reads of the index however
 * many symbols it reaches, and a chain is walked at most one level past its
 * room.
 */
export function followStructuralChain(
  source: StructuralIndexSource,
  query: string | TraceQueries,
  direction: TraceDirection,
  maxSymbols: number,
  maxBeyond: number = maxSymbols,
  levels = 1,
): StructuralTrace {
  return walkTrace(source, query, direction, MAX_TRACE_DEPTH, {
    levels: Math.max(1, Math.floor(levels)),
    symbols: Math.max(0, Math.floor(maxSymbols)),
    beyond: Math.max(0, Math.floor(maxBeyond)),
  });
}

/** One symbol of a trace, placed where its source reads best. */
export interface TraceReadingStep {
  symbol: StructuralSymbol;
  /** Edges between the symbol and the focus; 0 for a focus symbol. */
  level: number;
  /**
   * For a symbol reached upward, the line in its own file where it first
   * references the symbol it reaches on the way to the focus. Its source is
   * best shown around that line. Null for a focus symbol and for a symbol
   * reached downward.
   */
  line: number | null;
  /**
   * True when only imports connect the symbol toward the focus. It names its
   * neighbor without using it there, so its source adds nothing to the edge.
   */
  importOnly: boolean;
}

/**
 * The order in which the source of a trace reads best: the focus first, then
 * one level at a time. Within a level callers and callees take turns, so that
 * neither side uses up a budget alone. On each side symbols that use their
 * neighbor come before those that only import it, and production paths before
 * test paths. Every symbol of the trace appears once.
 */
export function traceReadingOrder(trace: StructuralTrace): TraceReadingStep[] {
  const byId = new Map(trace.symbols.map((symbol) => [symbol.id, symbol]));
  const steps: TraceReadingStep[] = trace.focus.map((symbol) => ({
    symbol,
    level: 0,
    line: null,
    importOnly: false,
  }));
  const placed = new Set(trace.focus.map((symbol) => symbol.id));
  type Link = { line: number | null; importOnly: boolean };
  const ordered = (links: Map<string, Link>): string[] =>
    [...links.keys()].sort((left, right) => {
      const importOnly = Number(links.get(left)?.importOnly) - Number(links.get(right)?.importOnly);
      if (importOnly !== 0) return importOnly;
      const leftTest = isLowerCaseTestPath((byId.get(left)?.path ?? "").toLowerCase());
      const rightTest = isLowerCaseTestPath((byId.get(right)?.path ?? "").toLowerCase());
      return Number(leftTest) - Number(rightTest) || left.localeCompare(right);
    });

  let upward = trace.direction === "outgoing" ? new Set<string>() : new Set(placed);
  let downward = trace.direction === "incoming" ? new Set<string>() : new Set(placed);
  const seenUpward = new Set(upward);
  const seenDownward = new Set(downward);
  for (let level = 1; level <= trace.depth && (upward.size > 0 || downward.size > 0); level += 1) {
    const callers = new Map<string, Link>();
    const callees = new Map<string, Link>();
    for (const edge of trace.edges) {
      const imports = edge.kind === "import";
      if (upward.has(edge.to) && !seenUpward.has(edge.from)) {
        // A use of the neighbor says where to look, the first one first; an
        // import only names it.
        const known = callers.get(edge.from);
        if (
          known === undefined ||
          (known.importOnly && !imports) ||
          (known.importOnly === imports && edge.line < (known.line ?? Infinity))
        ) {
          callers.set(edge.from, { line: edge.line, importOnly: imports });
        }
      }
      if (downward.has(edge.from) && !seenDownward.has(edge.to)) {
        const known = callees.get(edge.to);
        callees.set(edge.to, { line: null, importOnly: (known?.importOnly ?? true) && imports });
      }
    }
    const up = ordered(callers);
    const down = ordered(callees);
    const place = (id: string | undefined, link: Link | undefined): void => {
      const symbol = id === undefined ? undefined : byId.get(id);
      if (symbol === undefined || link === undefined || placed.has(symbol.id)) return;
      placed.add(symbol.id);
      steps.push({ symbol, level, ...link });
    };
    for (let index = 0; index < Math.max(up.length, down.length); index += 1) {
      place(up[index], callers.get(up[index] ?? ""));
      place(down[index], callees.get(down[index] ?? ""));
    }
    for (const id of up) seenUpward.add(id);
    for (const id of down) seenDownward.add(id);
    upward = new Set(up);
    downward = new Set(down);
  }
  // Nothing is left when the trace came from `traceStructuralGraph`; a trace
  // built another way still gets every symbol once.
  for (const symbol of trace.symbols) {
    if (placed.has(symbol.id)) continue;
    steps.push({ symbol, level: trace.depth, line: null, importOnly: false });
  }
  return steps;
}

/**
 * The part of a trace nearest to its focus: the first `maxSymbols` symbols in
 * reading order and the edges between them. Focus symbols are always kept. A
 * symbol is kept only after everything nearer on its side, so every kept
 * symbol is still connected to the focus.
 *
 * With `maxBeyond`, no more than that many of the kept symbols are farther
 * from the focus than `levels` levels. The symbols within those levels are
 * what a trace is asked for; a chain behind them is followed as far as it is
 * worth its size.
 */
export function nearestOfTrace(
  trace: StructuralTrace,
  maxSymbols: number,
  maxBeyond?: number,
  levels = 1,
): { trace: StructuralTrace; omittedSymbols: number } {
  const room = Math.max(trace.focus.length, Math.floor(maxSymbols));
  const steps = traceReadingOrder(trace);
  let beyond = maxBeyond === undefined ? Infinity : Math.max(0, Math.floor(maxBeyond));
  const nearest = steps.slice(0, room).filter((step) => {
    if (step.level <= levels) return true;
    beyond -= 1;
    return beyond >= 0;
  });
  if (nearest.length === trace.symbols.length) return { trace, omittedSymbols: 0 };
  const kept = new Set(nearest.map((step) => step.symbol.id));
  return {
    trace: {
      ...trace,
      symbols: trace.symbols.filter((symbol) => kept.has(symbol.id)),
      edges: trace.edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to)),
    },
    omittedSymbols: trace.symbols.length - kept.size,
  };
}

// The kinds that declare members. A Lua table is a module, or a variable when
// a call creates it, as a class library does.
const MEMBER_HOLDER_KINDS = new Set<StructuralSymbolKind>([
  "module",
  "class",
  "interface",
  "struct",
  "record",
  "type",
  "enum",
  "variable",
]);
const MEMBERS_LISTED_FIRST: readonly StructuralSymbolKind[] = [...CALLABLE_SEARCH_KINDS];

/** Whether a symbol of this kind can declare members, as a class or a table does. */
export function holdsMembers(symbol: StructuralSymbol): boolean {
  return MEMBER_HOLDER_KINDS.has(symbol.kind);
}

/** What the declarations of one qualified name contain. */
export interface DeclaredMembers {
  /** The qualified name the members are declared under. */
  of: string;
  /** Functions and methods first, then the rest; each part in file order. */
  members: StructuralSymbol[];
  /** How many members there are, listed or not. */
  total: number;
}

/**
 * The members of the classes and tables among the symbols, at most `limit` of
 * them in all. The parts of a partial class answer as one. A symbol that
 * declares no member is left out.
 *
 * Nothing references a class by calling it, so a trace of one has few edges;
 * what an agent asks next is what the class contains.
 */
export function declaredMembers(
  source: StructuralIndexSource,
  symbols: readonly StructuralSymbol[],
  limit: number,
): DeclaredMembers[] {
  const reader = structuralReader(source);
  const holders = new Map<string, StructuralSymbol[]>();
  for (const symbol of symbols) {
    if (!holdsMembers(symbol)) continue;
    const declarations = holders.get(symbol.qualifiedName) ?? [];
    declarations.push(symbol);
    holders.set(symbol.qualifiedName, declarations);
  }
  if (holders.size === 0) return [];
  return reader.snapshot(() => {
    let room = Math.max(0, Math.floor(limit));
    const output: DeclaredMembers[] = [];
    for (const [of, declarations] of holders) {
      const found = reader.membersOf(declarations, MEMBERS_LISTED_FIRST, room);
      if (found.total === 0) continue;
      room -= found.symbols.length;
      output.push({ of, members: found.symbols, total: found.total });
    }
    return output;
  });
}

/** The members that the listed calls of a trace reach one symbol through. */
export interface CallPathMembers {
  /** The symbol the calls reach. */
  symbolId: string;
  /** Each member once, in the order of the calls that go through it. */
  members: StructuralSymbol[];
  /** Further members that listed calls go through. */
  omitted: number;
}

// The calls of one trace whose path is read again. Each costs a few lookups.
const CALL_PATH_EDGES = 60;

/** The lookups of a call path over a reader; one trace asks for the same names again and again. */
function memberPathLookup(reader: StructuralIndexReader): MemberPathLookup {
  const once = <Value>(read: (key: string) => Value): ((key: string) => Value) => {
    const known = new Map<string, Value>();
    return (key) => {
      if (!known.has(key)) known.set(key, read(key));
      return known.get(key) as Value;
    };
  };
  return {
    symbolById: once((id) => reader.symbolsById([id]).get(id)),
    symbolsByName: once((name) => reader.symbolsByName(name)),
    symbolsByQualifiedName: once((name) => reader.symbolsByQualifiedName(name)),
    symbolsByQualifiedSuffix: once((suffix) => reader.symbolsByQualifiedSuffix(suffix)),
  };
}

/**
 * The fields, properties, and events that the calls of a trace are made
 * through, for each symbol that such a call reaches: `Bag` for a method that
 * is called as `session.Player.Bag.Clear()`, and `Player` before it. The
 * receiver is not listed where the file of the call declares it.
 *
 * An edge of such a call says that the method is called and not why the
 * index reads the call so. The members are the reason, and their
 * declarations are what a reader would otherwise look up to check the edge.
 * The calls into the focus are read first, at most `CALL_PATH_EDGES` in all,
 * and at most `limit` members are listed for one symbol.
 */
export function callPathMembers(
  source: StructuralIndexSource,
  trace: StructuralTrace,
  limit: number,
): CallPathMembers[] {
  const reader = structuralReader(source);
  const listed = new Map(trace.symbols.map((symbol) => [symbol.id, symbol]));
  const focus = new Set(trace.focus.map((symbol) => symbol.id));
  const calls = trace.edges
    .filter((edge) => edge.kind === "call" && listed.has(edge.from) && listed.has(edge.to))
    .sort((left, right) =>
      Number(focus.has(right.to)) - Number(focus.has(left.to)) ||
      left.from.localeCompare(right.from) ||
      left.line - right.line)
    .slice(0, CALL_PATH_EDGES);
  if (calls.length === 0) return [];
  const room = Math.max(0, Math.floor(limit));
  return reader.snapshot(() => {
    const references = reader.referencesOfEdges(calls);
    const lookup = memberPathLookup(reader);
    const found = new Map<string, Map<string, StructuralSymbol>>();
    for (const edge of calls) {
      const reference = references.get(edge.id);
      const target = listed.get(edge.to);
      if (reference === undefined || target === undefined) continue;
      for (const member of membersOnCallPath(reference, target, lookup)) {
        const members = found.get(edge.to) ?? new Map<string, StructuralSymbol>();
        members.set(`${member.path}\n${member.id}`, member);
        found.set(edge.to, members);
      }
    }
    return [...found].map(([symbolId, members]) => ({
      symbolId,
      members: [...members.values()].slice(0, room),
      omitted: Math.max(0, members.size - room),
    }));
  });
}

/** A function or method of the declaration that owns a symbol, and one place that references it. */
export interface MemberUse {
  member: StructuralSymbol;
  /** Resolved references to the member from other symbols. */
  total: number;
  /**
   * One of them: from outside the owner when there is one, since that is how
   * the owner is reached, and then the first in the order of the index.
   */
  edge: StructuralEdge;
  from: StructuralSymbol;
}

/** How the declaration that owns a symbol is used, as far as the index knows. */
export interface OwnerUse {
  /** The declarations of the owner; the parts of a partial class are several. */
  owners: StructuralSymbol[];
  /** What the owner declares, as `declaredMembers` reads it. */
  held: DeclaredMembers[];
  /** Its other functions and methods that a resolved reference leads to, the most referenced first. */
  referenced: MemberUse[];
  omittedReferenced: number;
  /** Its other functions and methods that no resolved reference leads to. */
  unreferenced: StructuralSymbol[];
  omittedUnreferenced: number;
  /** The names of the fields, properties, and events that are declared with the owner as their type. */
  holders: string[];
}

// The members read for one owner, and the holders read for one type.
const OWNER_MEMBERS_READ = 2_000;
const HOLDERS_READ = 40;

function extensionOf(path: string): string {
  return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
}

/**
 * How the class or table that declares the symbols is used: which of its
 * other functions and methods are referenced and from where, which are not,
 * and which members of other declarations hold a value of its type.
 *
 * A method that no resolved reference leads to may still be called through a
 * receiver the index cannot type. Whether that is likely shows in how its
 * owner is used: a type that nothing holds and whose other methods nothing
 * calls is not called through anything. Null when the symbols are not the
 * functions or methods of one such owner.
 */
export function ownerUse(
  source: StructuralIndexSource,
  symbols: readonly StructuralSymbol[],
  maxReferenced: number,
  maxUnreferenced: number,
): OwnerUse | null {
  const first = symbols[0];
  if (first === undefined) return null;
  if (!symbols.every((symbol) => isCallableKind(symbol.kind) && symbol.parentId !== null)) return null;
  const reader = structuralReader(source);
  return reader.snapshot(() => {
    const parents = reader.symbolsById([...new Set(symbols.map((symbol) => symbol.parentId ?? ""))]);
    const parent = parents.get(first.parentId ?? "");
    if (parent === undefined || !holdsMembers(parent)) return null;
    if ([...parents.values()].some((other) => other.qualifiedName !== parent.qualifiedName)) return null;
    if (parents.size !== new Set(symbols.map((symbol) => symbol.parentId)).size) return null;
    const language = extensionOf(first.path);
    const owners = reader.symbolsByQualifiedName(parent.qualifiedName).filter((symbol) =>
      holdsMembers(symbol) && extensionOf(symbol.path) === language);
    const held = declaredMembers(reader, owners, OWNER_MEMBERS_READ);
    const asked = new Set(symbols.map((symbol) => symbol.id));
    const members = held.flatMap((group) => group.members);
    const inside = new Set([...owners, ...members].map((symbol) => symbol.id));
    const siblings = members.filter((member) => isCallableKind(member.kind) && !asked.has(member.id));

    const incoming = new Map<string, StructuralEdge[]>();
    for (const edge of reader.edgesTo([...new Set(siblings.map((member) => member.id))])) {
      if (edge.from === edge.to) continue;
      const edges = incoming.get(edge.to) ?? [];
      edges.push(edge);
      incoming.set(edge.to, edges);
    }
    const chosen = (edges: readonly StructuralEdge[]): StructuralEdge | undefined =>
      [...edges].sort((left, right) =>
        Number(inside.has(left.from)) - Number(inside.has(right.from)) ||
        left.from.localeCompare(right.from) ||
        left.line - right.line)[0];
    const used = siblings
      .map((member, order) => ({ member, order, edges: incoming.get(member.id) ?? [] }))
      .filter((item) => item.edges.length > 0)
      .sort((left, right) => right.edges.length - left.edges.length || left.order - right.order);
    const shown = used.slice(0, Math.max(0, Math.floor(maxReferenced)));
    const callers = reader.symbolsById(shown.map((item) => chosen(item.edges)?.from ?? ""));
    const referenced: MemberUse[] = [];
    for (const item of shown) {
      const edge = chosen(item.edges);
      const from = edge === undefined ? undefined : callers.get(edge.from);
      if (edge === undefined || from === undefined) continue;
      referenced.push({ member: item.member, total: item.edges.length, edge, from });
    }
    const unused = siblings.filter((member) => !incoming.has(member.id));
    const unreferenced = unused.slice(0, Math.max(0, Math.floor(maxUnreferenced)));

    // A value type is written with or without the names in front of it.
    const typed = reader.symbolsOfValueType(parent.name, HOLDERS_READ).symbols.filter((symbol) =>
      symbol.valueType === parent.name ||
      symbol.valueType === parent.qualifiedName ||
      parent.qualifiedName.endsWith(`.${symbol.valueType ?? ""}`));
    return {
      owners,
      held,
      referenced,
      omittedReferenced: used.length - referenced.length,
      unreferenced,
      omittedUnreferenced: unused.length - unreferenced.length,
      holders: [...new Set(typed.map((symbol) => symbol.name))],
    };
  });
}

/** How many of the files that share a name the refusal of that name lists. */
const AMBIGUOUS_FILES_LISTED = 8;

export function symbolsForFile(source: StructuralIndexSource, fileQuery: string): StructuralSymbol[] {
  const reader = structuralReader(source);
  const normalized = fileQuery.replace(/\\/g, "/");
  if (reader.file(normalized) !== null) return reader.symbolsInFile(normalized);

  const matches = reader.filesByBasename(basename(normalized));
  if (matches.length === 0) {
    const extension = extname(normalized).toLowerCase();
    const { unlistedFiles, excludedFiles } = reader.header();
    const excluded = Object.keys(excludedFiles).find((directory) => normalized.startsWith(`${directory}/`));
    throw new Error(
      `No indexed file matches ${fileQuery}.` +
        (Object.hasOwn(unlistedFiles, extension)
          ? ` No ${extension} file is indexed: source.extensions in .semantic-trellis/config.json ` +
            "does not list the extension."
          : "") +
        (excluded === undefined
          ? ""
          : ` No file in ${excluded} is indexed: source.excludeDirectories in ` +
            ".semantic-trellis/config.json excludes every directory of that name."),
    );
  }
  if (matches.length > 1) {
    // A name such as `index.ts` is the name of hundreds of files, and the
    // answer to it is a path: a few of them say what to write.
    const paths = matches.map((match) => match.path).sort();
    const more = paths.length - AMBIGUOUS_FILES_LISTED;
    throw new Error(
      `File name is ambiguous: ${paths.slice(0, AMBIGUOUS_FILES_LISTED).join(", ")}` +
        (more > 0 ? `, and ${more} more. Give a path.` : ""),
    );
  }
  return reader.symbolsInFile(matches[0]?.path ?? "");
}

/**
 * What a symbol costs beside its name and its signature in the outline of a
 * file: its kind, its lines, and the punctuation of its entry. Measured over
 * the 305,386 symbols of one repository, the rest of an entry is 59
 * characters.
 */
const OUTLINE_ENTRY_CHARACTERS = 60;

/**
 * What one symbol costs in the outline of its file, in characters: its name,
 * its signature, and the rest of its entry. An overload carries an id that
 * its kind and name do not give, and an outline has to list that id too.
 */
export function outlineCharacters(symbol: StructuralSymbol): number {
  return symbol.qualifiedName.length +
    symbol.signature.length +
    OUTLINE_ENTRY_CHARACTERS +
    (symbol.id === regularSymbolId(symbol) ? 0 : symbol.id.length);
}

/** The kinds of symbol that hold data. An outline lists them last. */
const OUTLINE_DATA_KINDS = new Set<StructuralSymbolKind>(["field", "property", "event", "variable"]);

/**
 * The symbols of one file in the order of its outline: first what the file
 * is made of and what can be called, its modules, types, functions, methods,
 * and headings, then its fields, properties, events, and variables. Each of
 * the two parts is in file order, and symbols that start on one line keep
 * the order they were given in.
 *
 * A class declares its fields before its methods, and a reader of an outline
 * looks for what a file does before it looks for what the file holds. An
 * outline that is cut is cut at its end, so what is left out is data first.
 * The order does not depend on how much of the outline is listed, so a
 * position in it means the same symbol in every call.
 */
export function outlineOrder(symbols: readonly StructuralSymbol[]): StructuralSymbol[] {
  const byLine = (left: StructuralSymbol, right: StructuralSymbol) => left.span.startLine - right.span.startLine;
  const lead = symbols.filter((symbol) => !OUTLINE_DATA_KINDS.has(symbol.kind)).sort(byLine);
  const data = symbols.filter((symbol) => OUTLINE_DATA_KINDS.has(symbol.kind)).sort(byLine);
  return [...lead, ...data];
}

/** A part of the outline of one file. */
export interface OutlinePage {
  /** The listed symbols, in the order they were given. */
  symbols: StructuralSymbol[];
  /** How many symbols were skipped before the first listed one. */
  offset: number;
  /** How many symbols come after the last listed one. */
  omitted: number;
}

/**
 * The symbols of an outline from `offset` on, for as long as their cost fits
 * `maxCharacters`. The first of them is listed whatever it costs, so a part
 * that is asked for is never empty while symbols are left, and asking again
 * from where a part ended always gets further.
 *
 * A generated file holds thousands of symbols, and whoever asks for an outline
 * pays for every one of them.
 */
export function outlinePage(
  symbols: readonly StructuralSymbol[],
  offset: number,
  maxCharacters: number,
): OutlinePage {
  const from = Math.min(symbols.length, Math.max(0, Math.floor(offset)));
  let remaining = maxCharacters;
  let end = from;
  while (end < symbols.length) {
    const cost = outlineCharacters(symbols[end] as StructuralSymbol);
    if (end > from && cost > remaining) break;
    remaining -= cost;
    end += 1;
  }
  return { symbols: symbols.slice(from, end), offset: from, omitted: symbols.length - end };
}
