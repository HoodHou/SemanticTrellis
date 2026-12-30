import type {
  ConfigRowMatch,
  ConfigRowQueryOptions,
  ConfigTableSummary,
  FileContribution,
  StructuralEdge,
  StructuralReference,
  StructuralReferenceKind,
  StructuralResolutionMetrics,
  StructuralSymbol,
  StructuralSymbolKind,
} from "../domain/structural.js";

export interface StructuralIndexHeader {
  discoveryMode: "git" | "filesystem";
  repositoryRevision: string | null;
  untrackedPaths: string[];
  extractorFingerprint: string;
  /**
   * The stamp of the source tree as the last scan without Git read it. Null
   * when Git named the files, and for an index stored before the stamp
   * existed.
   */
  sourceTreeStamp: string | null;
  /**
   * A digest of the source policy that the last scan followed. Null for an
   * index stored before the digest existed.
   */
  sourcePolicy: string | null;
  /**
   * The files that an adapter reads and that the last scan left out because
   * the source policy does not list their extension, counted by extension.
   */
  unlistedFiles: Record<string, number>;
  /**
   * Those it left out because the source policy excludes a directory above
   * them by its name, counted by directory.
   */
  excludedFiles: Record<string, number>;
  /** True when there may be more of them than were counted. */
  excludedFilesTruncated: boolean;
  /** False while a build has stored rows that it has not finished resolving. */
  complete: boolean;
}

export interface IndexedFile {
  path: string;
  hash: string;
  sourceSize: number;
  sourceMtimeMs: number;
  language: string;
  extractorVersion: string;
}

export interface StructuralIndexTotals {
  files: number;
  symbols: number;
  references: number;
  diagnostics: number;
  diagnosticFiles: number;
  edges: number;
  resolution: StructuralResolutionMetrics;
}

/** The part of a symbol that attributes a source line to its declaration. */
export interface SymbolOutline {
  id: string;
  name: string;
  kind: StructuralSymbolKind;
  startLine: number;
  endLine: number;
}

/** Some of the symbols a declaration contains, and how many it contains. */
export interface SymbolMembers {
  symbols: StructuralSymbol[];
  total: number;
}

/** Which references are asked for by what they refer to. */
export interface ReferenceTarget {
  /**
   * A part of the name or the qualifier of the target, in any letter case.
   * The name of a table is also found when it is spelled another way.
   */
  text?: string | null | undefined;
  /** Or reads of these configuration tables, each given by its `configTableKey`. */
  tables?: readonly string[] | undefined;
}

/** Some of the references that were asked for, and how many there are. */
export interface ReferencePage {
  references: StructuralReference[];
  total: number;
}

/** Some of the tables that were asked for, and how many there are. */
export interface ConfigTablePage {
  tables: ConfigTableSummary[];
  total: number;
}

/** Some of the rows that were asked for, how many there are, and how many tables hold one. */
export interface ConfigRowPage {
  rows: ConfigRowMatch[];
  total: number;
  tables: number;
}

export interface SymbolSearchCandidate {
  symbol: StructuralSymbol;
  inDegree: number;
}

export interface TermFrequencies {
  /** Number of symbols under the path prefix. */
  documents: number;
  /** For each term, how many of those symbols contain it. */
  frequencies: number[];
}

/**
 * Read access to a structural index.
 *
 * Every method returns memory proportional to its result, never to the size
 * of the repository. Multi-row symbol results are ordered by file path and
 * then by position in the file.
 */
export interface StructuralIndexReader {
  header(): StructuralIndexHeader;
  totals(): StructuralIndexTotals;
  /** Runs synchronous reads against one consistent view of the index. */
  snapshot<T>(read: () => T): T;

  file(path: string): IndexedFile | null;
  filesByBasename(name: string): IndexedFile[];
  /** Files in ascending path order, starting after `afterPath`. */
  filePage(afterPath: string | null, limit: number, pathPrefix?: string | null): IndexedFile[];
  /**
   * Like `filePage`, without the files whose text is known to contain none of
   * the terms: two-character CJK terms, or whole words. A file whose terms
   * are unknown is returned, so the page never leaves out a file that could
   * match.
   */
  sourceTermFilePage(
    terms: readonly string[],
    afterPath: string | null,
    limit: number,
    pathPrefix?: string | null,
  ): IndexedFile[];
  /**
   * The stored words that hold `text`, whatever the letter case of either,
   * or null when the index cannot tell: it keeps no vocabulary, the text is
   * shorter than three characters, or more than `limit` words may hold it.
   * A word that no file holds any more may still be listed.
   */
  sourceWordsHolding(text: string, limit: number): string[] | null;
  fileCount(pathPrefix?: string | null): number;
  /** Distinct repository-relative directories of indexed files, in order. */
  directoryPage(afterDirectory: string | null, limit: number): string[];

