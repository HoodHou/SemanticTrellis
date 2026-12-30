import type { TraceDirection } from "../domain/structural.js";
import {
  compactAsk,
  compactBridges,
  compactConfigQuery,
  compactFileSymbols,
  compactGrep,
  compactImpact,
  compactSymbolSearch,
  compactTrace,
} from "./agent-views.js";
import { queryStructuralBridges, type QueryBridgesOptions } from "./bridges.js";
import { queryProjectConfig, type QueryConfigOptions } from "./config-query.js";
import { analyzeProjectImpact, type AnalyzeImpactOptions } from "./impact.js";
import { grepStructure, type StructuralGrepOptions } from "./structural-grep.js";
import { getFileSymbols, traceProjectStructure } from "./structural-query.js";
import { askProject, searchProjectSymbols } from "./structural-search.js";

/**
 * The reads an agent is given: the compact views with the defaults that were
 * measured with agents. The MCP read tools and `strellis --agent` both call
 * these, so a host that mounts the server and an agent that runs the command
 * receive the same text for the same input. See ADR 0054.
 *
 * Every read repairs a stale index before it answers; none rebuilds it from
 * nothing.
 */

// What a trace returns of the source unless the caller says otherwise: the
// focus and its nearest callers and callees, in about the room of three
// ordinary file reads. A longer symbol is cut to its share; a caller is shown
// around its reference to the symbol it reaches.
export const AGENT_TRACE_SOURCE_CHARACTERS = 8_000;
export const AGENT_TRACE_FOCUS_LINES = 120;
export const AGENT_TRACE_NEIGHBOR_LINES = 30;
// The most symbols a trace lists unless the caller says otherwise, nearest to
// the focus first. A helper that half a repository calls otherwise answers
// with every caller; the result says how many were left out.
export const AGENT_TRACE_SYMBOLS = 30;
// The levels a trace takes unless the caller says otherwise. With one level an
// agent asked for the next in a request of its own; two took 1.8 requests out
// of a session of 9.9. See ADR 0053.
export const AGENT_TRACE_DEPTH = 2;
export const AGENT_TRACE_ADDITIONAL_NAMES = 7;
export const AGENT_TRACE_DIRECTION: TraceDirection = "both";

export const AGENT_GREP_LIMIT = 2_000;
// A generated table can otherwise consume the entire first response.
// Omitted hits remain counted, and callers can raise each limit separately.
export const AGENT_GREP_HITS_PER_GROUP = 6;
export const AGENT_GREP_HIT_CHARACTERS = 6_000;
export const AGENT_GREP_SOURCE_CHARACTERS = 8_000;
export const AGENT_SOURCE_CHARACTERS = 20_000;
export const AGENT_SYMBOL_SEARCH_LIMIT = 20;
export const AGENT_ASK_LIMIT = 4;

export interface AgentTraceOptions {
  also?: readonly string[] | undefined;
  direction?: TraceDirection | undefined;
  depth?: number | undefined;
  limit?: number | undefined;
  includeBody?: boolean | undefined;
  maxSourceCharacters?: number | undefined;
  repairStale?: boolean | undefined;
}

export async function agentTrace(root: string, query: string, options: AgentTraceOptions = {}) {
  if (options.also && (options.also.length > AGENT_TRACE_ADDITIONAL_NAMES || options.also.some(name => !name.trim()))) {
    throw new Error(`A trace accepts up to ${AGENT_TRACE_ADDITIONAL_NAMES} additional nonempty symbol names.`);
  }
  return compactTrace(
    await traceProjectStructure(
      root,
      query,
      options.direction ?? AGENT_TRACE_DIRECTION,
      options.depth ?? AGENT_TRACE_DEPTH,
      false,
      {
        also: options.also,
        includeBody: options.includeBody ?? true,
        includeAssignments: true,
        includeDispatch: true,
        maxSourceCharacters: options.maxSourceCharacters ?? AGENT_TRACE_SOURCE_CHARACTERS,
        focusLines: AGENT_TRACE_FOCUS_LINES,
        neighborLines: AGENT_TRACE_NEIGHBOR_LINES,
        maxSymbols: options.limit ?? AGENT_TRACE_SYMBOLS,
        // A caller that asks for more or fewer symbols means the users of a
        // type too. The server hands its default on, which means neither.
        maxUserFiles: options.limit === AGENT_TRACE_SYMBOLS ? undefined : options.limit,
        // A query that names no symbol stays a miss here. The CLI and the
        // library otherwise start such a trace from the symbols that hold the
        // query as text; agents that were told to do so made no fewer requests
        // and read more. See ADR 0042.
        maxAnchors: 0,
        repairStale: options.repairStale ?? true,
      },
    ),
  );
}

