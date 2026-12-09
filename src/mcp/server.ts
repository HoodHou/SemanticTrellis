import { McpServer } from "@modelcontextprotocol/server";
import { resolve } from "node:path";
import * as z from "zod/v4";
import {
  applyValidatedCurationPatch,
  askProject,
  auditProject,
  buildStructuralIndex,
  finishAgentBootstrap,
  getAgentBootstrapStatus,
  getBootstrapCurationContext,
  getFileSymbols,
  getNextBootstrapRollups,
  getNextBootstrapSourceBatch,
  getProjectionStatus,
  buildReviewContext,
  grepStructure,
  listUnsupportedArtifacts,
  previewAgentBootstrap,
  projectStatus,
  registerArtifactProjection,
  searchProjectSymbols,
  startAgentBootstrap,
  submitBootstrapChunkSummaries,
  submitBootstrapFileSummaries,
  syncProject,
  traceProjectStructure,
  validateArtifactProjection,
  validateCurationPatch,
} from "../application/index.js";
import { graphNeighborhood, searchGraph } from "../domain/query.js";
import { STRUCTURAL_SYMBOL_KINDS } from "../domain/structural.js";
import { loadGraph, loadReviewQueue } from "../infrastructure/project-store.js";
import { VERSION } from "../version.js";
import {
  compactAsk,
  compactFileSymbols,
  compactGrep,
  compactSymbolSearch,
  compactTrace,
} from "./compact.js";
import {
  applyOutputSchema,
  agentBootstrapStartOutputSchema,
  agentBootstrapPreviewOutputSchema,
  agentBootstrapStatusSchema,
  asGraphPatch,
  auditOutputSchema,
  chunkSummarySubmissionSchema,
  directionInputSchema,
  fileSymbolsOutputSchema,
  fileSemanticSummarySchema,
  graphOutputSchema,
  graphPatchSchema,
  projectionRegistrationOutputSchema,
  projectionStatusOutputSchema,
  projectionValidationOutputSchema,
  reviewContextOutputSchema,
  reviewQueueOutputSchema,
  searchOutputSchema,
  statusOutputSchema,
  structuralBuildMetricsSchema,
  structuralAskOutputSchema,
  structuralGrepOutputSchema,
  structuralSymbolSearchOutputSchema,
  structuralTraceOutputSchema,
  syncOutputSchema,
  unsupportedArtifactListSchema,
  validationOutputSchema,
} from "./schemas.js";

// What a host shows its model of this text can be short: one that was measured
// cuts a server's instructions to 250 characters, the last three of them dots,
// and shows no tool description before the first call. So what an agent must
// read comes first and fits in 247 characters, in both modes.

// Which read tool answers which question. An agent that has an ordinary search
// next to these tools otherwise uses them as one more search and reads every
// file itself.
const READING =
  "Use trace for a named symbol's callers, callees, and source, ask to find by meaning, grep for text.";

// How to ask. What a session costs an agent grows with the requests it makes
// far more than with the size of a result, and an agent that is not told sends
// one call and waits for it.
const ASKING = "Send together every call you can already write, not one at a time.";
const ANSWERING = "Answer once the returned source is enough.";

const INSTRUCTIONS = [
  "One fixed repository. Never apply a patch without validation and user approval.",
  READING,
  ASKING,
  ANSWERING,
  "Use review_context after sync.",
  "Unsupported artifact projection rule: Never ignore a relevant unsupported artifact or decode it as text. After approval, bind a .strellis.json or .strellis.md sidecar, call projection_validate, then projection_register. Never write a projection directly.",
].join(" ");

const QUERY_INSTRUCTIONS = `One fixed repository, read-only. ${READING} ${ASKING} ${ANSWERING}`;

