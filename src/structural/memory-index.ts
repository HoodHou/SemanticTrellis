import { basename, posix } from "node:path";
import { configTableKey } from "../domain/config-tables.js";
import {
  isLowerCaseTestPath,
  type ConfigRowMatch,
  type ConfigRowQueryOptions,
  type ConfigTableSummary,
  type FileContribution,
  type StructuralEdge,
  type StructuralIndex,
  type StructuralReference,
  type StructuralReferenceKind,
  type StructuralSymbol,
  type StructuralSymbolKind,
} from "../domain/structural.js";
import type {
  ConfigRowPage,
  ConfigTablePage,
  IndexedFile,
  ReferencePage,
  ReferenceTarget,
  StructuralIndexHeader,
  StructuralIndexReader,
  StructuralIndexTotals,
  SymbolMembers,
  SymbolOutline,
  SymbolSearchCandidate,
  TermFrequencies,
} from "../ports/structural-index.js";

export type StructuralIndexSource = StructuralIndex | StructuralIndexReader;

export function isStructuralIndex(source: StructuralIndexSource): source is StructuralIndex {
  return "contributions" in source && "edges" in source;
}

function underPrefix(path: string, prefix: string | null | undefined): boolean {
  return prefix === null || prefix === undefined ||
    path === prefix || path.startsWith(`${prefix}/`);
}

