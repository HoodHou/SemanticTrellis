import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, posix } from "node:path";
import { configTableKey } from "../domain/config-tables.js";
import {
  STRUCTURAL_SCHEMA_VERSION,
  isLowerCaseTestPath,
  receiverPath,
  type ConfigRowMatch,
  type ConfigRowQueryOptions,
  type ConfigTableSummary,
  type FileContribution,
  type StructuralDiagnostic,
  type StructuralEdge,
  type StructuralIndex,
  type StructuralReference,
  type StructuralReferenceKind,
  type StructuralResolutionMetrics,
  type StructuralSymbol,
  type StructuralSymbolKind,
} from "../domain/structural.js";
import type {
  CatalogState,
  ConfigRowPage,
  ConfigTablePage,
  DocumentSymbols,
  FileWriteOptions,
  IndexedFile,
  PrimableSymbolLookup,
  ReferencePage,
  ReferenceTarget,
  ResolutionInput,
  StructuralIndexHeader,
  StructuralIndexHeaderUpdate,
  StructuralIndexTotals,
  StructuralIndexWriter,
  SymbolMembers,
  SymbolOutline,
  SymbolSearchCandidate,
  TermFrequencies,
} from "../ports/structural-index.js";
import { projectLayout } from "./layout.js";
import { SqliteSymbolLookup } from "./sqlite-symbol-lookup.js";
import {
  SQLITE_CANTOPEN,
  SQLITE_CORRUPT,
  SQLITE_NOTADB,
  SQLITE_READONLY,
  openSqliteDatabase,
  openStoredSqliteDatabase,
  sqliteErrorCode,
  type SqliteDatabase,
  type SqliteStatement,
  type SqliteValue,
} from "./sqlite.js";

// "STRL": marks the file as a SemanticTrellis structural index.
const APPLICATION_ID = 0x5354524c;
const PAGE_CACHE_KIBIBYTES = 64 * 1024;
const BUSY_TIMEOUT_MS = 5_000;
const ID_BATCH = 500;
const KEY_BATCH = 2_000;
const TERM_BATCH = 40;
const MAX_INLINE_NEEDLES = 60;

type Row = Record<string, SqliteValue>;

const SCHEMA = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  path_lower TEXT NOT NULL,
  basename TEXT NOT NULL,
  directory TEXT NOT NULL,
  hash TEXT NOT NULL,
  source_size INTEGER NOT NULL,
  source_mtime_ms REAL NOT NULL,
  language TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  is_test_path INTEGER NOT NULL,
  is_document INTEGER NOT NULL,
  catalog_epoch INTEGER NOT NULL,
  symbol_count INTEGER NOT NULL,
  reference_count INTEGER NOT NULL,
  diagnostic_count INTEGER NOT NULL,
  resolved_references INTEGER NOT NULL DEFAULT 0,
  unresolved_references INTEGER NOT NULL DEFAULT 0,
  ambiguous_references INTEGER NOT NULL DEFAULT 0,
  unknown_receiver_references INTEGER NOT NULL DEFAULT 0,
  needs_resolution INTEGER NOT NULL,
  terms_indexed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX files_basename ON files(basename);
CREATE INDEX files_directory ON files(directory);
CREATE INDEX files_pending ON files(id) WHERE needs_resolution = 1;

CREATE TABLE symbol_ids (
  id INTEGER PRIMARY KEY,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  key INTEGER NOT NULL,
  name TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  qualified_reversed TEXT,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  start_column INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  end_column INTEGER NOT NULL,
  signature TEXT NOT NULL,
  search_text TEXT NOT NULL,
  parent_key INTEGER,
  arity_min INTEGER,
  arity_max INTEGER,
  partial INTEGER NOT NULL,
  value_type TEXT
);
CREATE INDEX symbols_file ON symbols(file_id, ordinal);
CREATE INDEX symbols_key ON symbols(key);
CREATE INDEX symbols_name ON symbols(name);
CREATE INDEX symbols_qualified_name ON symbols(qualified_name);
CREATE INDEX symbols_qualified_reversed ON symbols(qualified_reversed)
  WHERE qualified_reversed IS NOT NULL;
CREATE INDEX symbols_value_type ON symbols(value_type)
  WHERE value_type IS NOT NULL;

CREATE TABLE refs (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  ref_id TEXT NOT NULL,
  owner_prefixed INTEGER NOT NULL,
  owner_key INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target_name TEXT NOT NULL,
  target_qualifier TEXT,
  argument_count INTEGER,
  line_number INTEGER NOT NULL,
  column_number INTEGER NOT NULL,
  target_key INTEGER
);
CREATE INDEX refs_file ON refs(file_id, ordinal);
CREATE INDEX refs_owner ON refs(owner_key) WHERE target_key IS NOT NULL;
CREATE INDEX refs_target ON refs(target_key) WHERE target_key IS NOT NULL;
CREATE INDEX refs_target_name ON refs(target_name, file_id);
CREATE INDEX refs_kind_target ON refs(kind, target_name);
CREATE INDEX refs_imports ON refs(file_id) WHERE kind = 'import';

CREATE TABLE config_rows (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  table_name TEXT NOT NULL,
  table_lower TEXT NOT NULL,
  row_id TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  row_json TEXT NOT NULL,
  search_text TEXT NOT NULL
);
CREATE INDEX config_rows_file ON config_rows(file_id);
CREATE INDEX config_rows_table_id ON config_rows(table_lower, row_id);

CREATE TABLE ref_links (
  name TEXT NOT NULL,
  file_id INTEGER NOT NULL,
  PRIMARY KEY (name, file_id)
) WITHOUT ROWID;
CREATE INDEX ref_links_file ON ref_links(file_id);

CREATE TABLE diagnostics (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  column_number INTEGER NOT NULL
);
CREATE INDEX diagnostics_file ON diagnostics(file_id, ordinal);

CREATE TABLE pending_names (
  name TEXT PRIMARY KEY
) WITHOUT ROWID;
`;

/**
 * A trigram index over the search text and the lower-case path of every
 * symbol, keyed by the symbol row. It finds the symbols that contain a text of
 * three characters or more without reading every symbol row. It stores no
 * text of its own, and it compares exactly: both sides are already lower-case.
 */
const SYMBOL_TEXT_SCHEMA = `
CREATE VIRTUAL TABLE symbol_text USING fts5(
  body,
  content='',
  contentless_delete=1,
  tokenize='trigram case_sensitive 1'
);
`;

/**
 * The two-character CJK terms of each file's source text, one row per file
 * keyed by the file row. A question in such a script reads only the files that
 * hold one of its terms. Terms are stored as hexadecimal code points, so the
 * tokenizer never decides what a term is.
 */
const SOURCE_TERMS_SCHEMA = `
CREATE VIRTUAL TABLE source_terms USING fts5(
  terms,
  content='',
  contentless_delete=1,
  detail=none,
  tokenize='ascii'
);
`;

/**
 * Every word that `source_terms` has ever been given, and a trigram index
 * over them that finds the words holding a text of three characters or more.
 * A search for a part of a word asks it for those words, and then asks
 * `source_terms` for their files. Words are only added: one that no file
 * holds any more finds no file, and a rebuild starts the list again.
 *
 * The index is declared first, so that a SQLite build without the trigram
 * tokenizer creates none of the three.
 */
const SOURCE_WORDS_SCHEMA = `
CREATE VIRTUAL TABLE source_word_text USING fts5(
  word,
  content='source_words',
  content_rowid='id',
  detail=none,
  tokenize='trigram'
);
CREATE TABLE source_words (
  id INTEGER PRIMARY KEY,
  word TEXT NOT NULL UNIQUE
);
CREATE TRIGGER source_words_text AFTER INSERT ON source_words BEGIN
  INSERT INTO source_word_text(rowid, word) VALUES (new.id, new.word);
END;
`;

const CONFIG_ROWS_FTS_SCHEMA = `
CREATE VIRTUAL TABLE config_rows_fts USING fts5(
  search_text,
  content='',
  contentless_delete=1,
  tokenize='trigram'
);
`;

/** A term that is a word: the vocabulary holds these and no CJK term. */
const SOURCE_WORD_TERM = /^[A-Za-z0-9_]+$/;

/** The trigram index over the vocabulary cannot answer for a shorter text. */
const SOURCE_WORD_MIN_CHARACTERS = 3;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** The pattern of a LIKE that finds a text anywhere in a value. */
function holding(text: string): string {
  return `%${escapeLike(text)}%`;
}

/** The table that a `reads_config` reference names, as `configTableKey` spells it. */
const READ_TABLE_KEY = "replace(lower(r.target_name), '_', '')";
/** Whether the name of the table of a row holds a text that `configTableKey` spelled. */
const ROW_OF_NAMED_TABLE = `c.table_lower IN (
  SELECT DISTINCT table_lower FROM config_rows WHERE replace(table_lower, '_', '') LIKE ? ESCAPE '\\')`;

function sourceTermToken(term: string): string {
  const points: string[] = [];
  for (const character of term) points.push((character.codePointAt(0) ?? 0).toString(16));
  return `t${points.join("x")}`;
}

/** A trigram index cannot answer for a shorter text; those are scanned. */
const SYMBOL_TEXT_MIN_CHARACTERS = 3;

/**
 * Under a path prefix with fewer symbols than this, reading the rows of that
 * subtree is cheaper than matching the whole index and discarding the rest.
 */
const SYMBOL_TEXT_MIN_SCOPE = 8_192;

/** Keeps a text from matching across the search text and the path. */
const SYMBOL_TEXT_SEPARATOR = String.fromCharCode(31);

function hasIndexableLength(needle: string): boolean {
  let characters = 0;
  for (const _ of needle) {
    characters += 1;
    if (characters >= SYMBOL_TEXT_MIN_CHARACTERS) return true;
  }
  return false;
}

/** The index query that is true when the body contains any of the needles. */
function symbolTextQuery(needles: readonly string[]): string {
  return needles.map((needle) => `"${needle.replaceAll('"', '""')}"`).join(" OR ");
}

const SYMBOL_COLUMNS = `
  i.value AS symbol_id, f.path AS path, s.ordinal AS ordinal, s.name AS name,
  s.qualified_name AS qualified_name, s.kind AS kind,
  s.start_line AS start_line, s.start_column AS start_column,
  s.end_line AS end_line, s.end_column AS end_column,
  s.signature AS signature, p.value AS parent_id,
  s.arity_min AS arity_min, s.arity_max AS arity_max, s.partial AS partial,
  s.value_type AS value_type`;

