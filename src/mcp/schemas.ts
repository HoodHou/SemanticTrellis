import * as z from "zod/v4";
import type { GraphPatch } from "../domain/model.js";
import {
  STRUCTURAL_REFERENCE_KINDS,
  STRUCTURAL_SYMBOL_KINDS,
  traceDirectionOf,
} from "../domain/structural.js";

/**
 * A direction as a tool takes it, `both` when none is given. The declared
 * values are the three names; a word that plainly means one of them, such as
 * `out` or `callers`, is read as that one instead of being refused.
 */
export const directionInputSchema = z.preprocess(
  (value) => typeof value === "string" ? traceDirectionOf(value) ?? value : value,
  z.enum(["incoming", "outgoing", "both"]).default("both"),
);

export const sourceReferenceSchema = z.object({
  path: z.string().min(1).describe("Repository-relative source path."),
  role: z.enum(["primary", "supporting"]),
});

export const semanticNodeSchema = z.object({
  id: z.string().min(1).describe("Stable semantic node ID."),
  name: z.string().min(1),
  kind: z.enum([
    "system",
    "subsystem",
    "component",
    "concept",
    "invariant",
    "file",
    "external",
  ]),
  summary: z.string(),
  sources: z.array(sourceReferenceSchema),
  tags: z.array(z.string()),
  status: z.enum(["proposed", "approved", "deprecated"]),
  locked: z.boolean(),
  aliases: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
});

export const semanticEdgeSchema = z.object({
  id: z.string().min(1).describe("Stable semantic edge ID."),
  from: z.string().min(1),
  to: z.string().min(1),
  relation: z.enum([
    "contains",
    "depends-on",
    "calls",
    "produces",
    "consumes",
    "implements",
    "extends",
    "configures",
    "validates",
    "documents",
    "related-to",
  ]),
  description: z.string(),
  status: z.enum(["proposed", "approved", "deprecated"]),
});

const patchOperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("upsert-node"),
    node: semanticNodeSchema,
    overrideLocked: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("remove-node"),
    nodeId: z.string().min(1),
    overrideLocked: z.boolean().optional(),
  }),
  z.object({ op: z.literal("upsert-edge"), edge: semanticEdgeSchema }),
  z.object({ op: z.literal("remove-edge"), edgeId: z.string().min(1) }),
  z.object({ op: z.literal("mark-reviewed"), paths: z.array(z.string().min(1)).min(1) }),
]);

export const graphPatchSchema = z.object({
  schemaVersion: z.literal(1),
  operations: z.array(patchOperationSchema).min(1),
});

export function asGraphPatch(value: z.infer<typeof graphPatchSchema>): GraphPatch {
  return value;
}

/** The files that only the project configuration keeps out of the index. */
const leftOutFilesShape = {
  /** By extension: those of a type that `source.extensions` does not list. */
  unlistedFiles: z.record(z.string(), z.number().int().positive()).optional(),
  /** By directory: those below one that `source.excludeDirectories` leaves out by its name. */
  excludedFiles: z.record(z.string(), z.number().int().positive()).optional(),
  excludedFilesTruncated: z.literal(true).optional(),
};

export const statusOutputSchema = z.object({
  projectId: z.string(),
  bootstrapped: z.boolean(),
  aiBootstrapped: z.boolean(),
  aiBootstrapStage: z.enum([
    "summarize-chunks",
    "summarize-files",
    "ready-for-curation",
    "complete",
  ]).nullable(),
  files: z.number().int().nonnegative(),
  nodes: z.number().int().nonnegative(),
  edges: z.number().int().nonnegative(),
  pendingReviews: z.number().int().nonnegative(),
  ...leftOutFilesShape,
});

export const graphOutputSchema = z.object({
  projectId: z.string(),
  focusNodeId: z.string().nullable(),
  depth: z.number().int().nonnegative(),
  direction: z.enum(["both", "incoming", "outgoing"]),
  nodes: z.array(semanticNodeSchema),
  edges: z.array(semanticEdgeSchema),
});

export const searchOutputSchema = z.object({
  query: z.string(),
  hits: z.array(
    z.object({
      node: semanticNodeSchema,
      score: z.number(),
      matchedFields: z.array(z.string()),
    }),
  ),
});

