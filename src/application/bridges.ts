import type {
  StructuralBuildMetrics,
  StructuralReference,
  StructuralReferenceKind,
} from "../domain/structural.js";
import { withStructuralIndex } from "./structure.js";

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

export interface StructuralBridgesResult {
  kinds: StructuralReferenceKind[];
  targetFilter: string | null;
  entries: StructuralBridgeEntry[];
  build: StructuralBuildMetrics;
}

export interface QueryBridgesOptions {
  kinds?: readonly StructuralReferenceKind[] | undefined;
  target?: string | null | undefined;
  limit?: number | undefined;
  refresh?: boolean | undefined;
  repairStale?: boolean | undefined;
}

/**
 * Lists cross-language and cross-repository bridge references (`hotfixes`,
 * `sends_proto`, `handles_proto`, `reads_config`) directly through the
 * indexed `refs(kind, target_name)` SQLite index.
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
  return withStructuralIndex(
    root,
    { refresh: options.refresh === true, repairStale: options.repairStale !== false },
    async (reader, build) => {
      const entries = reader.snapshot(() => {
        const refs: StructuralReference[] = reader.referencesByKind(kinds, targetFilter, limit);
        const ownerSymbols = reader.symbolsById(refs.map((ref) => ref.ownerSymbolId));
        return refs.map((ref): StructuralBridgeEntry => ({
          kind: ref.kind,
          path: ref.path,
          ownerSymbolId: ref.ownerSymbolId,
          ownerName: ownerSymbols.get(ref.ownerSymbolId)?.qualifiedName ?? ref.ownerSymbolId,
          targetName: ref.targetName,
          targetQualifier: ref.targetQualifier,
          line: ref.line,
        }));
      });
      return { kinds, targetFilter, entries, build };
    },
  );
}