const SYMBOL_JOINS = `
  JOIN files f ON f.id = s.file_id
  JOIN symbol_ids i ON i.id = s.key
  LEFT JOIN symbol_ids p ON p.id = s.parent_key`;

const FILE_COLUMNS =
  "path, hash, source_size, source_mtime_ms, language, extractor_version";

function symbolFromRow(row: Row): StructuralSymbol {
  return {
    id: row.symbol_id as string,
    path: row.path as string,
    name: row.name as string,
    qualifiedName: row.qualified_name as string,
    kind: row.kind as StructuralSymbolKind,
    span: {
      startLine: row.start_line as number,
      startColumn: row.start_column as number,
      endLine: row.end_line as number,
      endColumn: row.end_column as number,
    },
    signature: row.signature as string,
    parentId: (row.parent_id ?? null) as string | null,
    callArity: row.arity_min === null
      ? null
      : { min: row.arity_min as number, max: (row.arity_max ?? null) as number | null },
    partial: row.partial === 1,
    ...(row.value_type === null || row.value_type === undefined
      ? {}
      : { valueType: row.value_type as string }),
  };
}

function fileFromRow(row: Row): IndexedFile {
  return {
    path: row.path as string,
    hash: row.hash as string,
    sourceSize: row.source_size as number,
    sourceMtimeMs: row.source_mtime_ms as number,
    language: row.language as string,
    extractorVersion: row.extractor_version as string,
  };
}

function referenceFromRow(row: Row): StructuralReference {
  const owner = row.owner_id as string;
  return {
    id: row.owner_prefixed === 1 ? `${owner}${row.ref_id as string}` : row.ref_id as string,
    path: row.path as string,
    ownerSymbolId: owner,
    kind: row.kind as StructuralReferenceKind,
    targetName: row.target_name as string,
    targetQualifier: (row.target_qualifier ?? null) as string | null,
    argumentCount: (row.argument_count ?? null) as number | null,
    line: row.line_number as number,
    column: row.column_number as number,
  };
}

/** Orders rows the way a build stores contributions: by path, then by position. */
function orderedSymbols(rows: Row[]): StructuralSymbol[] {
  return rows
    .sort((left, right) =>
      (left.path as string).localeCompare(right.path as string) ||
      (left.ordinal as number) - (right.ordinal as number),
    )
    .map(symbolFromRow);
}

function reversed(value: string): string {
  return Array.from(value).reverse().join("");
}

function searchText(symbol: StructuralSymbol): string {
  return `${symbol.name.toLowerCase()}\n${symbol.qualifiedName.toLowerCase()}\n${symbol.signature.toLowerCase()}`;
}

function symbolTextBody(symbol: StructuralSymbol, pathLower: string): string {
  return `${searchText(symbol)}${SYMBOL_TEXT_SEPARATOR}${pathLower}`;
}

function* batches<T>(values: readonly T[], size: number): Generator<T[]> {
  for (let start = 0; start < values.length; start += size) {
    yield values.slice(start, start + size);
  }
}

function emptyResolution(): StructuralResolutionMetrics {
  return {
    resolvedReferences: 0,
    unresolvedReferences: 0,
    ambiguousReferences: 0,
    unknownReceiverReferences: 0,
  };
}

/**
 * What each name declares. A member is told apart by the type of its value as
 * well: a call made through the member resolves by that type.
 */
function definitionNames(
  symbols: Iterable<{ name: string; kind: string; id: string; valueType?: string | undefined }>,
  luaBases: ReadonlyMap<string, string> = new Map(),
): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (const symbol of symbols) {
    if (symbol.kind === "file") continue;
    const definitions = values.get(symbol.name) ?? [];
    definitions.push(
      symbol.valueType === undefined
        ? `${symbol.kind}:${symbol.id}`
        : `${symbol.kind}:${symbol.id}:${symbol.valueType}`,
    );
    values.set(symbol.name, definitions);
    if (symbol.kind === "class" && /\.lua#class:/i.test(symbol.id)) {
      const key = luaClassKey(symbol.name);
      const classes = values.get(key) ?? [];
      classes.push(`${symbol.id}:${luaBases.get(symbol.id) ?? ""}`);
      values.set(key, classes);
    }
  }
  for (const definitions of values.values()) definitions.sort();
  return values;
}

/** A class declaration or base changed; only files whose lookup visited it depend on this key. */
function luaClassKey(name: string): string {
  return `lua-base:${name}`;
}

function changedDefinitionNames(
  before: Map<string, string[]>,
  after: Map<string, string[]>,
): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => {
    const left = before.get(name) ?? [];
    const right = after.get(name) ?? [];
    return left.length !== right.length ||
      left.some((definition, index) => definition !== right[index]);
  });
}

interface PrefixClause {
  sql: string;
  parameters: string[];
}

function prefixClause(pathPrefix: string | null | undefined, column = "f.path"): PrefixClause {
  if (pathPrefix === null || pathPrefix === undefined) return { sql: "", parameters: [] };
  // "0" is the character after "/", so the range covers exactly the subtree.
  return {
    sql: ` AND (${column} = ? OR (${column} >= ? AND ${column} < ?))`,
    parameters: [pathPrefix, `${pathPrefix}/`, `${pathPrefix}0`],
  };
}

/**
 * The structural index stored in one SQLite database.
 *
 * A store is a short-lived session: open it, use it, and close it. No memory
 * is retained between sessions.
 */
export class SqliteStructuralStore implements StructuralIndexWriter {
  private readonly statements = new Map<string, SqliteStatement>();
  private transactionDepth = 0;
  private closed = false;
  private textIndexed: boolean | undefined;

  /**
   * @param readOnly True when the index was opened as it is stored because its
   *   folder cannot be written; it cannot be refreshed then.
   */
  constructor(
    private readonly database: SqliteDatabase,
    readonly readOnly = false,
  ) {}

  private termsIndexed: boolean | undefined;

  /** False when this SQLite build cannot hold the source term index. */
  private hasSourceTerms(): boolean {
    this.termsIndexed ??= this.get(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'source_terms'",
    ) !== undefined;
    return this.termsIndexed;
  }

  private wordsIndexed: boolean | undefined;
  private configRowsFtsIndexed: boolean | undefined;

  private hasConfigRowsFts(): boolean {
    this.configRowsFtsIndexed ??= this.get(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'config_rows_fts'",
    ) !== undefined;
    return this.configRowsFtsIndexed;
  }

  /** False when this SQLite build cannot hold the vocabulary of source words. */
  private hasSourceWords(): boolean {
    this.wordsIndexed ??= this.get(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'trigger' AND name = 'source_words_text'",
    ) !== undefined;
    return this.wordsIndexed;
  }

  /** False when this SQLite build has no trigram index; search then scans. */
  private hasSymbolText(): boolean {
    this.textIndexed ??= this.get(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'symbol_text'",
    ) !== undefined;
    return this.textIndexed;
  }

  private symbolsUnder(pathPrefix: string | null): number {
    const prefix = prefixClause(pathPrefix, "path");
    return (this.get(
      `SELECT coalesce(sum(symbol_count), 0) AS total FROM files WHERE 1 = 1${prefix.sql}`,
      ...prefix.parameters,
    ) as Row).total as number;
  }

  /** Whether the text index, rather than a pass over the rows, serves this scope. */
  private symbolTextServes(pathPrefix: string | null): boolean {
    if (!this.hasSymbolText()) return false;
    return pathPrefix === null || this.symbolsUnder(pathPrefix) >= SYMBOL_TEXT_MIN_SCOPE;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.database.close();
  }