export const reviewItemSchema = z.object({
  id: z.string(),
  path: z.string(),
  changeKind: z.enum(["added", "changed", "removed"]),
  reason: z.enum([
    "initial-classification",
    "source-added",
    "source-changed",
    "source-removed",
  ]),
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
  relatedNodeIds: z.array(z.string()),
  structuralDelta: z.object({
    nature: z.enum([
      "implementation-only",
      "symbol-signature-changed",
      "cross-node-reference-changed",
      "file-moved",
      "source-added",
      "source-removed",
    ]),
    movedFrom: z.string().nullable(),
    movedTo: z.string().nullable(),
    symbolChanges: z.array(z.object({
      change: z.enum(["added", "removed", "signature-changed"]),
      name: z.string(),
      qualifiedName: z.string(),
      kind: z.string(),
      beforeSignature: z.string().nullable(),
      afterSignature: z.string().nullable(),
    })),
    referenceChanges: z.array(z.object({
      change: z.enum(["added", "removed"]),
      kind: z.string(),
      ownerQualifiedName: z.string(),
      targetName: z.string(),
      targetPath: z.string().nullable(),
    })),
  }).nullable(),
});

export const reviewContextOutputSchema = z.object({
  total: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  unclassified: z.number().int().nonnegative(),
  items: z.array(reviewItemSchema.extend({
    affectedNodes: z.array(z.object({
      id: z.string(),
      name: z.string(),
      kind: semanticNodeSchema.shape.kind,
      summary: z.string(),
    })),
  })),
  candidatePatch: graphPatchSchema.nullable(),
  draftPatch: graphPatchSchema.nullable(),
});

export const reviewQueueOutputSchema = z.object({
  total: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  items: z.array(reviewItemSchema),
});

export const auditIssueSchema = z.object({
  severity: z.enum(["error", "warning", "info"]),
  code: z.string(),
  message: z.string(),
  subject: z.string(),
});

export const auditOutputSchema = z.object({
  projectId: z.string(),
  errors: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  information: z.number().int().nonnegative(),
  issues: z.array(auditIssueSchema),
});

export const syncOutputSchema = z.object({
  files: z.number().int().nonnegative(),
  changes: z.number().int().nonnegative(),
  byKind: z.object({
    added: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
  }),
  pendingReviews: z.number().int().nonnegative(),
  fullAuditRecommended: z.boolean(),
});

export const validationOutputSchema = z.object({
  validationToken: z.string().length(64),
  currentGraphDigest: z.string().length(64),
  proposedGraphDigest: z.string().length(64),
  nodes: z.number().int().nonnegative(),
  edges: z.number().int().nonnegative(),
  reviewedPaths: z.array(z.string()),
  warnings: z.number().int().nonnegative(),
  information: z.number().int().nonnegative(),
  reviewStateDigest: z.string().length(64),
});

export const applyOutputSchema = z.object({
  nodes: z.number().int().nonnegative(),
  edges: z.number().int().nonnegative(),
  reviewedPaths: z.number().int().nonnegative(),
  pendingReviews: z.number().int().nonnegative(),
});

// The read tools return the compact views of `compact.ts`: each fact once.

/** First and last line. */
const lineRangeSchema = z.array(z.number().int().positive()).length(2);

/** A symbol id is `<path>#<kind>:<qualified name>`, so those are not repeated. */
export const compactSymbolSchema = z.object({
  id: z.string(),
  lines: lineRangeSchema,
  signature: z.string().optional(),
  partial: z.literal(true).optional(),
});

export const compactFileSymbolSchema = z.object({
  kind: z.enum(STRUCTURAL_SYMBOL_KINDS),
  name: z.string(),
  lines: lineRangeSchema,
  signature: z.string().optional(),
  id: z.string().optional(),
  partial: z.literal(true).optional(),
});

const sourceSnippetSchema = z.object({
  lines: lineRangeSchema,
  text: z.string(),
  truncated: z.literal(true).optional(),
});

/**
 * A symbol of a trace, said once: with its source, and with the listed
 * symbols that reference it, by kind of reference and by qualified name.
 */
