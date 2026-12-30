export const STRUCTURAL_SCHEMA_VERSION = 15 as const;

export const STRUCTURAL_SYMBOL_KINDS = [
  "file",
  "module",
  "class",
  "interface",
  "struct",
  "record",
  "type",
  "enum",
  "delegate",
  "function",
  "callback",
  "method",
  "constructor",
  "destructor",
  "operator",
  "property",
  "field",
  "event",
  "variable",
  "heading",
  "table",
  "sheet",
] as const;

export type StructuralSymbolKind = (typeof STRUCTURAL_SYMBOL_KINDS)[number];

export const STRUCTURAL_REFERENCE_KINDS = [
  "call",
  "invoke",
  "construct",
  "import",
  "extends",
  "implements",
  "references",
  "hotfixes",
  "sends_proto",
  "handles_proto",
  "reads_config",
] as const;

export type StructuralReferenceKind = (typeof STRUCTURAL_REFERENCE_KINDS)[number];

/** Languages whose contributions describe documents instead of code. */
export const STRUCTURAL_DOCUMENT_LANGUAGES: ReadonlySet<string> = new Set([
  "markdown",
  "strellis-json",
  "csv-config",
]);

export function isStructuralDocumentLanguage(language: string): boolean {
  return STRUCTURAL_DOCUMENT_LANGUAGES.has(language);
}

/** Whether a lower-cased repository-relative path belongs to a test tree. */
export function isLowerCaseTestPath(lowerCasePath: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./.test(lowerCasePath);
}

export interface SourceSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface StructuralSymbol {
  id: string;
  path: string;
  name: string;
  qualifiedName: string;
  kind: StructuralSymbolKind;
  span: SourceSpan;
  signature: string;
  parentId: string | null;
  callArity: StructuralCallArity | null;
  partial: boolean;
  /**
   * The type a field, property, or event is declared with, as its declaration
   * writes it, when that names a type. A call made through the member is
   * followed to this type. Absent for every other symbol.
   */
  valueType?: string;
}

/**
 * The id of a symbol that is the only one of its kind and qualified name in
 * its file: `<path>#<kind>:<qualified name>`, and `<path>#file` for the file
 * itself. An overload or a second declaration of that name carries a longer
 * id, which has to be given with it.
 */
export function regularSymbolId(symbol: Pick<StructuralSymbol, "path" | "kind" | "qualifiedName">): string {
  return symbol.kind === "file"
    ? `${symbol.path}#file`
    : `${symbol.path}#${symbol.kind}:${symbol.qualifiedName}`;
}

export interface StructuralCallArity {
  min: number;
  max: number | null;
}

export interface StructuralReference {
  id: string;
  path: string;
  ownerSymbolId: string;
  kind: StructuralReferenceKind;
  targetName: string;
  targetQualifier: string | null;
  argumentCount: number | null;
  line: number;
  column: number;
}

/** The names a call is made through before the name of its target. */
export interface ReceiverPath {
  /** Whether the call is written on `this`, so the first name is a member of the enclosing type. */
  fromSelf: boolean;
  /** `Session`, `Player`, and `Bag` for `Session.Player.Bag.Clear()`; never empty. */
  names: string[];
}

const PLAIN_NAME = /^[\p{L}_][\p{L}\p{N}_]*$/u;

/** The file extension of the one language whose adapter records the type of a member's value. */
const VALUE_TYPED_EXTENSION = ".cs";

/**
 * The path a call can be followed along, or null. A member that declares the
 * type of its value leads to that type, so the target of such a call depends
 * on the declarations of these names as well as on those of its own name.
 * Null for a reference that is not a call, for a qualifier that holds anything
 * but plain names, for a call on `base`, and for a language that records no
 * value types.
 */
export function receiverPath(
  reference: Pick<StructuralReference, "kind" | "path" | "targetName" | "targetQualifier">,
): ReceiverPath | null {
  const qualifier = reference.targetQualifier;
  if (reference.kind !== "call" || qualifier === null) return null;
  if (!reference.path.toLowerCase().endsWith(VALUE_TYPED_EXTENSION)) return null;
  const parts = qualifier.split(".");
  if (parts.pop() !== reference.targetName) return null;
  const fromSelf = parts[0] === "this";
  const names = fromSelf ? parts.slice(1) : parts;
  if (names.length === 0 || names[0] === "base") return null;
  return names.every((name) => PLAIN_NAME.test(name)) ? { fromSelf, names } : null;
}

