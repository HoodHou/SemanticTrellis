import { configTableKey } from "../domain/config-tables.js";
import type { StructuralBuildMetrics, StructuralReferenceKind } from "../domain/structural.js";
import type { ReferencePage, StructuralIndexReader } from "../ports/structural-index.js";
import { withStructuralIndex } from "./structure.js";
import { tableTypes, type TableTypes } from "./table-types.js";

export const BRIDGE_REFERENCE_KINDS: readonly StructuralReferenceKind[] = [
  "hotfixes",
  "sends_proto",
  "handles_proto",
  "reads_config",
];

export interface StructuralBridgeEntry {
  kind: StructuralReferenceKind;
  path: string;
  ownerSymbolId: string;
  ownerName: string;
  targetName: string;
  targetQualifier: string | null;
  line: number;
}

export interface StructuralBridgesResult extends TableTypes {
  kinds: StructuralReferenceKind[];
  targetFilter: string | null;
  /** How many entries were passed over before the first one listed. */
  offset: number;
  /** How many entries come after the last one listed; `offset` goes on there. */
  omittedEntries: number;
  entries: StructuralBridgeEntry[];
  build: StructuralBuildMetrics;
}

export interface QueryBridgesOptions {
  kinds?: readonly StructuralReferenceKind[] | undefined;
  target?: string | null | undefined;
  limit?: number | undefined;
  /** Passes over this many entries, to list what an earlier call left out. */
  offset?: number | undefined;
  refresh?: boolean | undefined;
  repairStale?: boolean | undefined;
}

/**
 * Lists cross-language and cross-repository bridge references (`hotfixes`,
 * `sends_proto`, `handles_proto`, `reads_config`) directly through the
 * indexed `refs(kind, target_name)` SQLite index, and says how many it left
 * out. Where nothing has the name that reads of a table were asked for by,
 * the answer holds the classes that do.
 */
export async function queryStructuralBridges(
  root: string,
  options: QueryBridgesOptions = {},
): Promise<StructuralBridgesResult> {
  const kinds = options.kinds && options.kinds.length > 0
    ? [...new Set(options.kinds)]
    : [...BRIDGE_REFERENCE_KINDS];
  const targetFilter = options.target?.trim() || null;
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  return withStructuralIndex(
    root,
    { refresh: options.refresh === true, repairStale: options.repairStale !== false },
    async (reader, build) => {
      const { entries, total } = reader.snapshot(() => {
        const page = bridgesTo(reader, kinds, targetFilter, limit, offset);
        const ownerSymbols = reader.symbolsById(page.references.map((ref) => ref.ownerSymbolId));
        const listed = page.references.map((ref): StructuralBridgeEntry => ({
          kind: ref.kind,
          path: ref.path,
          ownerSymbolId: ref.ownerSymbolId,
          ownerName: ownerSymbols.get(ref.ownerSymbolId)?.qualifiedName ?? ref.ownerSymbolId,
          targetName: ref.targetName,
          targetQualifier: ref.targetQualifier,
          line: ref.line,
        }));
        return { entries: listed, total: page.total };
      });
      const types = total === 0 && targetFilter !== null && kinds.includes("reads_config")
        ? await tableTypes(root, reader, targetFilter)
        : {};
      return {
        kinds,
        targetFilter,
        offset: Math.min(offset, total),
        omittedEntries: Math.max(0, total - offset - entries.length),
        entries,
        ...types,
        build,
      };
    },
  );
}

/**
 * The references that a target text finds. A table can be asked for by more
 * than its name, as in `shop_item.prices` for one sheet of a workbook. Where
 * the text as a whole finds nothing, the reads of a table that a part of it
 * names are returned.
 */
function bridgesTo(
  reader: StructuralIndexReader,
  kinds: readonly StructuralReferenceKind[],
  text: string | null,
  limit: number,
  offset: number,
): ReferencePage {
  const whole = reader.referencesByKind(kinds, { text }, limit, offset);
  if (whole.total > 0 || text === null || !text.includes(".") || !kinds.includes("reads_config")) {
    return whole;
  }
  const tables = text.split(".").map(configTableKey).filter(Boolean);
  return reader.referencesByKind(kinds, { tables }, limit, offset);
}