export const compactTraceSymbolSchema = compactSymbolSchema.extend({
  focus: z.literal(true).optional(),
  // Each as `<symbol>:<line>`, the line of the reference in that symbol.
  referencedBy: z.partialRecord(
    z.enum(STRUCTURAL_REFERENCE_KINDS),
    z.array(z.string()),
  ).optional(),
  // The members that listed calls of the symbol are made through.
  through: z.array(compactSymbolSchema).optional(),
  omittedThrough: z.number().int().positive().optional(),
  // `lines` is given only when the text is not the whole symbol.
  source: sourceSnippetSchema.partial({ lines: true }).extend({
    directives: z.array(z.object({ line: z.number().int().positive(), text: z.string() })).optional(),
    assignments: z.array(z.object({
      line: z.number().int().positive(),
      text: z.string(),
    })).optional(),
  }).optional(),
});

export const compactSourceSchema = sourceSnippetSchema.extend({
  symbol: z.string(),
});

/** Present only when a read had to refresh the index before it answered. */
export const compactRefreshSchema = z.object({
  parsedFiles: z.number().int().nonnegative(),
  removedFiles: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
});

export const structuralBuildMetricsSchema = z.object({
  discoveryMode: z.enum(["git", "filesystem"]),
  filesDiscovered: z.number().int().nonnegative(),
  filesSupported: z.number().int().nonnegative(),
  parsedFiles: z.number().int().nonnegative(),
  reusedFiles: z.number().int().nonnegative(),
  removedFiles: z.number().int().nonnegative(),
  resolvedFiles: z.number().int().nonnegative(),
  symbols: z.number().int().nonnegative(),
  references: z.number().int().nonnegative(),
  diagnostics: z.number().int().nonnegative(),
  diagnosticFiles: z.number().int().nonnegative(),
  edges: z.number().int().nonnegative(),
  resolvedReferences: z.number().int().nonnegative(),
  unresolvedReferences: z.number().int().nonnegative(),
  ambiguousReferences: z.number().int().nonnegative(),
  unknownReceiverReferences: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  ...leftOutFilesShape,
});

/** Given when the index was read as it is stored, because its folder cannot be written. */
const readOnlyIndexSchema = z.literal(true).optional();

/**
 * Given when a read needed the text of files that are no longer as they were
 * indexed: their paths, and how many more there are than are listed.
 */
const staleFilesShape = {
  staleFiles: z.array(z.string()).optional(),
  omittedStaleFiles: z.number().int().positive().optional(),
};

export const structuralGrepOutputSchema = z.object({
  pattern: z.string(),
  filesSearched: z.number().int().nonnegative(),
  totalHits: z.number().int().nonnegative(),
  truncatedHits: z.number().int().nonnegative(),
  symbolAttributionRate: z.number().min(0).max(1),
  curatedAttributionRate: z.number().min(0).max(1),
  queryDurationMs: z.number().nonnegative(),
  readOnlyIndex: readOnlyIndexSchema,
  ...staleFilesShape,
  unindexedTruncated: z.literal(true).optional(),
  ...leftOutFilesShape,
  groups: z.array(
    z.object({
      symbol: z.string(),
      inDegree: z.number().int().nonnegative(),
      callables: z.array(z.string()).optional(),
      curatedNodeIds: z.array(z.string()).optional(),
      // Given only when hits were cut; otherwise the group has `hits.length`.
      totalHits: z.number().int().nonnegative().optional(),
      truncatedHits: z.number().int().nonnegative().optional(),
      source: sourceSnippetSchema.optional(),
      hits: z.array(z.object({
        line: z.number().int().positive(),
        text: z.string(),
        // Set when the line is longer and `text` is the part around the match.
        truncated: z.literal(true).optional(),
        context: sourceSnippetSchema.optional(),
      })),
    }),
  ),
});

const compactCuratedSchema = z.object({
  nodes: z.array(z.object({
    id: z.string(),
    name: z.string(),
    kind: z.string(),
    locked: z.literal(true).optional(),
  })).optional(),
  invariants: z.array(z.object({
    id: z.string(),
    name: z.string(),
    summary: z.string(),
  })).optional(),
  skills: z.array(z.string()).optional(),
});

