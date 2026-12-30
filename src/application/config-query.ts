import type {
  ConfigRowMatch,
  ConfigTableSummary,
  StructuralBuildMetrics,
} from "../domain/structural.js";
import type { ConfigRowPage } from "../ports/structural-index.js";
import { tableKeysOf } from "../structural/name-uses.js";
import { writtenTarget } from "../structural/resolver.js";
import { withStructuralIndex } from "./structure.js";
import { tableTypes, type TableTypes } from "./table-types.js";

/** Tables and code readers that one answer lists. */
const TABLES_LISTED = 100;
const READERS_LISTED = 50;

export interface QueryConfigOptions {
  table?: string | undefined;
  rowId?: string | undefined;
  query?: string | undefined;
  limit?: number | undefined;
  refresh?: boolean | undefined;
  repairStale?: boolean | undefined;
}

export interface ConfigCodeReader {
  path: string;
  ownerSymbolId: string;
  ownerName: string;
  line: number;
  /** What the code writes to read the table, which often says what of it: `Config.ShopItem.prices`. */
  reads: string;
}

export interface ProjectConfigQueryResult extends TableTypes {
  table: string | null;
  rowId: string | null;
  query: string | null;
  /** What matches and is not listed: tables, rows, and places that read a table. */
  omittedTables: number;
  omittedRows: number;
  omittedCodeReaders: number;
  /**
   * The tables of the rows that a search by id or text lists. Without such a
   * search, and when it finds no row of a table that was named, the tables
   * whose name matches.
   */
  tables: ConfigTableSummary[];
  rows: ConfigRowMatch[];
  codeReaders: ConfigCodeReader[];
  build: StructuralBuildMetrics;
}

/**
 * Queries configuration table schemas, cross-table foreign keys, data rows
 * (by table name, exact row ID, or Chinese/English full-text search), and code
 * sites that read the matched tables, and says how much of each it left out.
 * Where no code reads a named table, the answer holds the classes that carry
 * its name.
 */
export async function queryProjectConfig(
  root: string,
  options: QueryConfigOptions = {},
): Promise<ProjectConfigQueryResult> {
  const table = options.table?.trim() || null;
  const rowId = options.rowId?.trim() || null;
  const query = options.query?.trim() || null;
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)));

  return withStructuralIndex(
    root,
    { refresh: options.refresh === true, repairStale: options.repairStale !== false },
    async (reader, build) => {
      const found = reader.snapshot(() => {
        const searched = rowId !== null || query !== null;
        const matched: ConfigRowPage = searched || table !== null
          ? reader.queryConfigRows({
            table: table ?? undefined,
            rowId: rowId ?? undefined,
            query: query ?? undefined,
            limit,
          })
          : { rows: [], total: 0, tables: 0 };
        // A search lists the tables of its rows and no others. One that finds
        // nothing in a named table still says what that table holds.
        const named = !searched || (table !== null && matched.total === 0)
          ? reader.configTables(table, TABLES_LISTED)
          : null;
        const tables = named?.tables ?? reader.configTablesOf(matched.rows);
        const read = table === null
          ? { references: [], total: 0 }
          : reader.referencesByKind(
            ["reads_config"],
            { text: table, tables: tables.flatMap(tableKeysOf) },
            READERS_LISTED,
          );
        const owners = reader.symbolsById(read.references.map((ref) => ref.ownerSymbolId));
        return {
          omittedTables: (named?.total ?? matched.tables) - tables.length,
          omittedRows: matched.total - matched.rows.length,
          omittedCodeReaders: read.total - read.references.length,
          tables,
          rows: matched.rows,
          codeReaders: read.references.map((ref): ConfigCodeReader => ({
            path: ref.path,
            ownerSymbolId: ref.ownerSymbolId,
            ownerName: owners.get(ref.ownerSymbolId)?.qualifiedName ?? ref.ownerSymbolId,
            line: ref.line,
            reads: writtenTarget(ref),
          })),
        };
      });
      const types = table !== null && found.codeReaders.length === 0
        ? await tableTypes(root, reader, table)
        : {};
      return { table, rowId, query, ...found, ...types, build };
    },
  );
}