export interface StructuralDiagnostic {
  path: string;
  code: string;
  message: string;
  line: number;
  column: number;
}

export interface ConfigRowEntry {
  tableName: string;
  rowId: string;
  line: number;
  rowJson: string;
  searchText: string;
}

export interface ConfigTableSummary {
  tableName: string;
  path: string;
  rowCount: number;
  fields: string[];
  foreignKeys: string[];
}

export interface ConfigRowMatch {
  tableName: string;
  path: string;
  rowId: string;
  line: number;
  row: Record<string, unknown>;
}

export interface ConfigRowQueryOptions {
  table?: string | undefined;
  rowId?: string | undefined;
  query?: string | undefined;
  limit?: number | undefined;
}

export interface FileContribution {
  path: string;
  hash: string;
  sourceSize: number;
  sourceMtimeMs: number;
  language: string;
  extractorVersion: string;
  symbols: StructuralSymbol[];
  references: StructuralReference[];
  diagnostics: StructuralDiagnostic[];
  /** Optional configuration data rows stored outside the symbol table. */
  configRows?: ConfigRowEntry[] | undefined;
}

export interface StructuralEdge {
  id: string;
  from: string;
  to: string;
  kind: StructuralReferenceKind;
  referenceId: string;
  /** The line of the reference, in the file that declares `from`. */
  line: number;
}

/**
 * A complete structural index held in memory.
 *
 * The persisted index is a database that is read through
 * `StructuralIndexReader`; this value form is for tests, small fixtures, and
 * callers that explicitly ask for the whole index.
 */
export interface StructuralIndex {
  schemaVersion: typeof STRUCTURAL_SCHEMA_VERSION;
  discoveryMode: "git" | "filesystem";
  repositoryRevision: string | null;
  untrackedPaths: string[];
  contributions: Record<string, FileContribution>;
  edges: StructuralEdge[];
  resolution: StructuralResolutionMetrics;
  resolutionByFile: Record<string, StructuralResolutionMetrics>;
  referenceFilesByName: Record<string, string[]>;
  referenceNamesByFile: Record<string, string[]>;
  extractorFingerprint: string;
}

export interface StructuralResolutionMetrics {
  resolvedReferences: number;
  unresolvedReferences: number;
  ambiguousReferences: number;
  unknownReceiverReferences: number;
}

/**
 * The files that an adapter reads and that only the project configuration
 * keeps out of the index, as the last scan counted them. Each part is given
 * only when there are such files.
 */
export interface LeftOutFiles {
  /** Those of a type that `source.extensions` does not list, by extension. */
  unlistedFiles?: Record<string, number> | undefined;
  /**
   * Those in a directory that `source.excludeDirectories` leaves out by its
   * name, by directory. At most 20 directories are listed, first those whose
   * name is written in another letter case than in the configuration: a tool
   * writes its own always the same way. One that the configuration lists by
   * its path is meant to be left out, and one that only a tool makes, such as
   * `node_modules` or `.cache`, holds nobody's own code.
   */
  excludedFiles?: Record<string, number> | undefined;
  /**
   * Set when there may be more than `excludedFiles` counts: more directories
   * hold such files than are listed, or, without Git, one of them was too
   * large to be read to its end.
   */
  excludedFilesTruncated?: true | undefined;
}

export interface StructuralBuildMetrics extends LeftOutFiles {
  discoveryMode: "git" | "filesystem";
  filesDiscovered: number;
  filesSupported: number;
  parsedFiles: number;
  reusedFiles: number;
  removedFiles: number;
  resolvedFiles: number;
  symbols: number;
  references: number;
  diagnostics: number;
  diagnosticFiles: number;
  edges: number;
  resolvedReferences: number;
  unresolvedReferences: number;
  ambiguousReferences: number;
  unknownReceiverReferences: number;
  durationMs: number;
  /**
   * Set when the index could not be written where the read ran, as in a
   * read-only sandbox: it was read as it is stored, without checking for
   * files that changed since it was built.
   */
  readOnly?: true | undefined;
}