export const fileSymbolsOutputSchema = z.object({
  path: z.string(),
  // Set when the outline was cut: the symbols after the listed ones, counted
  // and by kind, and the `offset` that lists them.
  omittedSymbols: z.number().int().positive().optional(),
  omittedKinds: z.record(z.string(), z.number().int().positive()).optional(),
  nextOffset: z.number().int().positive().optional(),
  symbols: z.array(compactFileSymbolSchema),
  sourceContexts: z.array(compactSourceSchema),
  ...staleFilesShape,
  curated: compactCuratedSchema.optional(),
  refreshed: compactRefreshSchema.optional(),
  readOnlyIndex: readOnlyIndexSchema,
});

const searchedPatternSchema = z.object({
  pattern: z.string(),
  total: z.number().int().nonnegative(),
});

/** Lines of text that name a symbol; they are not edges. */
const traceMentionsSchema = searchedPatternSchema.extend({
  groups: z.array(z.object({
    symbol: z.string(),
    totalHits: z.number().int().positive().optional(),
    hits: z.array(z.object({
      line: z.number().int().positive(),
      text: z.string(),
    })),
  })),
  // The name alone, when `pattern` asks for it behind its class or holder.
  broader: searchedPatternSchema.optional(),
  // The search behind its class or holder, when that found no line.
  narrower: searchedPatternSchema.optional(),
});

/**
 * Who uses a class or table: the files that reference it or a member of it,
 * then those that only name it. The totals count the files that are not
 * listed too.
 */
const typeUsersSchema = z.object({
  of: z.string(),
  totalFiles: z.number().int().nonnegative(),
  totalReferences: z.number().int().nonnegative(),
  files: z.array(z.object({
    path: z.string(),
    // Given only when the file holds more references than the listed lines.
    references: z.number().int().positive().optional(),
    // By the name of the member, or of the type itself: `<symbol>:<line>`.
    uses: z.record(z.string(), z.array(z.string())),
  })),
  omittedFiles: z.number().int().positive().optional(),
  // Left out when the name stands for another type too.
  totalMentions: z.number().int().nonnegative().optional(),
  mentions: z.array(z.object({
    path: z.string(),
    line: z.number().int().positive(),
    text: z.string(),
  })).optional(),
  omittedMentions: z.number().int().positive().optional(),
});

/** Given when no code reads a table by the name that was asked for, and classes carry it. */
const tableTypesShape = {
  hint: z.string().optional(),
  types: z.array(typeUsersSchema).optional(),
  omittedTypes: z.number().int().positive().optional(),
  staleFiles: z.array(z.string()).optional(),
  omittedStaleFiles: z.number().int().positive().optional(),
};

export const structuralTraceOutputSchema = z.object({
  trace: z.object({
    dispatchCandidate: z.object({
      site: z.object({ symbol: z.string(), line: z.number().int().positive(), text: z.string() }),
      target: compactSourceSchema,
      quotedMembers: z.array(compactSourceSchema),
    }).optional(),
    query: z.string(),
    queries: z.array(z.object({
      query: z.string(),
      focus: z.array(z.number().int().nonnegative()),
      omitted: z.number().int().positive().optional(),
      // Given for a name that no symbol carries: the lines that still write it.
      mentions: traceMentionsSchema.optional(),
    })).optional(),
    direction: z.enum(["incoming", "outgoing", "both"]),
    depth: z.number().int().nonnegative(),
    found: z.boolean(),
    ambiguous: z.boolean(),
    // In reading order: the focus first, then level by level.
    symbols: z.array(compactTraceSymbolSchema),
    // Given only when the trace reached more symbols than `limit` lists.
    omittedSymbols: z.number().int().positive().optional(),
    // Given for a class or table in the focus whose callers were asked for.
    users: z.array(typeUsersSchema).optional(),
    // Further types in the focus: a name that more than eight of them carry.
    omittedUsers: z.number().int().positive().optional(),
    // Given for a class or table in the focus, unless its source shows them.
    members: z.array(z.object({
      path: z.string(),
      symbols: z.array(compactFileSymbolSchema),
    })).optional(),
    omittedMembers: z.number().int().positive().optional(),
    // Given when the callers were asked for and no resolved reference leads
    // to the focus, or no symbol carries the name: the lines of text that
    // name it.
    mentions: traceMentionsSchema.optional(),
    // Given for a function or method without resolved callers: how the class
    // or table that declares it is used.
    owner: z.object({
      of: z.string(),
      mentions: traceMentionsSchema.optional(),
      referenced: z.array(z.object({
        member: z.string(),
        references: z.number().int().positive().optional(),
        by: z.string(),
        line: z.number().int().positive(),
        text: z.string().optional(),
      })),
      omittedReferenced: z.number().int().positive().optional(),
      unreferenced: z.array(z.string()),
      omittedUnreferenced: z.number().int().positive().optional(),
    }).optional(),
    suggestions: z.array(compactSymbolSchema.extend({ score: z.number() })),
  }),
  ...staleFilesShape,
  curated: compactCuratedSchema.optional(),
  refreshed: compactRefreshSchema.optional(),
  readOnlyIndex: readOnlyIndexSchema,
});