  private statement(sql: string): SqliteStatement {
    let prepared = this.statements.get(sql);
    if (prepared === undefined) {
      prepared = this.database.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  private all(sql: string, ...parameters: SqliteValue[]): Row[] {
    return this.statement(sql).all(...parameters) as Row[];
  }

  private get(sql: string, ...parameters: SqliteValue[]): Row | undefined {
    return this.statement(sql).get(...parameters) as Row | undefined;
  }

  private run(sql: string, ...parameters: SqliteValue[]): number {
    return Number(this.statement(sql).run(...parameters).lastInsertRowid);
  }

  private transaction<T>(write: () => T): T {
    if (this.transactionDepth > 0) return write();
    this.database.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = write();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // The transaction may already be closed by the failed statement.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  snapshot<T>(read: () => T): T {
    if (this.transactionDepth > 0) return read();
    this.database.exec("BEGIN");
    this.transactionDepth += 1;
    try {
      return read();
    } finally {
      this.transactionDepth -= 1;
      this.database.exec("COMMIT");
    }
  }

  // ---------------------------------------------------------------- metadata

  private meta(key: string): unknown {
    const row = this.get("SELECT value FROM meta WHERE key = ?", key);
    return row === undefined ? undefined : JSON.parse(row.value as string) as unknown;
  }

  private setMeta(key: string, value: unknown): void {
    this.run(
      `INSERT INTO meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE meta.value <> excluded.value`,
      key,
      JSON.stringify(value),
    );
  }

  private markPending(): void {
    this.setMeta("build_state", "pending");
  }

  header(): StructuralIndexHeader {
    const values = new Map<string, unknown>();
    for (const row of this.all("SELECT key, value FROM meta")) {
      values.set(row.key as string, JSON.parse(row.value as string) as unknown);
    }
    const untracked = values.get("untracked_paths");
    const treeStamp = values.get("source_tree_stamp");
    const sourcePolicy = values.get("source_policy");
    return {
      discoveryMode: values.get("discovery_mode") === "git" ? "git" : "filesystem",
      repositoryRevision: (values.get("repository_revision") ?? null) as string | null,
      untrackedPaths: Array.isArray(untracked) ? untracked as string[] : [],
      extractorFingerprint: (values.get("extractor_fingerprint") ?? "") as string,
      // An index stored before the stamp existed has no such row.
      sourceTreeStamp: typeof treeStamp === "string" ? treeStamp : null,
      // Nor one stored before the source policy was recorded.
      sourcePolicy: typeof sourcePolicy === "string" ? sourcePolicy : null,
      unlistedFiles: (values.get("unlisted_files") ?? {}) as Record<string, number>,
      excludedFiles: (values.get("excluded_files") ?? {}) as Record<string, number>,
      excludedFilesTruncated: values.get("excluded_files_truncated") === true,
      complete: values.get("build_state") === "complete",
    };
  }

  private computeTotals(): StructuralIndexTotals {
    const row = this.get(
      `SELECT count(*) AS files,
              coalesce(sum(symbol_count), 0) AS symbols,
              coalesce(sum(reference_count), 0) AS reference_rows,
              coalesce(sum(diagnostic_count), 0) AS diagnostics,
              coalesce(sum(diagnostic_count > 0), 0) AS diagnostic_files,
              coalesce(sum(resolved_references), 0) AS resolved,
              coalesce(sum(unresolved_references), 0) AS unresolved,
              coalesce(sum(ambiguous_references), 0) AS ambiguous,
              coalesce(sum(unknown_receiver_references), 0) AS unknown_receiver
         FROM files`,
    ) as Row;
    return {
      files: row.files as number,
      symbols: row.symbols as number,
      references: row.reference_rows as number,
      diagnostics: row.diagnostics as number,
      diagnosticFiles: row.diagnostic_files as number,
      edges: row.resolved as number,
      resolution: {
        resolvedReferences: row.resolved as number,
        unresolvedReferences: row.unresolved as number,
        ambiguousReferences: row.ambiguous as number,
        unknownReceiverReferences: row.unknown_receiver as number,
      },
    };
  }

  totals(): StructuralIndexTotals {
    if (this.meta("build_state") === "complete") {
      const stored = this.meta("totals");
      if (typeof stored === "object" && stored !== null) return stored as StructuralIndexTotals;
    }
    return this.computeTotals();
  }

  // ------------------------------------------------------------------- files

  file(path: string): IndexedFile | null {
    const row = this.get(`SELECT ${FILE_COLUMNS} FROM files WHERE path = ?`, path);
    return row === undefined ? null : fileFromRow(row);
  }

  filesByBasename(name: string): IndexedFile[] {
    return this.all(
      `SELECT ${FILE_COLUMNS} FROM files WHERE basename = ? ORDER BY path`,
      name,
    ).map(fileFromRow);
  }

  filePage(afterPath: string | null, limit: number, pathPrefix?: string | null): IndexedFile[] {
    const prefix = prefixClause(pathPrefix, "path");
    return this.all(
      `SELECT ${FILE_COLUMNS} FROM files WHERE path > ?${prefix.sql} ORDER BY path LIMIT ?`,
      afterPath ?? "",
      ...prefix.parameters,
      limit,
    ).map(fileFromRow);
  }

  sourceTermFilePage(
    terms: readonly string[],
    afterPath: string | null,
    limit: number,
    pathPrefix?: string | null,
  ): IndexedFile[] {
    if (terms.length === 0 || !this.hasSourceTerms()) {
      return this.filePage(afterPath, limit, pathPrefix);
    }
    const prefix = prefixClause(pathPrefix, "path");
    return this.all(
      `SELECT ${FILE_COLUMNS} FROM files
        WHERE path > ?${prefix.sql}
          AND (terms_indexed = 0
               OR id IN (SELECT rowid FROM source_terms WHERE source_terms MATCH ?))
        ORDER BY path LIMIT ?`,
      afterPath ?? "",
      ...prefix.parameters,
      terms.map((term) => `"${sourceTermToken(term)}"`).join(" OR "),
      limit,
    ).map(fileFromRow);
  }

  sourceWordsHolding(text: string, limit: number): string[] | null {
    if (text.length < SOURCE_WORD_MIN_CHARACTERS || !this.hasSourceWords()) return null;
    // The index stores no positions, so it is asked for the words that hold
    // every three characters of the text, and the words are then compared.
    const grams: string[] = [];
    for (let index = 0; index + SOURCE_WORD_MIN_CHARACTERS <= text.length; index += 1) {
      grams.push(`"${text.slice(index, index + SOURCE_WORD_MIN_CHARACTERS).replace(/"/g, '""')}"`);
    }
    const rows = this.all(
      `SELECT word FROM source_words
        WHERE id IN (SELECT rowid FROM source_word_text WHERE source_word_text MATCH ?)
        LIMIT ?`,
      grams.join(" AND "),
      limit + 1,
    );
    if (rows.length > limit) return null;
    const lower = text.toLowerCase();
    return rows
      .map((row) => row.word as string)
      .filter((word) => word.toLowerCase().includes(lower));
  }

  fileCount(pathPrefix?: string | null): number {
    const prefix = prefixClause(pathPrefix, "path");
    const row = this.get(
      `SELECT count(*) AS total FROM files WHERE 1 = 1${prefix.sql}`,
      ...prefix.parameters,
    ) as Row;
    return row.total as number;
  }

  directoryPage(afterDirectory: string | null, limit: number): string[] {
    return this.all(
      "SELECT DISTINCT directory FROM files WHERE directory > ? ORDER BY directory LIMIT ?",
      afterDirectory ?? "",
      limit,
    ).map((row) => row.directory as string);
  }

  private fileId(path: string): number | null {
    const row = this.get("SELECT id FROM files WHERE path = ?", path);
    return row === undefined ? null : row.id as number;
  }

  // ----------------------------------------------------------------- symbols

  private symbolRowsOfFile(fileId: number): Row[] {
    return this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS}
        WHERE s.file_id = ? ORDER BY s.ordinal`,
      fileId,
    );
  }

  private referencesOfFile(fileId: number, path: string): StructuralReference[] {
    return this.all(
      `SELECT r.ref_id, r.owner_prefixed, o.value AS owner_id, r.kind, r.target_name,
              r.target_qualifier, r.argument_count, r.line_number, r.column_number
         FROM refs r JOIN symbol_ids o ON o.id = r.owner_key
        WHERE r.file_id = ? ORDER BY r.ordinal`,
      fileId,
    ).map((row) => {
      const owner = row.owner_id as string;
      return {
        id: row.owner_prefixed === 1 ? `${owner}${row.ref_id as string}` : row.ref_id as string,
        path,
        ownerSymbolId: owner,
        kind: row.kind as StructuralReferenceKind,
        targetName: row.target_name as string,
        targetQualifier: (row.target_qualifier ?? null) as string | null,
        argumentCount: (row.argument_count ?? null) as number | null,
        line: row.line_number as number,
        column: row.column_number as number,
      };
    });
  }

  contribution(path: string): FileContribution | null {
    return this.snapshot(() => {
      const row = this.get(`SELECT id, ${FILE_COLUMNS} FROM files WHERE path = ?`, path);
      if (row === undefined) return null;
      const fileId = row.id as number;
      const file = fileFromRow(row);
      const diagnostics: StructuralDiagnostic[] = this.all(
        `SELECT code, message, line_number, column_number FROM diagnostics
          WHERE file_id = ? ORDER BY ordinal`,
        fileId,
      ).map((diagnostic) => ({
        path,
        code: diagnostic.code as string,
        message: diagnostic.message as string,
        line: diagnostic.line_number as number,
        column: diagnostic.column_number as number,
      }));
      const configRows = this.all(
        `SELECT table_name, row_id, line_number, row_json, search_text
           FROM config_rows WHERE file_id = ? ORDER BY id`,
        fileId,
      ).map((item) => ({
        tableName: item.table_name as string,
        rowId: item.row_id as string,
        line: item.line_number as number,
        rowJson: item.row_json as string,
        searchText: item.search_text as string,
      }));
      return {
        path,
        hash: file.hash,
        sourceSize: file.sourceSize,
        sourceMtimeMs: file.sourceMtimeMs,
        language: file.language,
        extractorVersion: file.extractorVersion,
        symbols: this.symbolRowsOfFile(fileId).map(symbolFromRow),
        references: this.referencesOfFile(fileId, path),
        diagnostics,
        ...(configRows.length > 0 ? { configRows } : {}),
      };
    });
  }

  symbolsInFile(path: string): StructuralSymbol[] {
    const fileId = this.fileId(path);
    return fileId === null ? [] : this.symbolRowsOfFile(fileId).map(symbolFromRow);
  }

  symbolOutlines(path: string): SymbolOutline[] {
    return this.all(
      `SELECT i.value AS symbol_id, s.name AS name, s.kind AS kind,
              s.start_line AS start_line, s.end_line AS end_line
         FROM files f
         JOIN symbols s ON s.file_id = f.id
         JOIN symbol_ids i ON i.id = s.key
        WHERE f.path = ? ORDER BY s.ordinal`,
      path,
    ).map((row) => ({
      id: row.symbol_id as string,
      name: row.name as string,
      kind: row.kind as StructuralSymbolKind,
      startLine: row.start_line as number,
      endLine: row.end_line as number,
    }));
  }

  symbolsById(ids: readonly string[]): Map<string, StructuralSymbol> {
    const found = new Map<string, StructuralSymbol>();
    for (const batch of batches([...new Set(ids)], ID_BATCH)) {
      const rows = this.all(
        `SELECT ${SYMBOL_COLUMNS}
           FROM json_each(?) AS wanted
          CROSS JOIN symbol_ids i ON i.value = wanted.value
          CROSS JOIN symbols s ON s.key = i.id
           JOIN files f ON f.id = s.file_id
           LEFT JOIN symbol_ids p ON p.id = s.parent_key
          ORDER BY s.id`,
        JSON.stringify(batch),
      );
      for (const row of rows) found.set(row.symbol_id as string, symbolFromRow(row));
    }
    return found;
  }

  symbolsWithIds(ids: readonly string[]): StructuralSymbol[] {
    const rows: Row[] = [];
    for (const batch of batches([...new Set(ids)], ID_BATCH)) {
      rows.push(...this.all(
        `SELECT ${SYMBOL_COLUMNS}
           FROM json_each(?) AS wanted
          CROSS JOIN symbol_ids i ON i.value = wanted.value
          CROSS JOIN symbols s ON s.key = i.id
           JOIN files f ON f.id = s.file_id
           LEFT JOIN symbol_ids p ON p.id = s.parent_key`,
        JSON.stringify(batch),
      ));
    }
    return orderedSymbols(rows);
  }

  symbolsWithId(id: string): StructuralSymbol[] {
    return orderedSymbols(this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS} WHERE i.value = ?`,
      id,
    ));
  }

  symbolsByQualifiedName(qualifiedName: string): StructuralSymbol[] {
    return orderedSymbols(this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS} WHERE s.qualified_name = ?`,
      qualifiedName,
    ));
  }

  symbolsByQualifiedSuffix(suffix: string): StructuralSymbol[] {
    // Only a qualified name with a dot has its reverse stored.
    if (!suffix.includes(".")) return [];
    const end = reversed(suffix);
    return orderedSymbols(this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS}
        WHERE s.qualified_reversed >= ? AND s.qualified_reversed < (? || '/')`,
      end,
      end,
    )).filter((symbol) =>
      symbol.kind !== "file" &&
      (symbol.qualifiedName === suffix || symbol.qualifiedName.endsWith(`.${suffix}`)));
  }

  symbolsByName(name: string): StructuralSymbol[] {
    return orderedSymbols(this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS} WHERE s.name = ?`,
      name,
    ));
  }

  membersOf(
    declarations: readonly StructuralSymbol[],
    first: readonly StructuralSymbolKind[],
    limit: number,
  ): SymbolMembers {
    const qualifiedName = declarations[0]?.qualifiedName;
    if (qualifiedName === undefined) return { symbols: [], total: 0 };
    // The qualified name of a member starts with that of its parent and a dot,
    // which the index on qualified names finds. The parent then tells a member
    // from a symbol declared deeper, or under the same name somewhere else.
    const members = `s.qualified_name >= ? AND s.qualified_name < ?
      AND s.parent_key IN (
        SELECT i.id FROM json_each(?) AS wanted
         CROSS JOIN symbol_ids i ON i.value = wanted.value)`;
    const where = [
      `${qualifiedName}.`,
      `${qualifiedName}/`,
      JSON.stringify([...new Set(declarations.map((symbol) => symbol.id))]),
    ];
    const counted = this.get(`SELECT count(*) AS total FROM symbols s WHERE ${members}`, ...where);
    const rows = this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS}
        WHERE ${members}
        ORDER BY (s.kind IN (SELECT value FROM json_each(?))) DESC, f.path, s.ordinal LIMIT ?`,
      ...where,
      JSON.stringify(first),
      Math.max(0, Math.floor(limit)),
    );
    const leading = new Set<string>(first);
    const symbols = orderedSymbols(rows);
    return {
      symbols: [
        ...symbols.filter((symbol) => leading.has(symbol.kind)),
        ...symbols.filter((symbol) => !leading.has(symbol.kind)),
      ],
      total: Number(counted?.total ?? 0),
    };
  }

  symbolsOfValueType(name: string, limit: number): SymbolMembers {
    // A value type is stored as its declaration writes it, with or without the
    // names in front of it. No index serves the end of a text, so every value
    // type is compared; the index of those that are set holds only them, and a
    // symbol row is read only where its type is the one asked for.
    const typed = `s.value_type IS NOT NULL
      AND (s.value_type = ? OR substr(s.value_type, -(length(?) + 1)) = '.' || ?)`;
    const counted = this.get(
      `SELECT count(*) AS total FROM symbols s INDEXED BY symbols_value_type WHERE ${typed}`,
      name,
      name,
      name,
    );
    const total = Number(counted?.total ?? 0);
    if (total === 0) return { symbols: [], total };
    const rows = this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s INDEXED BY symbols_value_type ${SYMBOL_JOINS}
        WHERE ${typed} ORDER BY f.path, s.ordinal LIMIT ?`,
      name,
      name,
      name,
      Math.max(0, Math.floor(limit)),
    );
    return { symbols: orderedSymbols(rows), total };
  }

  // ------------------------------------------------------------------- edges

  private edges(symbolIds: readonly string[], column: "owner_key" | "target_key"): StructuralEdge[] {
    const found = new Map<string, StructuralEdge>();
    for (const batch of batches([...new Set(symbolIds)], ID_BATCH)) {
      const rows = this.all(
        `SELECT r.ref_id, r.owner_prefixed, r.kind, r.line_number,
                o.value AS from_id, t.value AS to_id
           FROM json_each(?) AS wanted
          CROSS JOIN symbol_ids w ON w.value = wanted.value
          CROSS JOIN refs r ON r.${column} = w.id
           JOIN symbol_ids o ON o.id = r.owner_key
           JOIN symbol_ids t ON t.id = r.target_key
          WHERE r.target_key IS NOT NULL`,
        JSON.stringify(batch),
      );
      for (const row of rows) {
        const from = row.from_id as string;
        const to = row.to_id as string;
        const kind = row.kind as StructuralReferenceKind;
        const referenceId = row.owner_prefixed === 1
          ? `${from}${row.ref_id as string}`
          : row.ref_id as string;
        const id = `${from}|${kind}|${to}|${referenceId}`;
        found.set(id, { id, from, to, kind, referenceId, line: row.line_number as number });
      }
    }
    return [...found.values()];
  }

  referencesOfEdges(edges: readonly StructuralEdge[]): Map<string, StructuralReference> {
    const found = new Map<string, StructuralReference>();
    const wanted = new Map<string, string>();
    for (const edge of edges) wanted.set(`${edge.from}\n${edge.referenceId}`, edge.id);
    // The id of a reference is not indexed; the symbol it resolved to is. The
    // symbols the edges start from keep a much-referenced target from being
    // read whole.
    const owners = JSON.stringify([...new Set(edges.map((edge) => edge.from))]);
    for (const batch of batches([...new Set(edges.map((edge) => edge.to))], ID_BATCH)) {
      const rows = this.all(
        `SELECT r.ref_id, r.owner_prefixed, o.value AS owner_id, f.path, r.kind, r.target_name,
                r.target_qualifier, r.argument_count, r.line_number, r.column_number
           FROM json_each(?) AS target
          CROSS JOIN symbol_ids w ON w.value = target.value
          CROSS JOIN refs r ON r.target_key = w.id
           JOIN symbol_ids o ON o.id = r.owner_key
           JOIN files f ON f.id = r.file_id
          WHERE r.target_key IS NOT NULL
            AND o.value IN (SELECT value FROM json_each(?))`,
        JSON.stringify(batch),
        owners,
      );
      for (const row of rows) {
        const owner = row.owner_id as string;
        const id = row.owner_prefixed === 1 ? `${owner}${row.ref_id as string}` : row.ref_id as string;
        const edge = wanted.get(`${owner}\n${id}`);
        if (edge === undefined) continue;
        found.set(edge, {
          id,
          path: row.path as string,
          ownerSymbolId: owner,
          kind: row.kind as StructuralReferenceKind,
          targetName: row.target_name as string,
          targetQualifier: (row.target_qualifier ?? null) as string | null,
          argumentCount: (row.argument_count ?? null) as number | null,
          line: row.line_number as number,
          column: row.column_number as number,
        });
      }
    }
    return found;
  }

  edgesFrom(symbolIds: readonly string[]): StructuralEdge[] {
    return this.edges(symbolIds, "owner_key");
  }

  edgesTo(symbolIds: readonly string[]): StructuralEdge[] {
    return this.edges(symbolIds, "target_key");
  }

  inDegrees(symbolIds: readonly string[]): Map<string, number> {
    const degrees = new Map<string, number>();
    for (const batch of batches([...new Set(symbolIds)], ID_BATCH)) {
      const rows = this.all(
        `SELECT wanted.value AS symbol_id,
                (SELECT count(*) FROM refs r WHERE r.target_key = w.id) AS degree
           FROM json_each(?) AS wanted
          CROSS JOIN symbol_ids w ON w.value = wanted.value`,
        JSON.stringify(batch),
      );
      for (const row of rows) {
        if ((row.degree as number) > 0) degrees.set(row.symbol_id as string, row.degree as number);
      }
    }
    return degrees;
  }

  openReferences(paths: readonly string[]): StructuralReference[] {
    return [...batches([...new Set(paths)].sort(), ID_BATCH)].flatMap((batch) =>
      this.all(
        `SELECT r.ref_id, r.owner_prefixed, o.value AS owner_id, f.path, r.kind, r.target_name,
                r.target_qualifier, r.argument_count, r.line_number, r.column_number
           FROM json_each(?) AS wanted
          CROSS JOIN files f ON f.path = wanted.value
          CROSS JOIN refs r ON r.file_id = f.id
           JOIN symbol_ids o ON o.id = r.owner_key
          WHERE r.target_key IS NULL
          ORDER BY f.path, r.ordinal`,
        JSON.stringify(batch),
      ).map(referenceFromRow));
  }

  referencesByKind(
    kinds: readonly StructuralReferenceKind[],
    target: ReferenceTarget = {},
    limit = 200,
    offset = 0,
  ): ReferencePage {
    const bounded = Math.max(1, Math.min(2_000, Math.floor(limit)));
    const start = Math.max(0, Math.floor(offset));
    const text = target.text?.trim().toLowerCase() ?? "";
    const parameters: SqliteValue[] = [JSON.stringify([...new Set(kinds)])];
    const anyOf: string[] = [];
    if (text.length > 0) {
      const pattern = holding(text);
      anyOf.push(
        "lower(r.target_name) LIKE ? ESCAPE '\\'",
        "lower(coalesce(r.target_qualifier, '')) LIKE ? ESCAPE '\\'",
      );
      parameters.push(pattern, pattern);
      const key = configTableKey(text);
      if (key.length > 0) {
        anyOf.push(`(r.kind = 'reads_config' AND ${READ_TABLE_KEY} LIKE ? ESCAPE '\\')`);
        parameters.push(holding(key));
      }
    }
    if (target.tables !== undefined) {
      anyOf.push(
        `(r.kind = 'reads_config' AND ${READ_TABLE_KEY} IN (SELECT value FROM json_each(?)))`,
      );
      parameters.push(JSON.stringify(target.tables));
    }
    const where = "r.kind IN (SELECT value FROM json_each(?))" +
      (anyOf.length > 0 ? ` AND (${anyOf.join(" OR ")})` : "");
    const references = this.all(
      `SELECT r.ref_id, r.owner_prefixed, o.value AS owner_id, f.path, r.kind, r.target_name,
              r.target_qualifier, r.argument_count, r.line_number, r.column_number
         FROM refs r
         JOIN symbol_ids o ON o.id = r.owner_key
         JOIN files f ON f.id = r.file_id
        WHERE ${where}
        ORDER BY f.path, r.line_number, r.ordinal
        LIMIT ? OFFSET ?`,
      ...parameters,
      bounded,
      start,
    ).map(referenceFromRow);
    // Only a full page, or one past the end, leaves the total open.
    const total = references.length === bounded || (references.length === 0 && start > 0)
      ? this.get(`SELECT count(*) AS total FROM refs r WHERE ${where}`, ...parameters)?.total as number
      : start + references.length;
    return { references, total };
  }

  /** What each table declares, for rows that name a file, a table, and its row count. */
  private tableSummaries(rows: readonly Row[]): ConfigTableSummary[] {
    return rows.map((row) => {
      const fileId = row.file_id as number;
      const tableName = row.table_name as string;
      const fields = this.all(
        `SELECT s.name FROM symbols s
           JOIN symbols p ON p.key = s.parent_key AND p.file_id = s.file_id
          WHERE s.file_id = ? AND s.kind = 'field' AND p.name = ?
          ORDER BY s.ordinal
          LIMIT 200`,
        fileId,
        tableName,
      ).map((item) => item.name as string);
      const foreignKeys = this.all(
        `SELECT DISTINCT r.target_name
           FROM refs r
           JOIN symbols o ON o.key = r.owner_key AND o.file_id = r.file_id
          WHERE r.file_id = ? AND r.kind = 'references'
            AND r.target_qualifier LIKE 'config::%'
            AND o.name = ?
          ORDER BY r.target_name`,
        fileId,
        tableName,
      ).map((item) => item.target_name as string);
      return {
        tableName,
        path: row.path as string,
        rowCount: row.row_count as number,
        fields,
        foreignKeys,
      };
    });
  }

  configTables(text?: string | null, limit = 100): ConfigTablePage {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const key = configTableKey(text?.trim() ?? "");
    const rows = this.all(
      `SELECT c.file_id, f.path, c.table_name, count(*) AS row_count, count(*) OVER () AS total
         FROM config_rows c
         JOIN files f ON f.id = c.file_id
        ${key.length > 0 ? `WHERE ${ROW_OF_NAMED_TABLE}` : ""}
        GROUP BY c.file_id, c.table_name
        ORDER BY c.table_name, f.path
        LIMIT ?`,
      ...(key.length > 0 ? [holding(key)] : []),
      bounded,
    );
    return { tables: this.tableSummaries(rows), total: (rows[0]?.total ?? 0) as number };
  }

  configTablesOf(rows: readonly Pick<ConfigRowMatch, "path" | "tableName">[]): ConfigTableSummary[] {
    if (rows.length === 0) return [];
    const keyOf = (path: string, table: string): string => `${path}\n${table}`;
    const counted = new Map(
      this.all(
        `SELECT c.file_id, f.path, c.table_name, count(*) AS row_count
           FROM json_each(?) AS wanted
          CROSS JOIN files f ON f.path = wanted.value
          CROSS JOIN config_rows c ON c.file_id = f.id
          GROUP BY c.file_id, c.table_name`,
        JSON.stringify([...new Set(rows.map((row) => row.path))]),
      ).map((row) => [keyOf(row.path as string, row.table_name as string), row]),
    );
    return this.tableSummaries(
      [...new Set(rows.map((row) => keyOf(row.path, row.tableName)))]
        .map((key) => counted.get(key))
        .filter((row) => row !== undefined),
    );
  }

  queryConfigRows(options: ConfigRowQueryOptions): ConfigRowPage {
    const bounded = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)));
    const tableKey = configTableKey(options.table?.trim() ?? "");
    const rowId = options.rowId?.trim() ?? "";
    const rawQuery = options.query?.trim().toLowerCase() ?? "";
    const terms = rawQuery.split(/\s+/).filter(Boolean);

    const conditions: string[] = [];
    const params: SqliteValue[] = [];

    if (tableKey.length > 0) {
      conditions.push(ROW_OF_NAMED_TABLE);
      params.push(holding(tableKey));
    }
    if (rowId.length > 0) {
      conditions.push("c.row_id = ?");
      params.push(rowId);
    }

    const ftsTerms = terms.filter((term) => [...term].length >= 3);
    if (ftsTerms.length > 0 && this.hasConfigRowsFts()) {
      const matchExpr = ftsTerms
        .map((term) => `"${term.replace(/"/g, '""')}"`)
        .join(" AND ");
      conditions.push("c.id IN (SELECT rowid FROM config_rows_fts WHERE config_rows_fts MATCH ?)");
      params.push(matchExpr);
    }
    for (const term of terms) {
      if (ftsTerms.includes(term) && this.hasConfigRowsFts()) continue;
      conditions.push("lower(c.search_text) LIKE ? ESCAPE '\\'");
      params.push(holding(term));
    }

    // One pass counts the matches by table; the rows are then read from the
    // files of the first tables alone.
    const groups = this.all(
      `SELECT c.file_id, c.table_name, count(*) AS row_count
         FROM config_rows c
        ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
        GROUP BY c.file_id, c.table_name
        ORDER BY c.table_name`,
      ...params,
    );
    const files = new Set<number>();
    let covered = 0;
    let last: unknown;
    for (const group of groups) {
      if (covered >= bounded && group.table_name !== last) break;
      files.add(group.file_id as number);
      covered += group.row_count as number;
      last = group.table_name;
    }
    const rows = files.size === 0 ? [] : this.all(
      `SELECT c.table_name, f.path, c.row_id, c.line_number, c.row_json
         FROM config_rows c
         JOIN files f ON f.id = c.file_id
        WHERE ${["c.file_id IN (SELECT value FROM json_each(?))", ...conditions].join(" AND ")}
        ORDER BY c.table_name, f.path, c.id
        LIMIT ?`,
      JSON.stringify([...files]),
      ...params,
      bounded,
    );

    return {
      rows: rows.map((row) => {
        let parsed: Record<string, unknown> = {};
        try {
          const value = JSON.parse(row.row_json as string) as unknown;
          if (typeof value === "object" && value !== null && !Array.isArray(value)) {
            parsed = value as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
        return {
          tableName: row.table_name as string,
          path: row.path as string,
          rowId: row.row_id as string,
          line: row.line_number as number,
          row: parsed,
        };
      }),
      total: groups.reduce((total, group) => total + (group.row_count as number), 0),
      tables: groups.length,
    };
  }

  // ------------------------------------------------------------------ search

  termFrequencies(terms: readonly string[], pathPrefix: string | null): TermFrequencies {
    const documents = this.symbolsUnder(pathPrefix);
    const prefix = prefixClause(pathPrefix);
    const frequencies = new Array<number>(terms.length).fill(0);
    // A term the text index can answer is counted there; the rest share one
    // pass over the symbol rows.
    const scanned: number[] = [];
    const indexed = this.symbolTextServes(pathPrefix);
    terms.forEach((term, position) => {
      if (!indexed || !hasIndexableLength(term)) {
        scanned.push(position);
        return;
      }
      const row = pathPrefix === null
        ? this.get(
          "SELECT count(*) AS total FROM symbol_text WHERE symbol_text MATCH ?",
          symbolTextQuery([term]),
        )
        : this.get(
          `SELECT count(*) AS total
             FROM symbol_text
             JOIN symbols s ON s.id = symbol_text.rowid
             JOIN files f ON f.id = s.file_id
            WHERE symbol_text MATCH ?${prefix.sql}`,
          symbolTextQuery([term]),
          ...prefix.parameters,
        );
      frequencies[position] = (row as Row).total as number;
    });
    for (const batch of batches(scanned, TERM_BATCH)) {
      const columns = batch
        .map((_, index) =>
          `coalesce(sum(instr(s.search_text, ?) > 0 OR instr(f.path_lower, ?) > 0), 0) AS t${index}`,
        )
        .join(", ");
      const row = this.database.prepare(
        `SELECT ${columns} FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE 1 = 1${prefix.sql}`,
      ).get(
        ...batch.flatMap((position) => [terms[position] as string, terms[position] as string]),
        ...prefix.parameters,
      ) as Row;
      batch.forEach((position, index) => {
        frequencies[position] = row[`t${index}`] as number;
      });
    }
    return { documents, frequencies };
  }

  /**
   * A predicate that is true when any needle occurs in the symbol's search
   * text or path. Above the inline limit it matches every row, which keeps the
   * candidate and unmatched streams complementary.
   */
  private needleClause(
    needles: readonly string[],
    pathPrefix: string | null,
  ): { sql: string; parameters: string[] } {
    if (needles.length === 0) return { sql: "0", parameters: [] };
    if (needles.length > MAX_INLINE_NEEDLES) return { sql: "1", parameters: [] };
    if (needles.every(hasIndexableLength) && this.symbolTextServes(pathPrefix)) {
      // The same predicate, answered by the text index instead of every row.
      return {
        sql: "s.id IN (SELECT rowid FROM symbol_text WHERE symbol_text MATCH ?)",
        parameters: [symbolTextQuery(needles)],
      };
    }
    return {
      sql: needles
        .map(() => "instr(s.search_text, ?) > 0 OR instr(f.path_lower, ?) > 0")
        .join(" OR "),
      parameters: needles.flatMap((needle) => [needle, needle]),
    };
  }

  *searchCandidates(
    needles: readonly string[],
    pathPrefix: string | null,
    withInDegree: boolean,
  ): IterableIterator<SymbolSearchCandidate> {
    const matched = this.needleClause(needles, pathPrefix);
    const prefix = prefixClause(pathPrefix);
    const degree = withInDegree
      ? "(SELECT count(*) FROM refs r WHERE r.target_key = s.key)"
      : "0";
    const rows = this.database.prepare(
      `SELECT ${SYMBOL_COLUMNS}, ${degree} AS in_degree
         FROM symbols s ${SYMBOL_JOINS}
        WHERE (${matched.sql})${prefix.sql}`,
    ).iterate(...matched.parameters, ...prefix.parameters) as IterableIterator<Row>;
    for (const row of rows) {
      yield { symbol: symbolFromRow(row), inDegree: row.in_degree as number };
    }
  }

  *unmatchedSymbolIds(
    needles: readonly string[],
    kinds: readonly StructuralSymbolKind[],
    testPath: boolean | null,
    pathPrefix: string | null,
  ): IterableIterator<string> {
    if (kinds.length === 0) return;
    const matched = this.needleClause(needles, pathPrefix);
    const prefix = prefixClause(pathPrefix);
    const test = testPath === null ? "" : " AND f.is_test_path = ?";
    const rows = this.database.prepare(
      `SELECT i.value AS symbol_id
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         JOIN symbol_ids i ON i.id = s.key
        WHERE s.kind IN (${kinds.map(() => "?").join(", ")})
          AND NOT (${matched.sql})${test}${prefix.sql}`,
    ).iterate(
      ...kinds,
      ...matched.parameters,
      ...(testPath === null ? [] : [testPath ? 1 : 0]),
      ...prefix.parameters,
    ) as IterableIterator<Row>;
    for (const row of rows) yield row.symbol_id as string;
  }

  // ------------------------------------------------------------------ writes

  private internSymbolId(value: string, known?: Map<string, number>): number {
    const cached = known?.get(value);
    if (cached !== undefined) return cached;
    const existing = this.get("SELECT id FROM symbol_ids WHERE value = ?", value);
    const key = existing === undefined
      ? this.run("INSERT INTO symbol_ids(value) VALUES (?)", value)
      : existing.id as number;
    known?.set(value, key);
    return key;
  }

  private storedDefinitions(fileId: number): Map<string, string[]> {
    const bases = new Map(this.all(
      `SELECT o.value AS owner, r.target_qualifier AS base FROM refs r JOIN symbol_ids o ON o.id = r.owner_key
       WHERE r.file_id = ? AND r.kind = 'extends' AND r.target_qualifier GLOB 'lua::*'`, fileId,
    ).map((row) => [row.owner as string, row.base as string]));
    return definitionNames(this.all(
      `SELECT s.name AS name, s.kind AS kind, i.value AS id, s.value_type AS value_type
         FROM symbols s JOIN symbol_ids i ON i.id = s.key
        WHERE s.file_id = ?`,
      fileId,
    ).map((row) => ({
      name: row.name as string,
      kind: row.kind as string,
      id: row.id as string,
      valueType: (row.value_type ?? undefined) as string | undefined,
    })), bases);
  }

  luaBaseName(path: string, id: string): string | null {
    const row = this.get(
      `SELECT target_qualifier FROM refs WHERE file_id = (SELECT id FROM files WHERE path = ?)
         AND owner_key = (SELECT id FROM symbol_ids WHERE value = ?) AND kind = 'extends'`, path, id,
    );
    return row ? (row.target_qualifier as string).slice(5) : null;
  }

  private recordPendingNames(names: Iterable<string>): void {
    for (const name of names) {
      this.run("INSERT OR IGNORE INTO pending_names(name) VALUES (?)", name);
    }
  }

  private insertReferences(
    fileId: number,
    path: string,
    references: readonly StructuralReference[],
    keys: Map<string, number>,
  ): void {
    // The names the calls of the file are made through. A change to a
    // declaration of one of them can change where such a call leads.
    const links = new Set<string>();
    references.forEach((reference, ordinal) => {
      if (reference.path !== path) {
        throw new Error(`Reference ${reference.id} does not belong to ${path}.`);
      }
      for (const name of receiverPath(reference)?.names ?? []) links.add(name);
      const prefixed = reference.id.startsWith(reference.ownerSymbolId);
      this.run(
        `INSERT INTO refs(
           file_id, ordinal, ref_id, owner_prefixed, owner_key, kind, target_name,
           target_qualifier, argument_count, line_number, column_number, target_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        fileId,
        ordinal,
        prefixed ? reference.id.slice(reference.ownerSymbolId.length) : reference.id,
        prefixed ? 1 : 0,
        this.internSymbolId(reference.ownerSymbolId, keys),
        reference.kind,
        reference.targetName,
        reference.targetQualifier,
        reference.argumentCount,
        reference.line,
        reference.column,
      );
    });
    for (const name of links) {
      this.run("INSERT INTO ref_links(name, file_id) VALUES (?, ?)", name, fileId);
    }
  }

  batch<T>(write: () => T): T {
    return this.transaction(write);
  }

  private deleteSourceTerms(fileId: number): void {
    if (this.hasSourceTerms()) this.run("DELETE FROM source_terms WHERE rowid = ?", fileId);
  }

  /** Removes the text index rows of a file's symbols, before the symbols go. */
  private deleteSymbolText(fileId: number): void {
    if (!this.hasSymbolText()) return;
    this.run(
      "DELETE FROM symbol_text WHERE rowid IN (SELECT id FROM symbols WHERE file_id = ?)",
      fileId,
    );
  }

  private deleteConfigRows(fileId: number): void {
    if (this.hasConfigRowsFts()) {
      this.run(
        "DELETE FROM config_rows_fts WHERE rowid IN (SELECT id FROM config_rows WHERE file_id = ?)",
        fileId,
      );
    }
    this.run("DELETE FROM config_rows WHERE file_id = ?", fileId);
  }

  touchFile(path: string, sourceSize: number, sourceMtimeMs: number): void {
    this.transaction(() => {
      this.run(
        "UPDATE files SET source_size = ?, source_mtime_ms = ? WHERE path = ?",
        sourceSize,
        sourceMtimeMs,
        path,
      );
    });
  }

  replaceFile(contribution: FileContribution, options: FileWriteOptions): void {
    this.transaction(() => {
      const path = contribution.path;
      const prior = this.fileId(path);
      const before = options.trackDefinitions && prior !== null
        ? this.storedDefinitions(prior)
        : new Map<string, string[]>();
      // Without the term index, or without the terms, the file may hold any.
      const termsIndexed = options.sourceTerms !== undefined && this.hasSourceTerms() ? 1 : 0;
      let fileId: number;
      if (prior === null) {
        fileId = this.run(
          `INSERT INTO files(
             path, path_lower, basename, directory, hash, source_size, source_mtime_ms,
             language, extractor_version, is_test_path, is_document, catalog_epoch,
             symbol_count, reference_count, diagnostic_count, needs_resolution,
             terms_indexed
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          path,
          path.toLowerCase(),
          basename(path),
          posix.dirname(path),
          contribution.hash,
          contribution.sourceSize,
          contribution.sourceMtimeMs,
          contribution.language,
          contribution.extractorVersion,
          isLowerCaseTestPath(path.toLowerCase()) ? 1 : 0,
          options.document ? 1 : 0,
          options.catalogEpoch,
          contribution.symbols.length,
          contribution.references.length,
          contribution.diagnostics.length,
          termsIndexed,
        );
      } else {
        fileId = prior;
        this.deleteSourceTerms(fileId);
        this.deleteSymbolText(fileId);
        this.deleteConfigRows(fileId);
        this.run("DELETE FROM symbols WHERE file_id = ?", fileId);
        this.run("DELETE FROM refs WHERE file_id = ?", fileId);
      this.run("DELETE FROM ref_links WHERE file_id = ?", fileId);
        this.run("DELETE FROM diagnostics WHERE file_id = ?", fileId);
        this.run(
          `UPDATE files SET hash = ?, source_size = ?, source_mtime_ms = ?, language = ?,
                  extractor_version = ?, is_document = ?, catalog_epoch = ?,
                  symbol_count = ?, reference_count = ?, diagnostic_count = ?,
                  resolved_references = 0, unresolved_references = 0,
                  ambiguous_references = 0, unknown_receiver_references = 0,
                  needs_resolution = 1, terms_indexed = ?
            WHERE id = ?`,
          contribution.hash,
          contribution.sourceSize,
          contribution.sourceMtimeMs,
          contribution.language,
          contribution.extractorVersion,
          options.document ? 1 : 0,
          options.catalogEpoch,
          contribution.symbols.length,
          contribution.references.length,
          contribution.diagnostics.length,
          termsIndexed,
          fileId,
        );
      }
      if (termsIndexed === 1 && (options.sourceTerms?.length ?? 0) > 0) {
        this.run(
          "INSERT INTO source_terms(rowid, terms) VALUES (?, ?)",
          fileId,
          (options.sourceTerms ?? []).map(sourceTermToken).join(" "),
        );
      }
      if (termsIndexed === 1 && this.hasSourceWords()) {
        const words = (options.sourceTerms ?? []).filter((term) => SOURCE_WORD_TERM.test(term));
        if (words.length > 0) {
          this.run(
            "INSERT OR IGNORE INTO source_words(word) SELECT value FROM json_each(?)",
            JSON.stringify(words),
          );
        }
      }

      const keys = new Map<string, number>();
      const indexText = this.hasSymbolText();
      const pathLower = path.toLowerCase();
      contribution.symbols.forEach((symbol, ordinal) => {
        if (symbol.path !== path) {
          throw new Error(`Symbol ${symbol.id} does not belong to ${path}.`);
        }
        const symbolRow = this.run(
          `INSERT INTO symbols(
             file_id, ordinal, key, name, qualified_name, qualified_reversed, kind,
             start_line, start_column, end_line, end_column, signature, search_text,
             parent_key, arity_min, arity_max, partial, value_type
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          fileId,
          ordinal,
          this.internSymbolId(symbol.id, keys),
          symbol.name,
          symbol.qualifiedName,
          symbol.kind !== "file" && symbol.qualifiedName.includes(".")
            ? reversed(symbol.qualifiedName)
            : null,
          symbol.kind,
          symbol.span.startLine,
          symbol.span.startColumn,
          symbol.span.endLine,
          symbol.span.endColumn,
          symbol.signature,
          searchText(symbol),
          symbol.parentId === null ? null : this.internSymbolId(symbol.parentId, keys),
          symbol.callArity === null ? null : symbol.callArity.min,
          symbol.callArity === null ? null : symbol.callArity.max,
          symbol.partial ? 1 : 0,
          symbol.valueType ?? null,
        );
        if (indexText) {
          this.run(
            "INSERT INTO symbol_text(rowid, body) VALUES (?, ?)",
            symbolRow,
            symbolTextBody(symbol, pathLower),
          );
        }
      });
      this.insertReferences(fileId, path, contribution.references, keys);
      contribution.diagnostics.forEach((diagnostic, ordinal) => {
        this.run(
          `INSERT INTO diagnostics(file_id, ordinal, code, message, line_number, column_number)
           VALUES (?, ?, ?, ?, ?, ?)`,
          fileId,
          ordinal,
          diagnostic.code,
          diagnostic.message,
          diagnostic.line,
          diagnostic.column,
        );
      });
      if ((contribution.configRows?.length ?? 0) > 0) {
        const useConfigFts = this.hasConfigRowsFts();
        for (const entry of contribution.configRows ?? []) {
          const rowIdNum = this.run(
            `INSERT INTO config_rows(file_id, table_name, table_lower, row_id, line_number, row_json, search_text)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            fileId,
            entry.tableName,
            entry.tableName.toLowerCase(),
            entry.rowId,
            entry.line,
            entry.rowJson,
            entry.searchText,
          );
          if (useConfigFts) {
            this.run(
              "INSERT INTO config_rows_fts(rowid, search_text) VALUES (?, ?)",
              rowIdNum,
              entry.searchText.toLowerCase(),
            );
          }
        }
      }

      if (options.trackDefinitions) {
        const bases = new Map<string, string>();
        for (const r of contribution.references) {
          if (r.kind === "extends" && r.targetQualifier?.startsWith("lua::")) bases.set(r.ownerSymbolId, r.targetQualifier);
        }
        this.recordPendingNames(
          changedDefinitionNames(before, definitionNames(contribution.symbols, bases)),
        );
        if (prior === null) this.setMeta("imports_pending", true);
      }
      this.markPending();
    });
  }

  removeFile(path: string, trackDefinitions: boolean): boolean {
    return this.transaction(() => {
      const fileId = this.fileId(path);
      if (fileId === null) return false;
      if (trackDefinitions) {
        this.recordPendingNames(this.storedDefinitions(fileId).keys());
        this.setMeta("imports_pending", true);
      }
      this.deleteSourceTerms(fileId);
      this.deleteSymbolText(fileId);
      this.deleteConfigRows(fileId);
      this.run("DELETE FROM symbols WHERE file_id = ?", fileId);
      this.run("DELETE FROM refs WHERE file_id = ?", fileId);
      this.run("DELETE FROM ref_links WHERE file_id = ?", fileId);
      this.run("DELETE FROM diagnostics WHERE file_id = ?", fileId);
      this.run("DELETE FROM files WHERE id = ?", fileId);
      this.markPending();
      return true;
    });
  }

  replaceReferences(
    path: string,
    references: readonly StructuralReference[],
    catalogEpoch: number,
  ): void {
    this.transaction(() => {
      const fileId = this.fileId(path);
      if (fileId === null) return;
      this.run("DELETE FROM refs WHERE file_id = ?", fileId);
      this.run("DELETE FROM ref_links WHERE file_id = ?", fileId);
      this.insertReferences(fileId, path, references, new Map());
      this.run(
        `UPDATE files SET reference_count = ?, catalog_epoch = ?,
                resolved_references = 0, unresolved_references = 0,
                ambiguous_references = 0, unknown_receiver_references = 0,
                needs_resolution = 1
          WHERE id = ?`,
        references.length,
        catalogEpoch,
        fileId,
      );
      this.markPending();
    });
  }

  markCatalogEpoch(paths: readonly string[], catalogEpoch: number): void {
    if (paths.length === 0) return;
    this.transaction(() => {
      for (const path of paths) {
        this.run("UPDATE files SET catalog_epoch = ? WHERE path = ?", catalogEpoch, path);
      }
    });
  }

  // ----------------------------------------------------------- cross-layer

  *documentSymbols(): IterableIterator<DocumentSymbols> {
    const documents = this.all("SELECT id, path FROM files WHERE is_document = 1 ORDER BY path");
    for (const document of documents) {
      yield {
        path: document.path as string,
        symbols: this.all(
          "SELECT kind, name, qualified_name FROM symbols WHERE file_id = ? ORDER BY ordinal",
          document.id as number,
        ).map((row) => ({
          kind: row.kind as StructuralSymbolKind,
          name: row.name as string,
          qualifiedName: row.qualified_name as string,
        })),
      };
    }
  }

  documentFingerprint(): string {
    const hash = createHash("sha256");
    const rows = this.statement(
      `SELECT s.kind AS kind, f.path AS path, s.qualified_name AS qualified_name
         FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE f.is_document = 1
        ORDER BY s.kind, f.path, s.qualified_name`,
    ).iterate() as IterableIterator<Row>;
    for (const row of rows) {
      for (const part of [row.kind, row.path, row.qualified_name] as string[]) {
        hash.update(`${part.length}:${part}`);
      }
    }
    return hash.digest("hex");
  }

  catalogState(): CatalogState {
    const fingerprint = this.meta("catalog_fingerprint");
    const epoch = this.meta("catalog_epoch");
    return {
      fingerprint: typeof fingerprint === "string" ? fingerprint : null,
      epoch: typeof epoch === "number" ? epoch : 0,
    };
  }

  advanceCatalog(fingerprint: string): CatalogState {
    return this.transaction(() => {
      const current = this.catalogState();
      if (current.fingerprint === fingerprint) return current;
      // The generation only ever increases, so files stamped by an earlier
      // catalog are always recognized as stale.
      const next = { fingerprint, epoch: current.epoch + 1 };
      this.setMeta("catalog_fingerprint", next.fingerprint);
      this.setMeta("catalog_epoch", next.epoch);
      this.markPending();
      return next;
    });
  }

  staleCatalogPage(catalogEpoch: number, afterPath: string | null, limit: number): string[] {
    return this.all(
      `SELECT path FROM files
        WHERE is_document = 0 AND catalog_epoch <> ? AND path > ?
        ORDER BY path LIMIT ?`,
      catalogEpoch,
      afterPath ?? "",
      limit,
    ).map((row) => row.path as string);
  }

  // -------------------------------------------------------------- resolution

  markAllForResolution(): void {
    this.transaction(() => {
      this.run("UPDATE files SET needs_resolution = 1 WHERE needs_resolution = 0");
      this.markPending();
    });
  }

  markPendingResolutions(): void {
    this.transaction(() => {
      const pending = this.get("SELECT 1 AS found FROM pending_names LIMIT 1") !== undefined;
      const imports = this.meta("imports_pending") === true;
      if (!pending && !imports) return;
      if (pending) {
        this.run(
          `UPDATE files SET needs_resolution = 1
            WHERE needs_resolution = 0 AND id IN (
              SELECT r.file_id FROM pending_names n
               CROSS JOIN refs r ON r.target_name = n.name
            )`,
        );
        this.run(
          `UPDATE files SET needs_resolution = 1
            WHERE needs_resolution = 0 AND id IN (
              SELECT l.file_id FROM pending_names n
               CROSS JOIN ref_links l ON l.name = n.name
            )`,
        );
        this.run("DELETE FROM pending_names");
      }
      if (imports) {
        this.run(
          `UPDATE files SET needs_resolution = 1
            WHERE needs_resolution = 0
              AND id IN (SELECT file_id FROM refs WHERE kind = 'import')`,
        );
        this.setMeta("imports_pending", false);
      }
      this.markPending();
    });
  }

  pendingResolutionPage(limit: number): string[] {
    return this.all(
      "SELECT path FROM files WHERE needs_resolution = 1 ORDER BY id LIMIT ?",
      limit,
    ).map((row) => row.path as string);
  }

  resolutionInput(path: string): ResolutionInput | null {
    return this.snapshot(() => {
      const fileId = this.fileId(path);
      if (fileId === null) return null;
      return {
        symbols: this.symbolRowsOfFile(fileId).map(symbolFromRow),
        references: this.referencesOfFile(fileId, path),
      };
    });
  }

  writeResolution(
    path: string,
    targets: readonly (string | null)[],
    metrics: StructuralResolutionMetrics,
    luaClassDependencies: readonly string[] = [],
  ): boolean {
    return this.transaction(() => {
      const fileId = this.fileId(path);
      if (fileId === null) return false;
      const rows = this.all(
        "SELECT id, target_key FROM refs WHERE file_id = ? ORDER BY ordinal",
        fileId,
      );
      // The file was replaced after its references were read; it stays marked.
      if (rows.length !== targets.length) return false;
      if (path.toLowerCase().endsWith(".lua")) {
        this.run("DELETE FROM ref_links WHERE file_id = ? AND name GLOB 'lua-base:*'", fileId);
        for (const name of luaClassDependencies) {
          this.run("INSERT INTO ref_links(name, file_id) VALUES (?, ?)", luaClassKey(name), fileId);
        }
      }
      const keys = new Map<string, number>();
      rows.forEach((row, index) => {
        const target = targets[index] ?? null;
        const key = target === null ? null : this.internSymbolId(target, keys);
        if (key !== (row.target_key ?? null)) {
          this.run("UPDATE refs SET target_key = ? WHERE id = ?", key, row.id as number);
        }
      });
      this.run(
        `UPDATE files SET resolved_references = ?, unresolved_references = ?,
                ambiguous_references = ?, unknown_receiver_references = ?,
                needs_resolution = 0
          WHERE id = ?`,
        metrics.resolvedReferences,
        metrics.unresolvedReferences,
        metrics.ambiguousReferences,
        metrics.unknownReceiverReferences,
        fileId,
      );
      this.markPending();
      return true;
    });
  }

  symbolLookup(): PrimableSymbolLookup {
    return new SqliteSymbolLookup(this);
  }

  finish(header: StructuralIndexHeaderUpdate): boolean {
    return this.transaction(() => {
      const unresolved =
        this.get("SELECT 1 AS found FROM files WHERE needs_resolution = 1 LIMIT 1") !== undefined ||
        this.get("SELECT 1 AS found FROM pending_names LIMIT 1") !== undefined ||
        this.meta("imports_pending") === true;
      if (unresolved) return false;
      this.setMeta("discovery_mode", header.discoveryMode);
      this.setMeta("repository_revision", header.repositoryRevision);
      this.setMeta("untracked_paths", header.untrackedPaths);
      this.setMeta("extractor_fingerprint", header.extractorFingerprint);
      this.setMeta("source_tree_stamp", header.sourceTreeStamp ?? null);
      this.setMeta("source_policy", header.sourcePolicy ?? null);
      this.setMeta("unlisted_files", header.unlistedFiles ?? {});
      this.setMeta("excluded_files", header.excludedFiles ?? {});
      this.setMeta("excluded_files_truncated", header.excludedFilesTruncated ?? false);
      this.setMeta("totals", this.computeTotals());
      this.setMeta("build_state", "complete");
      return true;
    });
  }

  // ------------------------------------------------- resolver lookup support

  lookupByKeys(
    keys: readonly string[],
    column: "name" | "qualified_name",
  ): Map<string, StructuralSymbol[]> {
    const found = new Map<string, StructuralSymbol[]>();
    for (const batch of batches(keys, KEY_BATCH)) {
      const rows = this.all(
        `SELECT wanted.value AS lookup_key, ${SYMBOL_COLUMNS}
           FROM json_each(?) AS wanted
          CROSS JOIN symbols s ON s.${column} = wanted.value
           JOIN files f ON f.id = s.file_id
           JOIN symbol_ids i ON i.id = s.key
           LEFT JOIN symbol_ids p ON p.id = s.parent_key
          WHERE s.kind <> 'file'`,
        JSON.stringify(batch),
      );
      for (const row of rows) {
        const key = row.lookup_key as string;
        const values = found.get(key) ?? [];
        values.push(symbolFromRow(row));
        found.set(key, values);
      }
    }
    return found;
  }

  lookupBySuffixes(suffixes: readonly string[]): Map<string, StructuralSymbol[]> {
    const found = new Map<string, StructuralSymbol[]>();
    for (const batch of batches(suffixes, KEY_BATCH)) {
      const rows = this.all(
        `SELECT wanted.key AS lookup_position, ${SYMBOL_COLUMNS}
           FROM json_each(?) AS wanted
          CROSS JOIN symbols s
             ON s.qualified_reversed >= wanted.value
            AND s.qualified_reversed < (wanted.value || '/')
           JOIN files f ON f.id = s.file_id
           JOIN symbol_ids i ON i.id = s.key
           LEFT JOIN symbol_ids p ON p.id = s.parent_key`,
        JSON.stringify(batch.map(reversed)),
      );
      for (const row of rows) {
        const suffix = batch[row.lookup_position as number];
        if (suffix === undefined) continue;
        const symbol = symbolFromRow(row);
        if (
          symbol.kind === "file" ||
          (symbol.qualifiedName !== suffix && !symbol.qualifiedName.endsWith(`.${suffix}`))
        ) {
          continue;
        }
        const values = found.get(suffix) ?? [];
        values.push(symbol);
        found.set(suffix, values);
      }
    }
    return found;
  }

  lookupFileSymbol(path: string): StructuralSymbol | undefined {
    const row = this.get(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS}
        WHERE f.path = ? AND s.kind = 'file' ORDER BY s.ordinal LIMIT 1`,
      path,
    );
    return row === undefined ? undefined : symbolFromRow(row);
  }

  lookupHeadings(path: string): StructuralSymbol[] {
    return this.all(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s ${SYMBOL_JOINS}
        WHERE f.path = ? AND s.kind = 'heading' ORDER BY s.ordinal`,
      path,
    ).map(symbolFromRow);
  }

  lookupPathsByBasename(name: string): string[] {
    return this.all("SELECT path FROM files WHERE basename = ? ORDER BY path", name)
      .map((row) => row.path as string);
  }

  // --------------------------------------------------------- materialization

  /**
   * Reads the complete index into memory. Memory grows with the repository;
   * this exists for tests and for callers that ask for the whole index.
   */
  materialize(): StructuralIndex {
    return this.snapshot(() => {
      const header = this.header();
      const contributions: Record<string, FileContribution> = {};
      const resolutionByFile: Record<string, StructuralResolutionMetrics> = {};
      // Reference names are source identifiers, so "__proto__" must stay a plain key.
      const referenceFilesByName = Object.create(null) as Record<string, string[]>;
      const referenceNamesByFile: Record<string, string[]> = {};
      const edges: StructuralEdge[] = [];
      const files = this.all(
        `SELECT path, resolved_references, unresolved_references, ambiguous_references,
                unknown_receiver_references
           FROM files`,
      ).sort((left, right) => (left.path as string).localeCompare(right.path as string));
      for (const file of files) {
        const path = file.path as string;
        const contribution = this.contribution(path);
        if (contribution === null) continue;
        contributions[path] = contribution;
        resolutionByFile[path] = {
          resolvedReferences: file.resolved_references as number,
          unresolvedReferences: file.unresolved_references as number,
          ambiguousReferences: file.ambiguous_references as number,
          unknownReceiverReferences: file.unknown_receiver_references as number,
        };
        const names = new Set<string>();
        for (const reference of contribution.references) {
          names.add(reference.targetName);
          if (reference.kind === "import") names.add("__imports__");
        }
        referenceNamesByFile[path] = [...names].sort();
        for (const name of referenceNamesByFile[path] ?? []) {
          const paths = referenceFilesByName[name] ?? [];
          paths.push(path);
          referenceFilesByName[name] = paths;
        }
        edges.push(...this.edgesFrom([
          ...new Set(contribution.references.map((reference) => reference.ownerSymbolId)),
        ]));
      }
      for (const name of Object.keys(referenceFilesByName)) {
        referenceFilesByName[name] = [...(referenceFilesByName[name] ?? [])].sort();
      }
      const uniqueEdges = new Map(edges.map((edge) => [edge.id, edge]));
      return {
        schemaVersion: STRUCTURAL_SCHEMA_VERSION,
        discoveryMode: header.discoveryMode,
        repositoryRevision: header.repositoryRevision,
        untrackedPaths: header.untrackedPaths,
        contributions,
        edges: [...uniqueEdges.values()].sort((left, right) => left.id.localeCompare(right.id)),
        resolution: Object.values(resolutionByFile).reduce(
          (total, value) => ({
            resolvedReferences: total.resolvedReferences + value.resolvedReferences,
            unresolvedReferences: total.unresolvedReferences + value.unresolvedReferences,
            ambiguousReferences: total.ambiguousReferences + value.ambiguousReferences,
            unknownReceiverReferences:
              total.unknownReceiverReferences + value.unknownReceiverReferences,
          }),
          emptyResolution(),
        ),
        resolutionByFile,
        referenceFilesByName,
        referenceNamesByFile,
        extractorFingerprint: header.extractorFingerprint,
      };
    });
  }
}

