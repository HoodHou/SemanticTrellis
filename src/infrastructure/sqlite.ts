import type { DatabaseSync, StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export type SqliteDatabase = DatabaseSync;
export type SqliteStatement = StatementSync;
export type SqliteValue = string | number | bigint | null | Uint8Array;

type SqliteConstructor = new (path: string | URL, options?: { readOnly?: boolean }) => DatabaseSync;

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

/**
 * Opens a database to read it as it is stored, where its folder cannot be
 * written, as in the read-only sandbox of an agent host.
 *
 * A database in write-ahead-log mode cannot be read there otherwise: SQLite
 * creates a shared-memory file beside it for every reader, and opening fails
 * when it cannot. `immutable` tells SQLite that nothing changes the file while
 * it is open, so it takes no lock and creates no file. A write that another
 * process makes meanwhile is not seen, and a write it makes to the file itself
 * can be read half done.
 *
 * Node.js reads a database from a URL from 22.15 on; before that this throws.
 */
export function openStoredSqliteDatabase(path: string): SqliteDatabase {
  const Database = sqliteConstructor();
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  return new Database(url, { readOnly: true });
}

/** The primary SQLite result code of an error thrown by the driver, if any. */
export function sqliteErrorCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === "number" ? code & 0xff : null;
}

export const SQLITE_CANTOPEN = 14;
export const SQLITE_READONLY = 8;
export const SQLITE_CORRUPT = 11;
export const SQLITE_NOTADB = 26;