export const structuralSymbolSearchOutputSchema = z.object({
  query: z.string(),
  hits: z.array(compactSymbolSchema.extend({
    score: z.number(),
    matchedFields: z.array(z.string()),
    inDegree: z.number().int().nonnegative(),
    curatedNodeIds: z.array(z.string()).optional(),
  })),
  ...staleFilesShape,
  refreshed: compactRefreshSchema.optional(),
  readOnlyIndex: readOnlyIndexSchema,
});

export const structuralAskOutputSchema = structuralSymbolSearchOutputSchema.extend({
  sourceContexts: z.array(compactSourceSchema),
  calleeCruxes: z.array(compactSourceSchema),
  curatedNodes: z.array(z.object({
    node: semanticNodeSchema,
    score: z.number(),
    matchedFields: z.array(z.string()),
  })),
  curated: compactCuratedSchema.optional(),
});

export const queryConfigOutputSchema = z.object({
  table: z.string().nullable(),
  rowId: z.string().nullable(),
  query: z.string().nullable(),
  // Given only when something matches and is not listed.
  omittedTables: z.number().int().positive().optional(),
  omittedRows: z.number().int().positive().optional(),
  omittedCodeReaders: z.number().int().positive().optional(),
  tables: z.array(z.object({
    tableName: z.string(),
    path: z.string(),
    rowCount: z.number().int().nonnegative(),
    fields: z.array(z.string()),
    foreignKeys: z.array(z.string()),
  })),
  rows: z.array(z.object({
    tableName: z.string(),
    path: z.string(),
    rowId: z.string(),
    line: z.number().int().positive(),
    row: z.record(z.string(), z.unknown()),
  })),
  codeReaders: z.array(z.object({
    path: z.string(),
    ownerSymbolId: z.string(),
    ownerName: z.string(),
    line: z.number().int().positive(),
    reads: z.string(),
  })),
  ...tableTypesShape,
  refreshed: compactRefreshSchema.optional(),
  readOnlyIndex: readOnlyIndexSchema,
});

export const bridgesOutputSchema = z.object({
  kinds: z.array(z.enum(STRUCTURAL_REFERENCE_KINDS)),
  targetFilter: z.string().nullable(),
  // Set when the list was cut: the entries after the listed ones, and the
  // `offset` that lists them.
  omittedEntries: z.number().int().positive().optional(),
  nextOffset: z.number().int().positive().optional(),
  entries: z.array(z.object({
    kind: z.enum(STRUCTURAL_REFERENCE_KINDS),
    path: z.string(),
    ownerSymbolId: z.string(),
    ownerName: z.string(),
    targetName: z.string(),
    targetQualifier: z.string().nullable(),
    line: z.number().int().positive(),
  })),
  ...tableTypesShape,
  refreshed: compactRefreshSchema.optional(),
  readOnlyIndex: readOnlyIndexSchema,
});