// What a trace returns of the source unless the caller says otherwise: the
// focus and its nearest callers and callees, in about the room of three
// ordinary file reads. A longer symbol is cut to its share; a caller is shown
// around its reference to the symbol it reaches.
const TRACE_SOURCE_CHARACTERS = 8_000;
const TRACE_FOCUS_LINES = 120;
const TRACE_NEIGHBOR_LINES = 30;
// The most symbols a trace lists unless the caller says otherwise, nearest to
// the focus first. A helper that half a repository calls otherwise answers
// with every caller; the result says how many were left out.
const TRACE_SYMBOLS = 30;
// The levels a trace takes unless the caller says otherwise. With one level an
// agent asked for the next in a request of its own; two took 1.8 requests out
// of a session of 9.9. See ADR 0053.
const TRACE_DEPTH = 2;

/** The tools an agent needs to read a repository; none of them writes. */
export const QUERY_TOOLS: readonly string[] = [
  "semantic_trellis_ask",
  "semantic_trellis_trace",
  "semantic_trellis_grep",
  "semantic_trellis_file_symbols",
  "semantic_trellis_symbol_search",
  "semantic_trellis_graph",
];

export type McpServerMode = "full" | "query";

export interface McpServerOptions {
  /**
   * `full`, the default, registers every tool and returns each result as text
   * and as structured content. `query` registers only the read tools,
   * declares no output schema, and returns each result once, as text: an
   * agent that only reads then pays for six tools instead of all of them and
   * for one copy of each result instead of two.
   */
  mode?: McpServerMode | undefined;
}

type ToolResult = Awaited<ReturnType<typeof safe>>;

/** The same result without its structured copy. */
function textOnly(result: ToolResult) {
  return "isError" in result && result.isError === true
    ? { content: result.content, isError: true as const }
    : { content: result.content };
}

function success<T extends Record<string, unknown>>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
  };
}

function failure(error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: error instanceof Error ? error.message : String(error),
      },
    ],
    isError: true,
  };
}

async function safe<T extends Record<string, unknown>>(
  action: () => Promise<T>,
) {
  try {
    return success(await action());
  } catch (error) {
    return failure(error);
  }
}

async function safeText(action: () => Promise<unknown>) {
  try {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(await action()) }],
    };
  } catch (error) {
    return failure(error);
  }
}

