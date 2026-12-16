import type {
  ConfigRowMatch,
  ConfigTableSummary,
  StructuralBuildMetrics,
} from "../domain/structural.js";
import { withStructuralIndex } from "./structure.js";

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
}

export interface ProjectConfigQueryResult {
  table: string | null;
  rowId: string | null;
  query: string | null;
  tables: ConfigTableSummary[];
  rows: ConfigRowMatch[];
  codeReaders: ConfigCodeReader[];
  build: StructuralBuildMetrics;
}

/**
 * Queries configuration table schemas, cross-table foreign keys, data rows
 * (by table name, exact row ID, or Chinese/English full-text search), and code
 * sites that read the matched tables.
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
      const { tables, rows, codeReaders } = reader.snapshot(() => {
        const matchedTables = reader.configTables(table, 100);
        const shouldQueryRows = rowId !== null || query !== null || table !== null;
        const matchedRows = shouldQueryRows
          ? reader.queryConfigRows({
            table: table ?? undefined,
            rowId: rowId ?? undefined,
            query: query ?? undefined,
            limit,
          })
          : [];
        const readerRefs = table !== null
          ? reader.referencesByKind(["reads_config"], table, 50)
          : [];
        const owners = reader.symbolsById(readerRefs.map((r) => r.ownerSymbolId));
        const readers: ConfigCodeReader[] = readerRefs.map((ref) => ({
          path: ref.path,
          ownerSymbolId: ref.ownerSymbolId,
          ownerName: owners.get(ref.ownerSymbolId)?.qualifiedName ?? ref.ownerSymbolId,
          line: ref.line,
        }));
        return { tables: matchedTables, rows: matchedRows, codeReaders: readers };
      });
      return {
        table,
        rowId,
        query,
        tables,
        rows,
        codeReaders,
        build,
      };
    },
  );
}
