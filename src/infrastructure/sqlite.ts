import type { DatabaseSync, StatementSync } from "node:sqlite";

export type SqliteDatabase = DatabaseSync;
export type SqliteStatement = StatementSync;
export type SqliteValue = string | number | bigint | null | Uint8Array;

type SqliteConstructor = new (path: string) => DatabaseSync;

interface SqliteModule {
  // Node.js 26 names the class Database and keeps DatabaseSync as an alias.
  Database?: SqliteConstructor;
  DatabaseSync?: SqliteConstructor;
}

let constructor: SqliteConstructor | null = null;

function isSqliteExperimentalWarning(warning: unknown, options: unknown): boolean {
  const type = typeof options === "string"
    ? options
    : typeof options === "object" && options !== null
      ? (options as { type?: unknown }).type
      : warning instanceof Error
        ? warning.name
        : undefined;
  const message = warning instanceof Error ? warning.message : String(warning);
  return type === "ExperimentalWarning" && message.startsWith("SQLite");
}

/**
 * Loads the built-in SQLite module.
 *
 * This is the only place that touches `node:sqlite`. Where the module is still
 * experimental its first load prints one ExperimentalWarning; that single
 * warning is dropped during the synchronous load and every other warning is
 * passed through unchanged.
 */
function sqliteConstructor(): SqliteConstructor {
  if (constructor !== null) return constructor;
  const emitWarning = process.emitWarning;
  let loaded: SqliteModule | undefined;
  process.emitWarning = function filteredEmitWarning(
    this: NodeJS.Process,
    warning: string | Error,
    ...rest: unknown[]
  ): void {
    if (isSqliteExperimentalWarning(warning, rest[0])) return;
    (emitWarning as (...values: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    loaded = process.getBuiltinModule("node:sqlite") as SqliteModule | undefined;
  } catch {
    loaded = undefined;
  } finally {
    process.emitWarning = emitWarning;
  }
  const selected = loaded?.Database ?? loaded?.DatabaseSync;
  if (selected === undefined) {
    throw new Error(
      "SemanticTrellis needs the built-in node:sqlite module, which requires " +
        `Node.js 22.13 or later. This process runs Node.js ${process.versions.node}.`,
    );
  }
  constructor = selected;
  return selected;
}

export function openSqliteDatabase(path: string): SqliteDatabase {
  const Database = sqliteConstructor();
  return new Database(path);
}

/** The primary SQLite result code of an error thrown by the driver, if any. */
export function sqliteErrorCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === "number" ? code & 0xff : null;
}

export const SQLITE_CORRUPT = 11;
export const SQLITE_NOTADB = 26;