function configure(database: SqliteDatabase, writable: boolean): void {
  database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  database.exec(`PRAGMA cache_size = -${PAGE_CACHE_KIBIBYTES}`);
  if (!writable) {
    database.exec("PRAGMA query_only = ON");
    return;
  }
  try {
    // Some file systems cannot provide the shared memory the write-ahead log
    // needs; SQLite then keeps its rollback journal, which is also correct.
    database.exec("PRAGMA journal_mode = WAL");
  } catch {
    // Keep the journal mode SQLite granted.
  }
  database.exec("PRAGMA synchronous = NORMAL");
}

function pragmaNumber(database: SqliteDatabase, name: string): number {
  const row = database.prepare(`PRAGMA ${name}`).get() as Row | undefined;
  return (row?.[name] ?? 0) as number;
}

function isCurrentSchema(database: SqliteDatabase): boolean {
  return pragmaNumber(database, "application_id") === APPLICATION_ID &&
    pragmaNumber(database, "user_version") === STRUCTURAL_SCHEMA_VERSION;
}

function isUnreadable(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
}

/**
 * True when the index failed to open because its folder cannot be written,
 * as in a read-only sandbox: SQLite cannot create the files of the
 * write-ahead log beside it. Windows reports that as SQLITE_CANTOPEN, Linux
 * as SQLITE_READONLY.
 */
