import { basename } from "node:path";
import {
  isLowerCaseTestPath,
  type StructuralEdge,
  type StructuralSymbol,
  type StructuralSymbolKind,
  type StructuralSymbolSearchHit,
  type StructuralSymbolSuggestion,
  type StructuralTrace,
  type TraceDirection,
} from "../domain/structural.js";
import { BoundedBest } from "./bounded-best.js";
import { structuralReader, type StructuralIndexSource } from "./memory-index.js";

const CALLABLE_SEARCH_KINDS = new Set<StructuralSymbol["kind"]>([
  "function",
  "method",
  "constructor",
  "operator",
]);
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

function adjacent(edge: StructuralEdge, frontier: Set<string>, direction: TraceDirection): string[] {
  if (direction === "incoming") return frontier.has(edge.to) ? [edge.from] : [];
  if (direction === "outgoing") return frontier.has(edge.from) ? [edge.to] : [];
  const values: string[] = [];
  if (frontier.has(edge.from)) values.push(edge.to);
  if (frontier.has(edge.to)) values.push(edge.from);
  return values;
}

export function resolveSymbolQuery(source: StructuralIndexSource, query: string): StructuralSymbol[] {
  const reader = structuralReader(source);
  const byId = reader.symbolsWithId(query);
  if (byId.length > 0) return byId;
  const byQualifiedName = reader.symbolsByQualifiedName(query);
  if (byQualifiedName.length > 0) return byQualifiedName;
  return reader.symbolsByName(query);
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

export function traceStructuralGraph(
  source: StructuralIndexSource,
  query: string,
  direction: TraceDirection = "incoming",
  depth = 1,
): StructuralTrace {
  const reader = structuralReader(source);
  const safeDepth = Math.max(0, Math.floor(depth));
  return reader.snapshot(() => {
    const focus = resolveSymbolQuery(reader, query);
    if (focus.length === 0) {
      return {
        query,
        direction,
        depth: safeDepth,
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
    let frontier = new Set(selected);

    for (let level = 0; level < safeDepth; level += 1) {
      const next = new Set<string>();
      const ids = [...frontier];
      const edges = [
        ...(direction === "outgoing" ? [] : reader.edgesTo(ids)),
        ...(direction === "incoming" ? [] : reader.edgesFrom(ids)),
      ];
      for (const edge of edges) {
        traversed.set(edge.id, edge);
        for (const symbolId of adjacent(edge, frontier, direction)) {
          if (!selected.has(symbolId)) {
            selected.add(symbolId);
            next.add(symbolId);
          }
        }
      }
      if (next.size === 0) break;
      frontier = next;
    }

    const byId = reader.symbolsById([...selected]);
    return {
      query,
      direction,
      depth: safeDepth,
      found: true,
      focus: [...focus].sort((left, right) => left.id.localeCompare(right.id)),
      symbols: [...selected]
        .map((id) => byId.get(id))
        .filter((symbol): symbol is StructuralSymbol => symbol !== undefined)
        .sort((left, right) => left.id.localeCompare(right.id)),
      edges: [...traversed.values()].sort((left, right) => left.id.localeCompare(right.id)),
      ambiguous: focus.length > 1,
      suggestions: [],
    };
  });
}

export function symbolsForFile(source: StructuralIndexSource, fileQuery: string): StructuralSymbol[] {
  const reader = structuralReader(source);
  const normalized = fileQuery.replace(/\\/g, "/");
  if (reader.file(normalized) !== null) return reader.symbolsInFile(normalized);

  const matches = reader.filesByBasename(basename(normalized));
  if (matches.length === 0) throw new Error(`No indexed file matches ${fileQuery}.`);
  if (matches.length > 1) {
    throw new Error(
      `File name is ambiguous: ${matches.map((match) => match.path).sort().join(", ")}`,
    );
  }
  return reader.symbolsInFile(matches[0]?.path ?? "");
}