function indexedFile(contribution: FileContribution): IndexedFile {
  return {
    path: contribution.path,
    hash: contribution.hash,
    sourceSize: contribution.sourceSize,
    sourceMtimeMs: contribution.sourceMtimeMs,
    language: contribution.language,
    extractorVersion: contribution.extractorVersion,
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

interface SearchDocument {
  symbol: StructuralSymbol;
  name: string;
  qualifiedName: string;
  signature: string;
  path: string;
}

function containsNeedle(document: SearchDocument, needle: string): boolean {
  return document.name.includes(needle) ||
    document.qualifiedName.includes(needle) ||
    document.signature.includes(needle) ||
    document.path.includes(needle);
}

/**
 * A reader over an index that is already in memory. It serves tests, small
 * fixtures, and callers that pass a `StructuralIndex` to the query functions.
 */
class MemoryIndexReader implements StructuralIndexReader {
  private orderedContributions: FileContribution[] | undefined;
  private orderedSymbols: StructuralSymbol[] | undefined;
  private lastById: Map<string, StructuralSymbol> | undefined;
  private outgoing: Map<string, StructuralEdge[]> | undefined;
  private incoming: Map<string, StructuralEdge[]> | undefined;

  constructor(private readonly index: StructuralIndex) {}

  private contributions(): FileContribution[] {
    this.orderedContributions ??= Object.values(this.index.contributions)
      .sort((left, right) => left.path.localeCompare(right.path));
    return this.orderedContributions;
  }

  private symbols(): StructuralSymbol[] {
    this.orderedSymbols ??= this.contributions().flatMap((contribution) => contribution.symbols);
    return this.orderedSymbols;
  }

  private byId(): Map<string, StructuralSymbol> {
    this.lastById ??= new Map(this.symbols().map((symbol) => [symbol.id, symbol]));
    return this.lastById;
  }

  private edgeMaps(): void {
    if (this.outgoing !== undefined) return;
    const outgoing = new Map<string, StructuralEdge[]>();
    const incoming = new Map<string, StructuralEdge[]>();
    for (const edge of this.index.edges) {
      const from = outgoing.get(edge.from) ?? [];
      from.push(edge);
      outgoing.set(edge.from, from);
      const to = incoming.get(edge.to) ?? [];
      to.push(edge);
      incoming.set(edge.to, to);
    }
    this.outgoing = outgoing;
    this.incoming = incoming;
  }

  header(): StructuralIndexHeader {
    return {
      discoveryMode: this.index.discoveryMode,
      repositoryRevision: this.index.repositoryRevision,
      untrackedPaths: this.index.untrackedPaths,
      extractorFingerprint: this.index.extractorFingerprint,
      sourceTreeStamp: null,
      sourcePolicy: null,
      unlistedFiles: {},
      excludedFiles: {},
      excludedFilesTruncated: false,
      complete: true,
    };
  }

  totals(): StructuralIndexTotals {
    const contributions = this.contributions();
    return {
      files: contributions.length,
      symbols: contributions.reduce((total, value) => total + value.symbols.length, 0),
      references: contributions.reduce((total, value) => total + value.references.length, 0),
      diagnostics: contributions.reduce((total, value) => total + value.diagnostics.length, 0),
      diagnosticFiles: contributions.filter((value) => value.diagnostics.length > 0).length,
      edges: this.index.edges.length,
      resolution: this.index.resolution,
    };
  }

  snapshot<T>(read: () => T): T {
    return read();
  }

  file(path: string): IndexedFile | null {
    const contribution = this.index.contributions[path];
    return contribution === undefined ? null : indexedFile(contribution);
  }

  filesByBasename(name: string): IndexedFile[] {
    return this.contributions()
      .filter((contribution) => basename(contribution.path) === name)
      .map(indexedFile);
  }

  filePage(afterPath: string | null, limit: number, pathPrefix?: string | null): IndexedFile[] {
    return this.contributions()
      .filter((contribution) =>
        (afterPath === null || contribution.path > afterPath) &&
        underPrefix(contribution.path, pathPrefix),
      )
      .sort((left, right) => compareText(left.path, right.path))
      .slice(0, limit)
      .map(indexedFile);
  }

  sourceTermFilePage(
    _terms: readonly string[],
    afterPath: string | null,
    limit: number,
    pathPrefix?: string | null,
  ): IndexedFile[] {
    // A value in memory keeps no term index, so every file may match.
    return this.filePage(afterPath, limit, pathPrefix);
  }

  sourceWordsHolding(): string[] | null {
    // Nor does it keep a vocabulary.
    return null;
  }

  fileCount(pathPrefix?: string | null): number {
    return this.contributions()
      .filter((contribution) => underPrefix(contribution.path, pathPrefix)).length;
  }

  directoryPage(afterDirectory: string | null, limit: number): string[] {
    return [...new Set(this.contributions().map((value) => posix.dirname(value.path)))]
      .filter((directory) => afterDirectory === null || directory > afterDirectory)
      .sort(compareText)
      .slice(0, limit);
  }

  contribution(path: string): FileContribution | null {
    return this.index.contributions[path] ?? null;
  }

  symbolsInFile(path: string): StructuralSymbol[] {
    return [...(this.index.contributions[path]?.symbols ?? [])];
  }

  symbolOutlines(path: string): SymbolOutline[] {
    return (this.index.contributions[path]?.symbols ?? []).map((symbol) => ({
      id: symbol.id,
      name: symbol.name,
      kind: symbol.kind,
      startLine: symbol.span.startLine,
      endLine: symbol.span.endLine,
    }));
  }

  symbolsById(ids: readonly string[]): Map<string, StructuralSymbol> {
    const found = new Map<string, StructuralSymbol>();
    const byId = this.byId();
    for (const id of ids) {
      const symbol = byId.get(id);
      if (symbol !== undefined) found.set(id, symbol);
    }
    return found;
  }

  symbolsWithId(id: string): StructuralSymbol[] {
    return this.symbols().filter((symbol) => symbol.id === id);
  }

  symbolsWithIds(ids: readonly string[]): StructuralSymbol[] {
    const wanted = new Set(ids);
    return this.symbols().filter((symbol) => wanted.has(symbol.id));
  }

  symbolsByQualifiedName(qualifiedName: string): StructuralSymbol[] {
    return this.symbols().filter((symbol) => symbol.qualifiedName === qualifiedName);
  }

  symbolsByQualifiedSuffix(suffix: string): StructuralSymbol[] {
    if (!suffix.includes(".")) return [];
    return this.symbols().filter((symbol) =>
      symbol.kind !== "file" &&
      (symbol.qualifiedName === suffix || symbol.qualifiedName.endsWith(`.${suffix}`)));
  }

  symbolsByName(name: string): StructuralSymbol[] {
    return this.symbols().filter((symbol) => symbol.name === name);
  }

  membersOf(
    declarations: readonly StructuralSymbol[],
    first: readonly StructuralSymbolKind[],
    limit: number,
  ): SymbolMembers {
    const qualifiedName = declarations[0]?.qualifiedName;
    if (qualifiedName === undefined) return { symbols: [], total: 0 };
    const parents = new Set(declarations.map((symbol) => symbol.id));
    const leading = new Set(first);
    // Files in plain text order, as a stored index reads them; the position in
    // a file is kept.
    const members = this.symbols()
      .filter((symbol) =>
        symbol.parentId !== null &&
        parents.has(symbol.parentId) &&
        symbol.qualifiedName.startsWith(`${qualifiedName}.`))
      .sort((left, right) => compareText(left.path, right.path));
    const taken = [
      ...members.filter((symbol) => leading.has(symbol.kind)),
      ...members.filter((symbol) => !leading.has(symbol.kind)),
    ].slice(0, Math.max(0, Math.floor(limit)));
    const ordered = taken.sort((left, right) => left.path.localeCompare(right.path));
    return {
      symbols: [
        ...ordered.filter((symbol) => leading.has(symbol.kind)),
        ...ordered.filter((symbol) => !leading.has(symbol.kind)),
      ],
      total: members.length,
    };
  }

  symbolsOfValueType(name: string, limit: number): SymbolMembers {
    const end = `.${name}`;
    const found = this.symbols().filter((symbol) =>
      symbol.valueType !== undefined &&
      (symbol.valueType === name || symbol.valueType.endsWith(end)));
    return { symbols: found.slice(0, Math.max(0, Math.floor(limit))), total: found.length };
  }

  referencesOfEdges(edges: readonly StructuralEdge[]): Map<string, StructuralReference> {
    const found = new Map<string, StructuralReference>();
    const byId = this.byId();
    const references = new Map<string, Map<string, StructuralReference>>();
    for (const edge of edges) {
      const path = byId.get(edge.from)?.path;
      if (path === undefined) continue;
      let ofFile = references.get(path);
      if (ofFile === undefined) {
        ofFile = new Map(
          (this.index.contributions[path]?.references ?? []).map((reference) => [reference.id, reference]),
        );
        references.set(path, ofFile);
      }
      const reference = ofFile.get(edge.referenceId);
      if (reference !== undefined) found.set(edge.id, reference);
    }
    return found;
  }

  openReferences(paths: readonly string[]): StructuralReference[] {
    this.edgeMaps();
    return [...new Set(paths)].sort().flatMap((path) =>
      (this.index.contributions[path]?.references ?? []).filter((reference) =>
        !(this.outgoing?.get(reference.ownerSymbolId) ?? [])
          .some((edge) => edge.referenceId === reference.id)));
  }

  private edgesOf(
    symbolIds: readonly string[],
    edges: Map<string, StructuralEdge[]> | undefined,
  ): StructuralEdge[] {
    const found = new Map<string, StructuralEdge>();
    for (const id of new Set(symbolIds)) {
      for (const edge of edges?.get(id) ?? []) found.set(edge.id, edge);
    }
    return [...found.values()];
  }

  edgesFrom(symbolIds: readonly string[]): StructuralEdge[] {
    this.edgeMaps();
    return this.edgesOf(symbolIds, this.outgoing);
  }

  edgesTo(symbolIds: readonly string[]): StructuralEdge[] {
    this.edgeMaps();
    return this.edgesOf(symbolIds, this.incoming);
  }

  inDegrees(symbolIds: readonly string[]): Map<string, number> {
    this.edgeMaps();
    const degrees = new Map<string, number>();
    for (const id of symbolIds) {
      const degree = this.incoming?.get(id)?.length ?? 0;
      if (degree > 0) degrees.set(id, degree);
    }
    return degrees;
  }

  referencesByKind(
    kinds: readonly StructuralReferenceKind[],
    target: ReferenceTarget = {},
    limit = 200,
    offset = 0,
  ): ReferencePage {
    const wanted = new Set(kinds);
    const text = target.text?.trim().toLowerCase() ?? "";
    const key = configTableKey(text);
    const tables = target.tables === undefined ? null : new Set(target.tables);
    const isTarget = (reference: StructuralReference): boolean => {
      if (text.length === 0 && tables === null) return true;
      const table = reference.kind === "reads_config" ? configTableKey(reference.targetName) : null;
      return text.length > 0 && (
        reference.targetName.toLowerCase().includes(text) ||
        (reference.targetQualifier ?? "").toLowerCase().includes(text) ||
        (table !== null && key.length > 0 && table.includes(key))
      ) || (table !== null && tables?.has(table) === true);
    };
    const found = this.contributions()
      .flatMap((contribution) => contribution.references
        .filter((reference) => wanted.has(reference.kind) && isTarget(reference))
        .sort((left, right) => left.line - right.line))
      .sort((left, right) => compareText(left.path, right.path));
    const start = Math.max(0, Math.floor(offset));
    return {
      references: found.slice(start, start + Math.max(1, Math.floor(limit))),
      total: found.length,
    };
  }

  /** Every configuration table whose name holds the text in any spelling, ordered by name. */
  private tablesNamed(text: string): ConfigTableSummary[] {
    const needle = configTableKey(text.trim());
    const tables = new Map<string, ConfigTableSummary>();
    for (const contribution of this.contributions()) {
      const rows = contribution.configRows ?? [];
      if (rows.length === 0) continue;
      const fieldsBySheet = new Map<string, string[]>();
      const fksBySheet = new Map<string, string[]>();
      for (const sym of contribution.symbols) {
        if (sym.kind === "field" && sym.parentId !== null) {
          const parent = contribution.symbols.find((s) => s.id === sym.parentId);
          if (parent !== undefined) {
            const list = fieldsBySheet.get(parent.name) ?? [];
            list.push(sym.name);
            fieldsBySheet.set(parent.name, list);
          }
        }
      }
      for (const ref of contribution.references) {
        if (ref.kind === "references" && ref.targetQualifier?.startsWith("config::")) {
          const owner = contribution.symbols.find((s) => s.id === ref.ownerSymbolId);
          const key = owner?.name ?? "";
          if (key) {
            const list = fksBySheet.get(key) ?? [];
            if (!list.includes(ref.targetName)) list.push(ref.targetName);
            fksBySheet.set(key, list);
          }
        }
      }
      for (const row of rows) {
        if (!configTableKey(row.tableName).includes(needle)) continue;
        const mapKey = `${contribution.path}\n${row.tableName}`;
        const existing = tables.get(mapKey);
        if (existing === undefined) {
          tables.set(mapKey, {
            tableName: row.tableName,
            path: contribution.path,
            rowCount: 1,
            fields: fieldsBySheet.get(row.tableName) ?? [],
            foreignKeys: fksBySheet.get(row.tableName) ?? [],
          });
        } else {
          existing.rowCount += 1;
        }
      }
    }
    for (const table of tables.values()) table.foreignKeys.sort(compareText);
    return [...tables.values()].sort((left, right) =>
      compareText(left.tableName, right.tableName) || compareText(left.path, right.path));
  }

  configTables(text?: string | null, limit = 100): ConfigTablePage {
    const tables = this.tablesNamed(text ?? "");
    return { tables: tables.slice(0, Math.max(1, Math.floor(limit))), total: tables.length };
  }

  configTablesOf(rows: readonly Pick<ConfigRowMatch, "path" | "tableName">[]): ConfigTableSummary[] {
    const all = this.tablesNamed("");
    const found = rows.map((row) =>
      all.find((table) => table.path === row.path && table.tableName === row.tableName));
    return [...new Set(found)].filter((table) => table !== undefined);
  }

  queryConfigRows(options: ConfigRowQueryOptions): ConfigRowPage {
    const tableNeedle = configTableKey(options.table?.trim() ?? "");
    const rowId = options.rowId?.trim() ?? "";
    const queryTerms = (options.query?.trim().toLowerCase() ?? "")
      .split(/\s+/)
      .filter(Boolean);
    const bounded = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)));
    const matches: ConfigRowMatch[] = [];
    for (const contribution of this.contributions()) {
      for (const entry of contribution.configRows ?? []) {
        if (!configTableKey(entry.tableName).includes(tableNeedle)) continue;
        if (rowId.length > 0 && entry.rowId !== rowId) continue;
        if (queryTerms.length > 0) {
          const hay = entry.searchText.toLowerCase();
          if (!queryTerms.every((term) => hay.includes(term))) continue;
        }
        let parsed: Record<string, unknown> = {};
        try {
          const value = JSON.parse(entry.rowJson) as unknown;
          if (typeof value === "object" && value !== null && !Array.isArray(value)) {
            parsed = value as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
        matches.push({
          tableName: entry.tableName,
          path: contribution.path,
          rowId: entry.rowId,
          line: entry.line,
          row: parsed,
        });
      }
    }
    matches.sort((left, right) =>
      compareText(left.tableName, right.tableName) || compareText(left.path, right.path));
    return {
      rows: matches.slice(0, bounded),
      total: matches.length,
      tables: new Set(matches.map((match) => `${match.path}\n${match.tableName}`)).size,
    };
  }

  private *documents(pathPrefix: string | null): Generator<SearchDocument> {
    for (const symbol of this.symbols()) {
      if (!underPrefix(symbol.path, pathPrefix)) continue;
      yield {
        symbol,
        name: symbol.name.toLowerCase(),
        qualifiedName: symbol.qualifiedName.toLowerCase(),
        signature: symbol.signature.toLowerCase(),
        path: symbol.path.toLowerCase(),
      };
    }
  }

  termFrequencies(terms: readonly string[], pathPrefix: string | null): TermFrequencies {
    const frequencies = terms.map(() => 0);
    let documents = 0;
    for (const document of this.documents(pathPrefix)) {
      documents += 1;
      terms.forEach((term, index) => {
        if (containsNeedle(document, term)) frequencies[index] = (frequencies[index] ?? 0) + 1;
      });
    }
    return { documents, frequencies };
  }

  *searchCandidates(
    needles: readonly string[],
    pathPrefix: string | null,
    withInDegree: boolean,
  ): IterableIterator<SymbolSearchCandidate> {
    if (withInDegree) this.edgeMaps();
    for (const document of this.documents(pathPrefix)) {
      if (!needles.some((needle) => containsNeedle(document, needle))) continue;
      yield {
        symbol: document.symbol,
        inDegree: withInDegree ? this.incoming?.get(document.symbol.id)?.length ?? 0 : 0,
      };
    }
  }

  *unmatchedSymbolIds(
    needles: readonly string[],
    kinds: readonly StructuralSymbolKind[],
    testPath: boolean | null,
    pathPrefix: string | null,
  ): IterableIterator<string> {
    const wanted = new Set<StructuralSymbolKind>(kinds);
    for (const document of this.documents(pathPrefix)) {
      if (!wanted.has(document.symbol.kind)) continue;
      if (testPath !== null && isLowerCaseTestPath(document.path) !== testPath) continue;
      if (needles.some((needle) => containsNeedle(document, needle))) continue;
      yield document.symbol.id;
    }
  }
}

export function createMemoryIndexReader(index: StructuralIndex): StructuralIndexReader {
  return new MemoryIndexReader(index);
}

/** Accepts either an in-memory index or a reader and returns a reader. */
export function structuralReader(source: StructuralIndexSource): StructuralIndexReader {
  return isStructuralIndex(source) ? createMemoryIndexReader(source) : source;
}