function isUnwritableFolder(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return code === SQLITE_CANTOPEN || code === SQLITE_READONLY;
}

function removeDatabaseFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

/** Empties a database of another version and creates the current schema. */
function initialize(database: SqliteDatabase): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    if (!isCurrentSchema(database)) {
      const objects = database.prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
      ).all() as Row[];
      const drop = (kind: string, name: string): void => {
        database.exec(`DROP ${kind.toUpperCase()} IF EXISTS "${name.replace(/"/g, '""')}"`);
      };
      // A virtual table owns the tables that hold its data; dropping it first
      // removes them with it.
      for (const object of objects) {
        if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(String(object.sql ?? ""))) {
          drop("table", object.name as string);
        }
      }
      for (const kind of ["trigger", "view", "table"]) {
        for (const object of objects) {
          if (object.type === kind) drop(kind, object.name as string);
        }
      }
      database.exec(SCHEMA);
      for (const optional of [
        SYMBOL_TEXT_SCHEMA,
        SOURCE_TERMS_SCHEMA,
        SOURCE_WORDS_SCHEMA,
        CONFIG_ROWS_FTS_SCHEMA,
      ]) {
        try {
          database.exec(optional);
        } catch {
          // This SQLite build has no full-text module. Search then reads
          // every symbol row and every file, as it did before these indexes.
        }
      }
      database.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      database.exec(`PRAGMA user_version = ${STRUCTURAL_SCHEMA_VERSION}`);
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may already be closed by the failed statement.
    }
    throw error;
  }
}