export interface AgentGrepOptions {
  fixed?: boolean | undefined;
  ignoreCase?: boolean | undefined;
  pathPrefix?: string | undefined;
  symbolKinds?: StructuralGrepOptions["symbolKinds"] | undefined;
  limit?: number | undefined;
  maxHitsPerGroup?: number | undefined;
  maxHitCharacters?: number | undefined;
  contextLines?: number | undefined;
  includeBody?: boolean | undefined;
  maxSourceCharacters?: number | undefined;
  /**
   * As in `StructuralGrepOptions`. Unless given, a search of the stored index
   * includes the nearest unindexed files and any other search none.
   */
  includeUnindexed?: StructuralGrepOptions["includeUnindexed"] | undefined;
  repairStale?: boolean | undefined;
}

export async function agentGrep(root: string, pattern: string, options: AgentGrepOptions = {}) {
  const repairStale = options.repairStale ?? true;
  return compactGrep(
    await grepStructure(root, pattern, {
      fixed: options.fixed ?? true,
      ignoreCase: options.ignoreCase ?? false,
      preferDefinitions: true,
      ...(options.pathPrefix === undefined ? {} : { pathPrefix: options.pathPrefix }),
      ...(options.symbolKinds === undefined ? {} : { symbolKinds: options.symbolKinds }),
      limit: options.limit ?? AGENT_GREP_LIMIT,
      maxHitsPerGroup: options.maxHitsPerGroup ?? AGENT_GREP_HITS_PER_GROUP,
      maxHitCharacters: options.maxHitCharacters ?? AGENT_GREP_HIT_CHARACTERS,
      contextLines: options.contextLines ?? 0,
      includeBody: options.includeBody ?? false,
      maxSourceCharacters: options.maxSourceCharacters ?? AGENT_GREP_SOURCE_CHARACTERS,
      refresh: false,
      repairStale,
      allowStale: !repairStale,
      includeUnindexed: options.includeUnindexed ?? (repairStale ? false : "nearest"),
    }),
  );
}

export interface AgentFileSymbolsOptions {
  offset?: number | undefined;
  includeBody?: boolean | undefined;
  maxSourceCharacters?: number | undefined;
  repairStale?: boolean | undefined;
}

// The budget of an outline is not an option here. A model that is shown one
// sets it by guess, and a guess that is too low costs a call.
export async function agentFileSymbols(root: string, file: string, options: AgentFileSymbolsOptions = {}) {
  return compactFileSymbols(
    await getFileSymbols(root, file, false, {
      offset: options.offset ?? 0,
      includeBody: options.includeBody ?? false,
      maxSourceCharacters: options.maxSourceCharacters ?? AGENT_SOURCE_CHARACTERS,
      repairStale: options.repairStale ?? true,
    }),
  );
}

export interface AgentSymbolSearchOptions {
  limit?: number | undefined;
  pathPrefix?: string | undefined;
  repairStale?: boolean | undefined;
}

export async function agentSymbolSearch(root: string, query: string, options: AgentSymbolSearchOptions = {}) {
  return compactSymbolSearch(
    await searchProjectSymbols(
      root,
      query,
      options.limit ?? AGENT_SYMBOL_SEARCH_LIMIT,
      false,
      options.repairStale ?? true,
      options.pathPrefix ?? null,
    ),
  );
}

export interface AgentAskOptions {
  limit?: number | undefined;
  pathPrefix?: string | undefined;
  includeBody?: boolean | undefined;
  fullBody?: boolean | undefined;
  maxSourceCharacters?: number | undefined;
  repairStale?: boolean | undefined;
}

export async function agentAsk(root: string, query: string, options: AgentAskOptions = {}) {
  return compactAsk(
    await askProject(root, query, {
      limit: options.limit ?? AGENT_ASK_LIMIT,
      ...(options.pathPrefix === undefined ? {} : { pathPrefix: options.pathPrefix }),
      includeBody: options.includeBody ?? true,
      fullBody: options.fullBody ?? false,
      ...(options.maxSourceCharacters === undefined
        ? {}
        : { maxSourceCharacters: options.maxSourceCharacters }),
      refresh: false,
      repairStale: options.repairStale ?? true,
    }),
  );
}

// The three reads below keep the defaults of the library: their results are
// lists with a limit and carry no source.

export async function agentConfigQuery(root: string, options: Omit<QueryConfigOptions, "refresh"> = {}) {
  return compactConfigQuery(await queryProjectConfig(root, options));
}

export async function agentBridges(root: string, options: Omit<QueryBridgesOptions, "refresh"> = {}) {
  return compactBridges(await queryStructuralBridges(root, options));
}

export async function agentImpact(root: string, options: Omit<AnalyzeImpactOptions, "refresh">) {
  return compactImpact(await analyzeProjectImpact(root, options));
}