export function createSemanticTrellisMcpServer(
  repositoryRoot: string,
  options: McpServerOptions = {},
): McpServer {
  const root = resolve(repositoryRoot);
  const query = options.mode === "query";
  const server = new McpServer(
    {
      name: "semantic-trellis",
      version: VERSION,
      websiteUrl: "https://github.com/HoodHou/SemanticTrellis",
    },
    { instructions: query ? QUERY_INSTRUCTIONS : INSTRUCTIONS },
  );

  // Every tool is declared once below. In query mode the tools outside the
  // read set are not registered, and a registered tool loses its output
  // schema together with the structured copy of its result: the protocol
  // requires structured content of a tool that declares a schema.
  const registerTool = ((
    name: string,
    config: Record<string, unknown>,
    handler: (...parameters: never[]) => Promise<ToolResult>,
  ) => {
    if (!query) return server.registerTool(name, config as never, handler as never);
    if (!QUERY_TOOLS.includes(name)) return undefined;
    const { outputSchema: _outputSchema, ...declared } = config;
    return server.registerTool(
      name,
      declared as never,
      (async (...parameters: never[]) => textOnly(await handler(...parameters))) as never,
    );
  }) as typeof server.registerTool;

  registerTool(
    "semantic_trellis_bootstrap_preview",
    {
      title: "Preview AI Bootstrap Disclosure",
      description:
        "List eligible files and unsupported artifacts. Returns no source or binary content.",
      inputSchema: z.object({}),
      outputSchema: agentBootstrapPreviewOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => safe(async () => ({ ...(await previewAgentBootstrap(root)) })),
  );

  registerTool(
    "semantic_trellis_bootstrap_start",
    {
      title: "Start or Resume Full AI Bootstrap",
      description:
        "Freeze the snapshot and resume AI bootstrap. Requires explicit source-disclosure approval.",
      inputSchema: z.object({
        sourceDisclosureApproved: z.literal(true).describe(
          "True only after the user approves source disclosure.",
        ),
        maxChunkCharacters: z.number().int().min(2_000).max(50_000).default(20_000),
      }),
      outputSchema: agentBootstrapStartOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sourceDisclosureApproved, maxChunkCharacters }) =>
      safe(async () => ({
        ...(await startAgentBootstrap(root, {
          sourceDisclosureApproved,
          maxChunkCharacters,
        })),
      })),
  );

  registerTool(
    "semantic_trellis_unsupported_list",
    {
      title: "List Unsupported Repository Artifacts",
      description:
        "Page unsupported artifacts and their projection state. No binary content.",
      inputSchema: z.object({
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
        pathPrefix: z.string().min(1).optional(),
      }),
      outputSchema: unsupportedArtifactListSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ offset, limit, pathPrefix }) =>
      safe(async () => ({
        ...(await listUnsupportedArtifacts(root, offset, limit, pathPrefix)),
      })),
  );

  registerTool(
    "semantic_trellis_projection_status",
    {
      title: "Read Artifact Projection Status",
      description:
        "Report projection health.",
      inputSchema: z.object({
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
        pathPrefix: z.string().min(1).optional(),
      }),
      outputSchema: projectionStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ offset, limit, pathPrefix }) =>
      safe(async () => ({
        ...(await getProjectionStatus(root, offset, limit, pathPrefix)),
      })),
  );

  registerTool(
    "semantic_trellis_projection_validate",
    {
      title: "Validate Artifact Projection",
      description:
        "Validate a projection without writing it. Returns a registration token.",
      inputSchema: z.object({
        projectionPath: z.string().min(1),
        content: z.string().min(1).max(1_500_000),
      }),
      outputSchema: projectionValidationOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ projectionPath, content }) =>
      safe(async () => ({
        ...(await validateArtifactProjection(root, projectionPath, content)),
      })),
  );

  registerTool(
    "semantic_trellis_projection_register",
    {
      title: "Register Validated Artifact Projection",
      description:
        "Register a validated projection sidecar. Does not modify the original artifact.",
      inputSchema: z.object({
        projectionPath: z.string().min(1),
        content: z.string().min(1).max(1_500_000),
        validationToken: z.string().length(64),
      }),
      outputSchema: projectionRegistrationOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ projectionPath, content, validationToken }) =>
      safe(async () => ({
        ...(await registerArtifactProjection(
          root,
          projectionPath,
          content,
          validationToken,
        )),
      })),
  );

  registerTool(
    "semantic_trellis_bootstrap_status",
    {
      title: "Read AI Bootstrap Status",
      description:
        "Return bootstrap coverage and stage.",
      inputSchema: z.object({}),
      outputSchema: agentBootstrapStatusSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => safe(async () => ({ ...(await getAgentBootstrapStatus(root)) })),
  );

  registerTool(
    "semantic_trellis_bootstrap_next_batch",
    {
      title: "Read Next Source Review Batch",
      description:
        "Return the next unsummarized source chunks. fastPath files include symbols and accept one file summary.",
      inputSchema: z.object({
        maxCharacters: z.number().int().min(1_000).max(200_000).default(48_000),
        maxUnits: z.number().int().min(1).max(50).default(12),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ maxCharacters, maxUnits }) =>
      safeText(() => getNextBootstrapSourceBatch(root, maxCharacters, maxUnits)),
  );

  registerTool(
    "semantic_trellis_bootstrap_submit_chunk_summaries",
    {
      title: "Submit AI Chunk Summaries",
      description:
        "Save chunk summaries for the frozen snapshot.",
      inputSchema: z.object({
        sessionId: z.string().length(64),
        summaries: z.array(chunkSummarySubmissionSchema).min(1).max(50),
      }),
      outputSchema: agentBootstrapStatusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, summaries }) =>
      safe(async () => ({
        ...(await submitBootstrapChunkSummaries(root, sessionId, summaries)),
      })),
  );

  registerTool(
    "semantic_trellis_bootstrap_next_rollups",
    {
      title: "Read Next File Rollup Batch",
      description:
        "Return files ready for a file-level summary.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(25).default(5) }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => safeText(() => getNextBootstrapRollups(root, limit)),
  );

  registerTool(
    "semantic_trellis_bootstrap_submit_file_summaries",
    {
      title: "Submit AI File Summaries",
      description:
        "Save file summaries. A fastPath file may be submitted before its chunk summary.",
      inputSchema: z.object({
        sessionId: z.string().length(64),
        summaries: z.array(fileSemanticSummarySchema).min(1).max(25),
      }),
      outputSchema: agentBootstrapStatusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, summaries }) =>
      safe(async () => ({
        ...(await submitBootstrapFileSummaries(root, sessionId, summaries)),
      })),
  );

  registerTool(
    "semantic_trellis_bootstrap_context",
    {
      title: "Read AI Curation Context",
      description:
        "Page completed file summaries.",
      inputSchema: z.object({
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ offset, limit }) => safeText(() => getBootstrapCurationContext(root, offset, limit)),
  );

  registerTool(
    "semantic_trellis_bootstrap_complete",
    {
      title: "Complete AI Bootstrap",
      description:
        "Complete bootstrap when coverage is total and the graph audit is clean.",
      inputSchema: z.object({
        sessionId: z.string().length(64),
        graphDigest: z.string().length(64),
      }),
      outputSchema: agentBootstrapStatusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, graphDigest }) =>
      safe(async () => ({ ...(await finishAgentBootstrap(root, sessionId, graphDigest)) })),
  );

  registerTool(
    "semantic_trellis_status",
    {
      title: "SemanticTrellis Status",
      description:
        "Return project status.",
      inputSchema: z.object({}),
      outputSchema: statusOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => safe(async () => ({ ...(await projectStatus(root)) })),
  );

  registerTool(
    "semantic_trellis_graph",
    {
      title: "Read Curated Graph",
      description:
        "Return the curated graph or a neighborhood around one node.",
      inputSchema: z.object({
        nodeId: z.string().min(1).optional().describe("Stable node ID. Omit for the complete curated graph."),
        depth: z.number().int().min(0).max(8).default(1),
        direction: directionInputSchema,
      }),
      outputSchema: graphOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ nodeId, depth, direction }) =>
      safe(async () => ({
        ...graphNeighborhood(await loadGraph(root), nodeId ?? null, depth, direction),
      })),
  );

  registerTool(
    "semantic_trellis_search",
    {
      title: "Search Curated Graph",
      description:
        "Search curated nodes.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      outputSchema: searchOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) =>
      safe(async () => ({ query, hits: searchGraph(await loadGraph(root), query, limit) })),
  );

  registerTool(
    "semantic_trellis_review_queue",
    {
      title: "Read Review Queue",
      description:
        "Return pending review items.",
      inputSchema: z.object({
        pathPrefix: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      outputSchema: reviewQueueOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ pathPrefix, limit }) =>
      safe(async () => {
        const queue = await loadReviewQueue(root);
        const prefix = pathPrefix
          ?.replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .replace(/\/+$/, "");
        const matching = prefix === undefined || prefix.length === 0
          ? queue.items
          : queue.items.filter(
              (item) => item.path === prefix || item.path.startsWith(`${prefix}/`),
            );
        const items = matching.slice(0, limit);
        return { total: matching.length, returned: items.length, items };
      }),
  );

  registerTool(
    "semantic_trellis_review_context",
    {
      title: "Read Incremental Review Context",
      description:
        "Return structural review deltas, a safe candidatePatch, and a draftPatch that does not mark items reviewed.",
      inputSchema: z.object({
        pathPrefix: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(100),
        includeUnclassified: z.boolean().default(false),
      }),
      outputSchema: reviewContextOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ pathPrefix, limit, includeUnclassified }) =>
      safe(async () => ({
        ...(await buildReviewContext(root, pathPrefix, limit, includeUnclassified)),
      })),
  );

  registerTool(
    "semantic_trellis_audit",
    {
      title: "Audit Curated Graph",
      description:
        "Audit the curated graph without writing it.",
      inputSchema: z.object({
        severity: z.enum(["all", "error", "warning", "info"]).default("all"),
        limit: z.number().int().min(1).max(1000).default(200),
      }),
      outputSchema: auditOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ severity, limit }) =>
      safe(async () => {
        const audit = await auditProject(root);
        const issues = audit.issues
          .filter((issue) => severity === "all" || issue.severity === severity)
          .slice(0, limit);
        return {
          projectId: audit.projectId,
          errors: audit.errors,
          warnings: audit.warnings,
          information: audit.information,
          issues,
        };
      }),
  );

  registerTool(
    "semantic_trellis_sync",
    {
      title: "Sync Repository Delta",
      description:
        "Record repository deltas for review. Does not edit the curated graph.",
      inputSchema: z.object({}),
      outputSchema: syncOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => safe(async () => ({ ...(await syncProject(root)) })),
  );

  registerTool(
    "semantic_trellis_structure",
    {
      title: "Refresh Structural Contributions",
      description:
        "Refresh the disposable structural index.",
      inputSchema: z.object({}),
      outputSchema: structuralBuildMetricsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => safe(async () => ({ ...(await buildStructuralIndex(root)).metrics })),
  );

  registerTool(
    "semantic_trellis_grep",
    {
      title: "Symbol-Aware Structural Grep",
      description:
        "Search source and group hits by symbol. Test matches drop when a production hit exists.",
      inputSchema: z.object({
        pattern: z.string().min(1),
        fixed: z.boolean().default(true),
        ignoreCase: z.boolean().default(false),
        pathPrefix: z.string().optional(),
        symbolKinds: z.array(z.enum(STRUCTURAL_SYMBOL_KINDS)).optional(),
        limit: z.number().int().min(1).max(5_000).default(2_000),
        maxHitsPerGroup: z.number().int().min(1).max(500).default(50),
        maxHitCharacters: z.number().int().min(0).max(400_000).default(40_000),
        contextLines: z.number().int().min(0).max(20).default(0),
        includeBody: z.boolean().default(false),
        maxSourceCharacters: z.number().int().min(0).max(200_000).default(20_000),
      }),
      outputSchema: structuralGrepOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      pattern,
      fixed,
      ignoreCase,
      pathPrefix,
      symbolKinds,
      limit,
      maxHitsPerGroup,
      maxHitCharacters,
      contextLines,
      includeBody,
      maxSourceCharacters,
    }) =>
      safe(async () => compactGrep(
        await grepStructure(root, pattern, {
          fixed,
          ignoreCase,
          ...(pathPrefix === undefined ? {} : { pathPrefix }),
          ...(symbolKinds === undefined ? {} : { symbolKinds }),
          limit,
          maxHitsPerGroup,
          maxHitCharacters,
          contextLines,
          includeBody,
          maxSourceCharacters,
          refresh: false,
          repairStale: true,
        }),
      )),
  );

  registerTool(
    "semantic_trellis_file_symbols",
    {
      title: "Read File Symbols",
      description:
        "List symbols for one file, functions and types before fields. A symbol id is `<path>#<kind>:<name>`. A long outline is cut: `offset: nextOffset` lists the rest.",
      inputSchema: z.object({
        file: z.string().min(1),
        offset: z.number().int().min(0).default(0),
        includeBody: z.boolean().default(false),
        maxSourceCharacters: z.number().int().min(0).max(200_000).default(20_000),
      }),
      outputSchema: fileSymbolsOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    // The budget of an outline is not an input of the tool. A model that is
    // shown one sets it by guess, and a guess that is too low costs a call.
    async ({ file, offset, includeBody, maxSourceCharacters }) =>
      safe(async () => compactFileSymbols(
        await getFileSymbols(root, file, false, {
          offset,
          includeBody,
          maxSourceCharacters,
          repairStale: true,
        }),
      )),
  );

  registerTool(
    "semantic_trellis_trace",
    {
      title: "Trace Structural References",
      description:
        "Follow a call chain two hops from one symbol name or id: callers upward, callees downward, and their source. Reuse returned source before tracing a symbol again. Each symbol comes once, with its source and what it is `referencedBy`, as `symbol:line`. A class or table also lists its `members`; a symbol without resolved callers lists the lines that mention it, and a method with a common name how its `owner` is used.",
      inputSchema: z.object({
        query: z.string().min(1),
        direction: directionInputSchema,
        depth: z.number().int().min(0).max(8).default(TRACE_DEPTH),
        limit: z.number().int().min(1).max(5_000).default(TRACE_SYMBOLS),
        includeBody: z.boolean().default(true),
        maxSourceCharacters: z.number().int().min(0).max(200_000).default(TRACE_SOURCE_CHARACTERS),
      }),
      outputSchema: structuralTraceOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, direction, depth, limit, includeBody, maxSourceCharacters }) =>
      safe(async () => compactTrace(
        await traceProjectStructure(root, query, direction, depth, false, {
          includeBody,
          maxSourceCharacters,
          focusLines: TRACE_FOCUS_LINES,
          neighborLines: TRACE_NEIGHBOR_LINES,
          maxSymbols: limit,
          // A query that names no symbol stays a miss here. The CLI and the
          // library start such a trace from the symbols that hold the query
          // as text; agents that were told to do so made no fewer requests
          // and read more. See ADR 0042.
          maxAnchors: 0,
          repairStale: true,
        }),
      )),
  );

  registerTool(
    "semantic_trellis_symbol_search",
    {
      title: "Search Structural Symbols",
      description:
        "Rank symbols by natural-language terms.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(100).default(20),
        pathPrefix: z.string().optional(),
      }),
      outputSchema: structuralSymbolSearchOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit, pathPrefix }) =>
      safe(async () => compactSymbolSearch(
        await searchProjectSymbols(
          root,
          query,
          limit,
          false,
          true,
          pathPrefix ?? null,
        ),
      )),
  );

  registerTool(
    "semantic_trellis_ask",
    {
      title: "Ask About Repository Code",
      description:
        "Answer with ranked symbols, short source, up to two callee cruxes, and matching curated nodes.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).default(4),
        pathPrefix: z.string().optional(),
        includeBody: z.boolean().default(true),
        fullBody: z.boolean().default(false),
        maxSourceCharacters: z.number().int().min(0).max(200_000).optional(),
      }),
      outputSchema: structuralAskOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit, pathPrefix, includeBody, fullBody, maxSourceCharacters }) =>
      safe(async () => compactAsk(
        await askProject(root, query, {
          limit,
          ...(pathPrefix === undefined ? {} : { pathPrefix }),
          includeBody,
          fullBody,
          ...(maxSourceCharacters === undefined ? {} : { maxSourceCharacters }),
          refresh: false,
          repairStale: true,
        }),
      )),
  );

  registerTool(
    "semantic_trellis_validate_patch",
    {
      title: "Validate Curation Patch",
      description:
        "Validate a patch in memory and return a token. Call this before apply_patch.",
      inputSchema: z.object({ patch: graphPatchSchema }),
      outputSchema: validationOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ patch }) =>
      safe(async () => ({ ...(await validateCurationPatch(root, asGraphPatch(patch))) })),
  );

  registerTool(
    "semantic_trellis_apply_patch",
    {
      title: "Apply Validated Curation Patch",
      description:
        "Apply the exact patch and token from validate_patch.",
      inputSchema: z.object({
        patch: graphPatchSchema,
        validationToken: z.string().length(64),
      }),
      outputSchema: applyOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ patch, validationToken }) =>
      safe(async () => ({
        ...(await applyValidatedCurationPatch(
          root,
          asGraphPatch(patch),
          validationToken,
        )),
      })),
  );

  server.registerResource(
    "semantic-trellis-status",
    "semantic-trellis://status",
    {
      title: "SemanticTrellis Status",
      description: "Current bootstrap, graph, and review state for the fixed repository.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await projectStatus(root), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "semantic-trellis-graph",
    "semantic-trellis://graph",
    {
      title: "Curated Semantic Graph",
      description: "The complete canonical semantic graph for the fixed repository.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await loadGraph(root), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "semantic-trellis-review-queue",
    "semantic-trellis://review-queue",
    {
      title: "Semantic Review Queue",
      description: "Up to 200 pending review items for the fixed repository.",
      mimeType: "application/json",
    },
    async (uri) => {
      const queue = await loadReviewQueue(root);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              { total: queue.items.length, items: queue.items.slice(0, 200) },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}