export interface StoredStructuralIndexInfo {
  exists: boolean;
  schemaVersion: number | null;
  matchesCurrent: boolean;
}

/**
 * Inspects the on-disk structural index strictly read-only (no WAL creation,
 * no schema initialization) so `--no-refresh` callers can distinguish a
 * schema mismatch from an absent index without mutating disk.
 */
export function inspectStructuralStore(root: string): StoredStructuralIndexInfo {
  const path = projectLayout(root).structuralIndexFile;
  if (!existsSync(path)) {
    return { exists: false, schemaVersion: null, matchesCurrent: false };
  }
  let database: SqliteDatabase | null = null;
  try {
    database = openStoredSqliteDatabase(path);
    const appId = pragmaNumber(database, "application_id");
    const version = pragmaNumber(database, "user_version");
    return {
      exists: true,
      schemaVersion: version,
      matchesCurrent: appId === APPLICATION_ID && version === STRUCTURAL_SCHEMA_VERSION,
    };
  } catch {
    return { exists: true, schemaVersion: null, matchesCurrent: false };
  } finally {
    try {
      database?.close();
    } catch {
      // Nothing more can be released.
    }
  }
}

/**
 * Opens the index for reading. Returns null when no index of the current
 * schema version exists; the caller builds one.
 */
export function openStructuralStore(root: string): SqliteStructuralStore | null {
  const path = projectLayout(root).structuralIndexFile;
  if (!existsSync(path)) return null;
  let database: SqliteDatabase | null = null;
  try {
    database = openSqliteDatabase(path);
    configure(database, false);
    if (isCurrentSchema(database)) return new SqliteStructuralStore(database);
    database.close();
    return null;
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Nothing more can be released.
    }
    if (isUnreadable(error)) return null;
    if (isUnwritableFolder(error)) {
      const stored = openStoredStructuralStore(path);
      if (stored !== null) return stored;
    }
    throw error;
  }
}