export const impactOutputSchema = z.object({
  changedFiles: z.array(z.string()),
  indexedChangedFiles: z.array(z.string()),
  missingChangedFiles: z.array(z.string()),
  staleChangedFiles: z.array(z.string()),
  reviewTier: z.enum(["must-review", "verify", "fast"]),
  reasons: z.array(z.string()),
  totalUpstreamCallers: z.number().int().nonnegative(),
  upstreamCallers: z.array(z.object({
    fromSymbolId: z.string(),
    fromName: z.string(),
    fromPath: z.string(),
    toSymbolId: z.string(),
    toName: z.string(),
    kind: z.enum(STRUCTURAL_REFERENCE_KINDS),
    line: z.number().int().positive(),
  })),
  totalMentions: z.number().int().nonnegative(),
  mentions: z.array(z.object({
    path: z.string(),
    line: z.number().int().positive(),
    name: z.string(),
    text: z.string(),
  })),
  hotfixRisks: z.array(z.object({
    direction: z.enum(["csharp-target-hotfixed", "lua-hotfix-edited"]),
    luaPath: z.string(),
    luaSymbol: z.string(),
    targetName: z.string(),
    targetQualifier: z.string().nullable(),
    line: z.number().int().positive(),
  })),
  protocolTouches: z.array(z.object({
    kind: z.enum(["sends_proto", "handles_proto", "proto_definition"]),
    path: z.string(),
    ownerName: z.string(),
    protocol: z.string(),
    line: z.number().int().positive(),
  })),
  configTouches: z.array(z.object({
    kind: z.enum(["reads_config", "config_table_modified"]),
    path: z.string(),
    tableName: z.string(),
    ownerName: z.string().optional(),
    codeReaderCount: z.number().int().nonnegative().optional(),
  })),
  curatedContext: z.object({
    nodes: z.array(z.object({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      locked: z.boolean(),
      summary: z.string(),
      aliases: z.array(z.string()).optional(),
      skills: z.array(z.string()).optional(),
    })),
    invariants: z.array(z.object({
      id: z.string(),
      name: z.string(),
      summary: z.string(),
      locked: z.boolean(),
    })),
    skills: z.array(z.string()),
  }).nullable(),
  refreshed: compactRefreshSchema.optional(),
  readOnlyIndex: readOnlyIndexSchema,
});

export const projectionRefreshMetricsSchema = z.object({
  artifactsDiscovered: z.number().int().nonnegative(),
  unsupportedArtifacts: z.number().int().nonnegative(),
  projectionFiles: z.number().int().nonnegative(),
  hashedSources: z.number().int().nonnegative(),
  reusedSourceHashes: z.number().int().nonnegative(),
  parsedProjections: z.number().int().nonnegative(),
  reusedProjections: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
});

export const projectionFileStatusSchema = z.object({
  path: z.string(),
  format: z.enum(["json", "markdown"]),
  health: z.enum(["current", "stale", "invalid", "missing-source", "source-supported"]),
  sourcePath: z.string().nullable(),
  sourceSha256: z.string().length(64).nullable(),
  mediaType: z.string().nullable(),
  tool: z.string().nullable(),
  toolVersion: z.string().nullable(),
  omissions: z.array(z.string()),
  warnings: z.array(z.string()),
  error: z.string().nullable(),
});

export const unsupportedArtifactStatusSchema = z.object({
  path: z.string(),
  sha256: z.string().length(64),
  size: z.number().int().nonnegative(),
  extension: z.string(),
  reasons: z.array(z.enum(["unsupported-extension", "file-too-large"])),
  state: z.enum(["unprojected", "current", "stale", "invalid"]),
  projections: z.array(projectionFileStatusSchema),
});

export const unsupportedArtifactListSchema = z.object({
  discoveryMode: z.enum(["git", "filesystem"]),
  total: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  extensions: z.record(z.string(), z.number().int().nonnegative()),
  items: z.array(unsupportedArtifactStatusSchema),
  refresh: projectionRefreshMetricsSchema,
});

export const projectionStatusOutputSchema = unsupportedArtifactListSchema.extend({
  counts: z.object({
    unprojected: z.number().int().nonnegative(),
    current: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
    invalid: z.number().int().nonnegative(),
    orphaned: z.number().int().nonnegative(),
  }),
  orphaned: z.array(projectionFileStatusSchema),
});