  contribution(path: string): FileContribution | null;
  symbolsInFile(path: string): StructuralSymbol[];
  /** The symbols of one file, in file order, without signatures or parents. */
  symbolOutlines(path: string): SymbolOutline[];
  /** The symbol for each id that exists; the last declaration wins. */
  symbolsById(ids: readonly string[]): Map<string, StructuralSymbol>;
  symbolsWithId(id: string): StructuralSymbol[];
  /** Every declaration that carries one of the ids. */
  symbolsWithIds(ids: readonly string[]): StructuralSymbol[];
  symbolsByQualifiedName(qualifiedName: string): StructuralSymbol[];
  /**
   * Symbols whose qualified name ends with a dot and the suffix, or is the
   * suffix. The suffix names at least two parts, as in `Session.Submit`; file
   * symbols are never returned.
   */
  symbolsByQualifiedSuffix(suffix: string): StructuralSymbol[];
  symbolsByName(name: string): StructuralSymbol[];
  /**
   * The symbols whose parent is one of the declarations, at most `limit` of
   * them: those of the kinds in `first` before the others, each part ordered
   * by file path and position. The declarations share one qualified name, as
   * the parts of a partial class do.
   */
  membersOf(
    declarations: readonly StructuralSymbol[],
    first: readonly StructuralSymbolKind[],
    limit: number,
  ): SymbolMembers;

  /**
   * The fields, properties, and events that are declared with the type: those
   * whose value type is the name, or ends with a dot and the name. At most
   * `limit` of them, with the count of all.
   */
  symbolsOfValueType(name: string, limit: number): SymbolMembers;

  edgesFrom(symbolIds: readonly string[]): StructuralEdge[];
  edgesTo(symbolIds: readonly string[]): StructuralEdge[];
  /**
   * The reference each edge was made from, by the id of the edge. An edge
   * whose reference the index does not hold is left out.
   */
  referencesOfEdges(edges: readonly StructuralEdge[]): Map<string, StructuralReference>;
  /**
   * The references in the files that no edge was made from, because nothing in
   * the index answers to them or more than one declaration does. Ordered by
   * path and then by position in the file.
   */
  openReferences(paths: readonly string[]): StructuralReference[];
  /** Incoming edge counts; ids without incoming edges are absent. */
  inDegrees(symbolIds: readonly string[]): Map<string, number>;

  /**
   * The references of the given kinds, all of them or those that one of the
   * conditions of `target` holds for, ordered by path and position. `offset`
   * is how many of them are passed over before the first one returned. Used
   * for what crosses a layer (`hotfixes`, `sends_proto`, `handles_proto`,
   * `reads_config`) and for impact, without scanning the whole index.
   */
  referencesByKind(
    kinds: readonly StructuralReferenceKind[],
    target?: ReferenceTarget,
    limit?: number,
    offset?: number,
  ): ReferencePage;

  /**
   * The configuration tables whose name holds the text in any spelling, or
   * all of them, ordered by name.
   */
  configTables(text?: string | null, limit?: number): ConfigTablePage;
  /** The configuration tables that the rows belong to, in the order of the rows. */
  configTablesOf(rows: readonly Pick<ConfigRowMatch, "path" | "tableName">[]): ConfigTableSummary[];

  /**
   * The rows of the tables whose name holds the text, with exactly the row
   * id, and with every word of the query, ordered by table.
   */
  queryConfigRows(options: ConfigRowQueryOptions): ConfigRowPage;

  /**
   * Counts lower-cased substring matches over each symbol's name, qualified
   * name, signature, and path.
   */
  termFrequencies(terms: readonly string[], pathPrefix: string | null): TermFrequencies;
  /**
   * Streams at least every symbol whose lower-cased name, qualified name,
   * signature, or path contains one of the needles.
   */
  searchCandidates(
    needles: readonly string[],
    pathPrefix: string | null,
    withInDegree: boolean,
  ): IterableIterator<SymbolSearchCandidate>;
  /**
   * Streams the ids of the symbols of the given kinds that
   * `searchCandidates` does not return for the same needles and prefix.
   * `testPath` limits the result to files inside or outside a test tree.
   */
  unmatchedSymbolIds(
    needles: readonly string[],
    kinds: readonly StructuralSymbolKind[],
    testPath: boolean | null,
    pathPrefix: string | null,
  ): IterableIterator<string>;
}

/**
 * Symbol lookups used while resolving references. The name lookups never
 * return file symbols.
 */
export interface SymbolLookup {
  /**
   * The table that a Lua class takes its methods from, as its declaration
   * names it, or null when it names none.
   */
  luaBaseName(symbol: StructuralSymbol): string | null;
  symbolById(id: string): StructuralSymbol | undefined;
  symbolsByName(name: string): readonly StructuralSymbol[];
  symbolsByQualifiedName(qualifiedName: string): readonly StructuralSymbol[];
  /** Symbols whose qualified name is the suffix or ends with a dot and the suffix. */
  symbolsByQualifiedSuffix(suffix: string): readonly StructuralSymbol[];
  hasFile(path: string): boolean;
  fileSymbol(path: string): StructuralSymbol | undefined;
  headings(path: string): readonly StructuralSymbol[];
  /** File symbols of the files whose path ends with a slash and one of the suffixes. */
  fileSymbolsByPathSuffix(suffixes: readonly string[]): StructuralSymbol[];
}