/**
 * Opens the index as it is stored, for a reader that cannot write its folder.
 * Returns null when that fails too, or when the index is of another schema.
 */
function openStoredStructuralStore(path: string): SqliteStructuralStore | null {
  let database: SqliteDatabase | null = null;
  try {
    database = openStoredSqliteDatabase(path);
    configure(database, false);
    if (isCurrentSchema(database)) return new SqliteStructuralStore(database, true);
  } catch {
    // The caller reports the error of the ordinary open.
  }
  try {
    database?.close();
  } catch {
    // Nothing more can be released.
  }
  return null;
}

/**
 * Opens the index for a build, creating it when it is missing. A database of
 * another schema version is emptied in place, an unreadable file is deleted,
 * and the index files of earlier formats are removed.
 */
export function createStructuralStore(root: string): SqliteStructuralStore {
  const layout = projectLayout(root);
  const path = layout.structuralIndexFile;
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    let database: SqliteDatabase | null = null;
    try {
      database = openSqliteDatabase(path);
      configure(database, true);
      if (!isCurrentSchema(database)) {
        initialize(database);
        for (const legacy of layout.legacyStructuralIndexFiles) rmSync(legacy, { force: true });
      }
      return new SqliteStructuralStore(database);
    } catch (error) {
      try {
        database?.close();
      } catch {
        // Nothing more can be released.
      }
      if (isUnwritableFolder(error)) {
        throw new Error(
          `The structural index cannot be written in ${dirname(path)}, as in a read-only sandbox. ` +
            "Build or refresh it where that folder can be written, with `strellis structure`.",
          { cause: error },
        );
      }
      if (attempt > 0 || !isUnreadable(error)) throw error;
      removeDatabaseFiles(path);
    }
  }
}

/** Deletes the index so the next build starts from an empty database. */
export function discardStructuralStore(root: string): void {
  removeDatabaseFiles(projectLayout(root).structuralIndexFile);
}

export function isUnreadableStructuralStore(error: unknown): boolean {
  return isUnreadable(error);
}
