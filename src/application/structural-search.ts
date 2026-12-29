import {
  curatedContextForPaths,
  searchGraph,
  type CuratedPathContext,
  type GraphSearchHit,
} from "../domain/query.js";
import type {
  StructuralBuildMetrics,
  StructuralSymbolSearchHit,
} from "../domain/structural.js";
import { loadGraph } from "../infrastructure/project-store.js";
import { searchStructuralSymbols, selectCalleeCruxSymbols } from "../structural/queries.js";
import { staleFilesOf } from "./indexed-source.js";
import { collectSourceEvidence } from "./source-evidence.js";
import { withStructuralIndex } from "./structure.js";
import {
  getSymbolSourceContexts,
  symbolSourceHashes,
  type StructuralSymbolSource,
} from "./structural-query.js";

export interface StructuralSymbolSearchResult {
  query: string;
  hits: StructuralSymbolSearchHit[];
  /**
   * Files whose text the read needed and that changed or went away after they
   * were indexed, those of the hits first. Their symbols are found as they
   * were indexed. Their text is left out: it was not searched for the words
   * of a Chinese, Japanese, or Korean query, and is not returned as source.
   */
  staleFiles?: string[] | undefined;
  build: StructuralBuildMetrics;
}

export interface StructuralAskOptions {
  limit?: number;
  refresh?: boolean;
  repairStale?: boolean;
  pathPrefix?: string | undefined;
  includeBody?: boolean;
  fullBody?: boolean;
  maxSourceCharacters?: number;
}

export interface StructuralAskResult extends StructuralSymbolSearchResult {
  sourceContexts: StructuralSymbolSource[];
  calleeCruxes: StructuralSymbolSource[];
  curatedNodes: GraphSearchHit[];
  curatedContext?: CuratedPathContext | undefined;
}

function curatedSources(graph: Awaited<ReturnType<typeof loadGraph>>): Map<string, string[]> {
  const curatedByPath = new Map<string, string[]>();
  for (const node of graph.nodes) {
    for (const source of node.sources) {
      const values = curatedByPath.get(source.path) ?? [];
      values.push(node.id);
      curatedByPath.set(source.path, values);
    }
  }
  return curatedByPath;
}

export async function searchProjectSymbols(
  root: string,
  query: string,
  limit = 20,
  refresh = false,
  repairStale = true,
  pathPrefix: string | null = null,
): Promise<StructuralSymbolSearchResult> {
  return withStructuralIndex(root, { refresh, repairStale }, async (index, build) => {
    const graph = await loadGraph(root);
    const stale = new Set<string>();
    const hits = searchStructuralSymbols(
      index,
      query,
      limit,
      curatedSources(graph),
      pathPrefix,
      await collectSourceEvidence(root, index, query, pathPrefix, stale),
    );
    return {
      query,
      hits,
      ...staleFilesOf(stale, hits.map((hit) => hit.symbol.path)),
      build,
    };
  });
}

export async function askProject(
  root: string,
  query: string,
  options: StructuralAskOptions = {},
): Promise<StructuralAskResult> {
  return withStructuralIndex(
    root,
    { refresh: options.refresh === true, repairStale: options.repairStale !== false },
    async (index, build) => {
      const graph = await loadGraph(root);
      const limit = Math.max(1, Math.floor(options.limit ?? 4));
      const includeBody = options.includeBody !== false;
      const stale = new Set<string>();
      const sourceEvidence = await collectSourceEvidence(
        root,
        index,
        query,
        options.pathPrefix ?? null,
        stale,
      );
      // Hits, callees, and hashes come from one view of the index; the hash
      // then guards every source read against a file that changed afterwards.
      const { hits, callees, hashes } = index.snapshot(() => {
        const candidates = searchStructuralSymbols(
          index,
          query,
          Math.min(200, limit * 3),
          curatedSources(graph),
          options.pathPrefix ?? null,
          sourceEvidence,
        );
        const specific = candidates.filter((hit) => hit.symbol.kind !== "file");
        const selected = (specific.length > 0 ? specific : candidates).slice(0, limit);
        const cruxes = includeBody ? selectCalleeCruxSymbols(index, selected, query, 2) : [];
        return {
          hits: selected,
          callees: cruxes,
          hashes: symbolSourceHashes(index, [...selected.map((hit) => hit.symbol), ...cruxes]),
        };
      });
      const totalSourceCharacters = options.maxSourceCharacters ??
        (options.fullBody === true ? 20_000 : 4_000);
      const desiredCalleeBudget = !includeBody || callees.length === 0
        ? 0
        : Math.min(1_600, Math.floor(totalSourceCharacters * 0.34));
      const calleeBudget = desiredCalleeBudget >= 80 ? desiredCalleeBudget : 0;
      const primaryBudget = totalSourceCharacters - calleeBudget;
      const curatedNodes = searchGraph(graph, query, 2);
      const curatedContext = curatedContextForPaths(graph, [
        ...hits.map((hit) => hit.symbol.path),
        ...curatedNodes.flatMap((hit) => hit.node.sources.map((source) => source.path)),
      ]) ?? undefined;
      const sourceContexts = await getSymbolSourceContexts(
        root,
        hits.map((hit) => hit.symbol),
        {
          includeBody,
          maxSourceCharacters: primaryBudget,
          ...(options.fullBody === true ? {} : { maxLinesPerSymbol: 8 }),
          query,
          repairStale: options.repairStale !== false,
        },
        hashes,
        stale,
      );
      const calleeCruxes = await getSymbolSourceContexts(
        root,
        calleeBudget === 0 ? [] : callees,
        {
          includeBody,
          maxSourceCharacters: calleeBudget,
          maxLinesPerSymbol: 8,
          query,
          repairStale: options.repairStale !== false,
        },
        hashes,
        stale,
      );
      return {
        query,
        hits,
        sourceContexts,
        calleeCruxes,
        ...staleFilesOf(stale, hits.map((hit) => hit.symbol.path)),
        curatedNodes,
        ...(curatedContext === undefined ? {} : { curatedContext }),
        build,
      };
    },
  );
}