export interface StructuralBuildResult {
  /**
   * The complete index, read from the store on first access. This grows with
   * the repository; queries should use a `StructuralIndexReader` instead.
   */
  readonly index: StructuralIndex;
  metrics: StructuralBuildMetrics;
}

export type TraceDirection = "incoming" | "outgoing" | "both";

const DIRECTION_WORDS: ReadonlyMap<string, TraceDirection> = new Map<string, TraceDirection>([
  ...["incoming", "in", "inbound", "callers", "caller", "up", "upward", "upstream", "dependents"]
    .map((word): [string, TraceDirection] => [word, "incoming"]),
  ...["outgoing", "out", "outbound", "callees", "callee", "down", "downward", "downstream", "dependencies"]
    .map((word): [string, TraceDirection] => [word, "outgoing"]),
  ...["both", "all", "either", "bidirectional"]
    .map((word): [string, TraceDirection] => [word, "both"]),
]);

/**
 * The direction a word means, or null for a word that names none.
 *
 * Each direction has one name, and a caller that does not look it up writes
 * `out` or `callees` for `outgoing` as readily. Such a word leaves no doubt
 * about what is asked, and refusing it costs the caller a round.
 */
export function traceDirectionOf(word: string): TraceDirection | null {
  return DIRECTION_WORDS.get(word.trim().toLowerCase()) ?? null;
}

export interface StructuralTrace {
  query: string;
  /** For a grouped trace, positions in focus for each requested name. */
  queries?: Array<{ query: string; focus: number[]; omitted?: number }>;
  direction: TraceDirection;
  depth: number;
  found: boolean;
  focus: StructuralSymbol[];
  symbols: StructuralSymbol[];
  edges: StructuralEdge[];
  ambiguous: boolean;
  suggestions: StructuralSymbolSuggestion[];
}

export interface StructuralSymbolSuggestion {
  symbol: StructuralSymbol;
  score: number;
}

export interface SourceContext {
  startLine: number;
  endLine: number;
  text: string;
  truncated: boolean;
}

export interface StructuralGrepHit {
  line: number;
  column: number;
  matchLength: number;
  /**
   * The line without the space around it. Of a line longer than a hit
   * carries, the part around the match.
   */
  text: string;
  /** Set when `text` is a part of the line. */
  truncated?: true | undefined;
  context?: SourceContext | undefined;
}

export interface StructuralGrepGroup {
  /** Sample trace targets in a file whose opening comment matched, as name:line. */
  callables?: string[];
  path: string;
  symbolId: string;
  symbolName: string;
  symbolKind: StructuralSymbolKind;
  inDegree: number;
  curatedNodeIds: string[];
  totalHits: number;
  truncatedHits: number;
  sourceContext?: SourceContext | undefined;
  hits: StructuralGrepHit[];
}

/** What the project configuration leaves out of the index is given only when nothing matched. */
export interface StructuralGrepResult extends LeftOutFiles {
  pattern: string;
  filesSearched: number;
  totalHits: number;
  /** Symbols that hold a hit, whether their group is returned or not. */
  totalGroups: number;
  groups: StructuralGrepGroup[];
  truncatedHits: number;
  symbolAttributionRate: number;
  curatedAttributionRate: number;
  queryDurationMs: number;
  /** Set as `StructuralBuildMetrics.readOnly` is. */
  readOnly?: true | undefined;
  /**
   * Files that changed or went away after they were indexed, as far as the
   * search read them, those of the returned groups first. They were searched
   * as they are on disk.
   */
  staleFiles?: string[] | undefined;
  /**
   * Set when the search was to include text files outside the index and left
   * some of them unread. A narrower path prefix leaves out fewer.
   */
  unindexedTruncated?: true | undefined;
}

export interface StructuralSymbolSearchHit {
  symbol: StructuralSymbol;
  score: number;
  matchedFields: string[];
  inDegree: number;
  curatedNodeIds: string[];
}