export interface ResolutionLookupKeys {
  names: ReadonlySet<string>;
  qualifiedNames: ReadonlySet<string>;
  qualifiedSuffixes: ReadonlySet<string>;
}

/** A lookup that can load the candidates for one file in a few statements. */
export interface PrimableSymbolLookup extends SymbolLookup {
  useFileSymbols(symbols: readonly StructuralSymbol[]): void;
  prime(keys: ResolutionLookupKeys): void;
}

export interface FileWriteOptions {
  /** Whether the contribution describes a document instead of code. */
  document: boolean;
  /**
   * Every two-character CJK term of the source text, from `sourceTermsOf`,
   * and every word of it, from `sourceWordsOf`. The terms made of ASCII
   * letters, digits, and underscores alone are words, and the index keeps
   * them in a vocabulary too. Left out when the text is not at hand; the
   * file then counts as one that may contain any term.
   */
  sourceTerms?: readonly string[] | undefined;
  /** The cross-layer catalog generation its literal references were built from. */
  catalogEpoch: number;
  /**
   * Record definition names that differ from the stored contribution, so
   * files that reference them are resolved again.
   */
  trackDefinitions: boolean;
}

export interface DocumentSymbols {
  path: string;
  symbols: Array<Pick<StructuralSymbol, "kind" | "name" | "qualifiedName">>;
}

export interface CatalogState {
  fingerprint: string | null;
  epoch: number;
}

export interface ResolutionInput {
  symbols: StructuralSymbol[];
  references: StructuralReference[];
}

export interface StructuralIndexHeaderUpdate {
  discoveryMode: "git" | "filesystem";
  repositoryRevision: string | null;
  untrackedPaths: string[];
  extractorFingerprint: string;
  /** Left out or null when Git named the files. */
  sourceTreeStamp?: string | null | undefined;
  sourcePolicy?: string | null | undefined;
  /** Left out when no such file was met. */
  unlistedFiles?: Record<string, number> | undefined;
  /** Left out when no such file was met. */
  excludedFiles?: Record<string, number> | undefined;
  excludedFilesTruncated?: boolean | undefined;
}

/**
 * Write access used by a structural build. Every method is one complete
 * transaction, or part of the one `batch` it is called in, so an interrupted
 * build leaves a consistent index that records which files still need
 * resolution.
 */
export interface StructuralIndexWriter extends StructuralIndexReader {
  /**
   * Runs the writes made by `write` as one transaction: all of them are stored
   * or none is. `write` is synchronous, so the transaction never spans an
   * event-loop turn.
   */
  batch<T>(write: () => T): T;
  touchFile(path: string, sourceSize: number, sourceMtimeMs: number): void;
  replaceFile(contribution: FileContribution, options: FileWriteOptions): void;
  removeFile(path: string, trackDefinitions: boolean): boolean;
  replaceReferences(
    path: string,
    references: readonly StructuralReference[],
    catalogEpoch: number,
  ): void;
  /** Records that these files' literal references match the catalog generation. */
  markCatalogEpoch(paths: readonly string[], catalogEpoch: number): void;

  documentSymbols(): IterableIterator<DocumentSymbols>;
  documentFingerprint(): string;
  catalogState(): CatalogState;
  /**
   * Starts a new catalog generation when the fingerprint differs from the
   * stored one and returns the state that is stored afterwards.
   */
  advanceCatalog(fingerprint: string): CatalogState;
  /** Code files whose literal references predate the catalog generation. */
  staleCatalogPage(catalogEpoch: number, afterPath: string | null, limit: number): string[];

  /** Marks the files that reference a changed definition name. */
  markPendingResolutions(): void;
  /** Marks every file, for an index that was resolved by other rules. */
  markAllForResolution(): void;
  pendingResolutionPage(limit: number): string[];
  resolutionInput(path: string): ResolutionInput | null;
  /**
   * Stores one resolved target id, or null, for each reference of the file.
   * Returns false when the file changed after its references were read; the
   * file then stays marked. `luaClassDependencies` names the Lua classes that
   * the calls of the file were looked up in: the file is resolved again when
   * one of them changes its base, disappears, or appears.
   */
  writeResolution(
    path: string,
    targets: readonly (string | null)[],
    metrics: StructuralResolutionMetrics,
    luaClassDependencies?: readonly string[],
  ): boolean;
  symbolLookup(): PrimableSymbolLookup;

  /**
   * Stores the header and marks the index complete. Returns false when files
   * still need resolution, which happens when another process wrote rows.
   */
  finish(header: StructuralIndexHeaderUpdate): boolean;
}