export const projectionValidationOutputSchema = z.object({
  validationToken: z.string().length(64),
  projectionPath: z.string(),
  format: z.enum(["json", "markdown"]),
  sourcePath: z.string(),
  sourceSha256: z.string().length(64),
  mediaType: z.string(),
  tool: z.string(),
  toolVersion: z.string(),
  omissions: z.array(z.string()),
  warnings: z.array(z.string()),
  projectionSha256: z.string().length(64),
  existingProjectionSha256: z.string().length(64).nullable(),
  bytes: z.number().int().nonnegative(),
});

export const projectionRegistrationOutputSchema = z.object({
  projectionPath: z.string(),
  sourcePath: z.string(),
  sourceSha256: z.string().length(64),
  projectionSha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
  health: z.literal("current"),
});

export const agentBootstrapStatusSchema = z.object({
  sessionId: z.string().length(64),
  snapshotDigest: z.string().length(64),
  stage: z.enum(["summarize-chunks", "summarize-files", "ready-for-curation", "complete"]),
  sourceDisclosureApproved: z.boolean(),
  totalFiles: z.number().int().nonnegative(),
  totalChunks: z.number().int().nonnegative(),
  summarizedChunks: z.number().int().nonnegative(),
  summarizedFiles: z.number().int().nonnegative(),
  totalCharacters: z.number().int().nonnegative(),
  summarizedCharacters: z.number().int().nonnegative(),
  chunkCoverage: z.number().min(0).max(1),
  fileCoverage: z.number().min(0).max(1),
  reusedChunkSummaries: z.number().int().nonnegative(),
  reusedFileSummaries: z.number().int().nonnegative(),
  completedGraphDigest: z.string().length(64).nullable(),
});

export const agentBootstrapStartOutputSchema = z.object({
  status: agentBootstrapStatusSchema,
  structural: z.object({
    parsedFiles: z.number().int().nonnegative(),
    reusedFiles: z.number().int().nonnegative(),
    resolvedFiles: z.number().int().nonnegative(),
    symbols: z.number().int().nonnegative(),
    references: z.number().int().nonnegative(),
    diagnostics: z.number().int().nonnegative(),
    diagnosticFiles: z.number().int().nonnegative(),
    edges: z.number().int().nonnegative(),
    resolvedReferences: z.number().int().nonnegative(),
    unresolvedReferences: z.number().int().nonnegative(),
    ambiguousReferences: z.number().int().nonnegative(),
    unknownReceiverReferences: z.number().int().nonnegative(),
  }),
});

export const agentBootstrapPreviewOutputSchema = z.object({
  discoveryMode: z.enum(["git", "filesystem"]),
  totalFiles: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  extensions: z.record(z.string(), z.number().int().nonnegative()),
  suspiciousPaths: z.array(z.string()),
  largestFiles: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative() })),
  unsupported: z.object({
    totalFiles: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    extensions: z.record(z.string(), z.number().int().nonnegative()),
    current: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
    invalid: z.number().int().nonnegative(),
    unprojected: z.number().int().nonnegative(),
    orphaned: z.number().int().nonnegative(),
    returned: z.number().int().nonnegative(),
    truncated: z.boolean(),
    artifacts: z.array(unsupportedArtifactStatusSchema),
  }),
});

export const chunkSummarySubmissionSchema = z.object({
  unitId: z.string().length(64),
  summary: z.string().min(1),
  keyFacts: z.array(z.string()),
  risks: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  producer: z.string().min(1),
  model: z.string().nullable(),
});

export const fileSemanticSummarySchema = z.object({
  path: z.string().min(1),
  hash: z.string().length(64),
  summary: z.string().min(1),
  responsibilities: z.array(z.string()),
  keySymbols: z.array(z.string()),
  dependencies: z.array(z.string()),
  inputs: z.array(z.string()),
  outputs: z.array(z.string()),
  sideEffects: z.array(z.string()),
  risks: z.array(z.string()),
  concepts: z.array(z.string()),
  evidence: z.array(
    z.object({
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      description: z.string().min(1),
    }),
  ),
  confidence: z.number().min(0).max(1),
  producer: z.string().min(1),
  model: z.string().nullable(),
});
