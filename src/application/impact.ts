import { curatedContextForPaths, type CuratedPathContext } from "../domain/query.js";
import type {
  StructuralBuildMetrics,
  StructuralReferenceKind,
} from "../domain/structural.js";
import { loadGraph } from "../infrastructure/project-store.js";
import { withStructuralIndex } from "./structure.js";

export type PreReviewTier = "must-review" | "verify" | "fast";

export interface ImpactCaller {
  fromSymbolId: string;
  fromName: string;
  fromPath: string;
  toSymbolId: string;
  toName: string;
  kind: StructuralReferenceKind;
  line: number;
}

export interface ImpactHotfixRisk {
  direction: "csharp-target-hotfixed" | "lua-hotfix-edited";
  luaPath: string;
  luaSymbol: string;
  targetName: string;
  targetQualifier: string | null;
  line: number;
}

export interface ImpactProtocolTouch {
  kind: "sends_proto" | "handles_proto" | "proto_definition";
  path: string;
  ownerName: string;
  protocol: string;
  line: number;
}

export interface ImpactConfigTouch {
  kind: "reads_config" | "config_table_modified";
  path: string;
  tableName: string;
  ownerName?: string | undefined;
  codeReaderCount?: number | undefined;
}

export interface ProjectImpactReport {
  changedFiles: string[];
  indexedChangedFiles: string[];
  reviewTier: PreReviewTier;
  reasons: string[];
  upstreamCallers: ImpactCaller[];
  totalUpstreamCallers: number;
  hotfixRisks: ImpactHotfixRisk[];
  protocolTouches: ImpactProtocolTouch[];
  configTouches: ImpactConfigTouch[];
  curatedContext: CuratedPathContext | null;
  build: StructuralBuildMetrics;
}

export interface AnalyzeImpactOptions {
  files: readonly string[];
  maxCallers?: number | undefined;
  refresh?: boolean | undefined;
  repairStale?: boolean | undefined;
}

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/**
 * Computes a deterministic pre-review impact and architecture compliance report
 * for a set of changed repository-relative files: upstream callers, Lua hotfix
 * overrides, protocol/config touches, locked curated nodes, invariants, and
 * governing skills.
 */
export async function analyzeProjectImpact(
  root: string,
  options: AnalyzeImpactOptions,
): Promise<ProjectImpactReport> {
  const changedFiles = [...new Set(options.files.map(normalizePath).filter(Boolean))];
  const changedSet = new Set(changedFiles);
  const maxCallers = Math.max(1, Math.min(200, Math.floor(options.maxCallers ?? 40)));

  return withStructuralIndex(
    root,
    { refresh: options.refresh === true, repairStale: options.repairStale !== false },
    async (reader, build) => {
      let curatedContext: CuratedPathContext | null = null;
      try {
        const graph = await loadGraph(root);
        curatedContext = curatedContextForPaths(graph, changedFiles);
      } catch {
        curatedContext = null;
      }

      const analyzed = reader.snapshot(() => {
        const indexedChangedFiles: string[] = [];
        const changedSymbolIds: string[] = [];
        const changedSymbolById = new Map<string, { qualifiedName: string; path: string; kind: string }>();
        const hotfixRisks: ImpactHotfixRisk[] = [];
        const protocolTouches: ImpactProtocolTouch[] = [];
        const configTouches: ImpactConfigTouch[] = [];
        const seenHotfix = new Set<string>();
        const seenProto = new Set<string>();
        const seenConfig = new Set<string>();

        for (const path of changedFiles) {
          const indexed = reader.file(path);
          if (indexed === null) continue;
          indexedChangedFiles.push(path);
          const contribution = reader.contribution(path);
          if (contribution === null) continue;

          const ownerNames = new Map(contribution.symbols.map((s) => [s.id, s.qualifiedName]));
          for (const symbol of contribution.symbols) {
            changedSymbolIds.push(symbol.id);
            changedSymbolById.set(symbol.id, {
              qualifiedName: symbol.qualifiedName,
              path: symbol.path,
              kind: symbol.kind,
            });
          }

          if (contribution.language === "proto") {
            for (const symbol of contribution.symbols) {
              if (symbol.kind === "record" || symbol.kind === "method") {
                const key = `proto_definition|${path}|${symbol.name}`;
                if (!seenProto.has(key)) {
                  seenProto.add(key);
                  protocolTouches.push({
                    kind: "proto_definition",
                    path,
                    ownerName: symbol.qualifiedName,
                    protocol: symbol.name,
                    line: symbol.span.startLine,
                  });
                }
              }
            }
          }

          const tableSymbols = contribution.symbols.filter(
            (s) => s.kind === "sheet" || s.kind === "table",
          );
          for (const tableSym of tableSymbols) {
            const key = `config_table_modified|${path}|${tableSym.name}`;
            if (!seenConfig.has(key)) {
              seenConfig.add(key);
              const readers = reader.referencesByKind(["reads_config"], tableSym.name, 100);
              configTouches.push({
                kind: "config_table_modified",
                path,
                tableName: tableSym.name,
                codeReaderCount: readers.length,
              });
            }
          }

          for (const ref of contribution.references) {
            const ownerName = ownerNames.get(ref.ownerSymbolId) ?? ref.ownerSymbolId;
            if (ref.kind === "hotfixes") {
              const key = `lua|${path}|${ref.targetQualifier ?? ref.targetName}|${ref.line}`;
              if (!seenHotfix.has(key)) {
                seenHotfix.add(key);
                hotfixRisks.push({
                  direction: "lua-hotfix-edited",
                  luaPath: path,
                  luaSymbol: ownerName,
                  targetName: ref.targetName,
                  targetQualifier: ref.targetQualifier,
                  line: ref.line,
                });
              }
            } else if (ref.kind === "sends_proto" || ref.kind === "handles_proto") {
              const key = `${ref.kind}|${path}|${ref.targetName}|${ref.line}`;
              if (!seenProto.has(key)) {
                seenProto.add(key);
                protocolTouches.push({
                  kind: ref.kind,
                  path,
                  ownerName,
                  protocol: ref.targetName,
                  line: ref.line,
                });
              }
            } else if (ref.kind === "reads_config") {
              const key = `reads_config|${path}|${ref.targetName}`;
              if (!seenConfig.has(key)) {
                seenConfig.add(key);
                configTouches.push({
                  kind: "reads_config",
                  path,
                  tableName: ref.targetName,
                  ownerName,
                });
              }
            }
          }
        }

        const incomingEdges = changedSymbolIds.length > 0 ? reader.edgesTo(changedSymbolIds) : [];
        const callerIds = [...new Set(incomingEdges.map((e) => e.from))];
        const callerSymbols = callerIds.length > 0 ? reader.symbolsById(callerIds) : new Map();

        const upstreamCallers: ImpactCaller[] = [];
        const seenCallerEdge = new Set<string>();
        for (const edge of incomingEdges) {
          const fromSym = callerSymbols.get(edge.from);
          const toSym = changedSymbolById.get(edge.to);
          if (fromSym === undefined || toSym === undefined) continue;
          if (edge.kind === "hotfixes") {
            const key = `cs|${fromSym.path}|${toSym.qualifiedName}|${edge.line}`;
            if (!seenHotfix.has(key)) {
              seenHotfix.add(key);
              hotfixRisks.push({
                direction: "csharp-target-hotfixed",
                luaPath: fromSym.path,
                luaSymbol: fromSym.qualifiedName,
                targetName: toSym.qualifiedName,
                targetQualifier: `cs::${toSym.qualifiedName}`,
                line: edge.line,
              });
            }
          }
          if (changedSet.has(fromSym.path)) continue;
          const dedup = `${edge.from}|${edge.to}|${edge.kind}|${edge.line}`;
          if (seenCallerEdge.has(dedup)) continue;
          seenCallerEdge.add(dedup);
          upstreamCallers.push({
            fromSymbolId: edge.from,
            fromName: fromSym.qualifiedName,
            fromPath: fromSym.path,
            toSymbolId: edge.to,
            toName: toSym.qualifiedName,
            kind: edge.kind,
            line: edge.line,
          });
        }

        upstreamCallers.sort(
          (a, b) => a.fromPath.localeCompare(b.fromPath) || a.line - b.line,
        );

        return {
          indexedChangedFiles,
          upstreamCallers,
          hotfixRisks,
          protocolTouches,
          configTouches,
        };
      });

      const reasons: string[] = [];
      const lockedNodes = (curatedContext?.nodes ?? []).filter((n) => n.locked);
      const invariants = curatedContext?.invariants ?? [];
      const modifiedConfigsWithReaders = analyzed.configTouches.filter(
        (c) => c.kind === "config_table_modified" && (c.codeReaderCount ?? 0) > 0,
      );

      if (lockedNodes.length > 0) {
        reasons.push(
          `Touched locked architecture node(s): ${lockedNodes.map((n) => n.name).join(", ")}.`,
        );
      }
      if (invariants.length > 0) {
        reasons.push(
          `Subject to ${invariants.length} architectural invariant(s): ${invariants.map((i) => i.name).join(", ")}.`,
        );
      }
      if (analyzed.hotfixRisks.length > 0) {
        reasons.push(
          `Intersects ${analyzed.hotfixRisks.length} xLua hotfix override boundary(ies).`,
        );
      }
      if (analyzed.protocolTouches.length > 0) {
        reasons.push(
          `Touches ${analyzed.protocolTouches.length} protocol anchor(s): ${[...new Set(analyzed.protocolTouches.map((p) => p.protocol))].slice(0, 5).join(", ")}.`,
        );
      }
      if (modifiedConfigsWithReaders.length > 0) {
        reasons.push(
          `Modifies configuration table(s) actively read by code: ${modifiedConfigsWithReaders.map((c) => c.tableName).join(", ")}.`,
        );
      }
      if (analyzed.upstreamCallers.length >= 5) {
        reasons.push(`High fan-in: ${analyzed.upstreamCallers.length} external callers depend on changed symbols.`);
      } else if (analyzed.upstreamCallers.length > 0) {
        reasons.push(`${analyzed.upstreamCallers.length} external caller(s) depend on changed symbols.`);
      }
      if ((curatedContext?.skills.length ?? 0) > 0) {
        reasons.push(`Governed by skill(s): ${curatedContext!.skills.join(", ")}.`);
      }

      let reviewTier: PreReviewTier = "fast";
      if (
        lockedNodes.length > 0 ||
        invariants.length > 0 ||
        analyzed.hotfixRisks.length > 0 ||
        analyzed.protocolTouches.length > 0 ||
        modifiedConfigsWithReaders.length > 0 ||
        analyzed.upstreamCallers.length >= 5
      ) {
        reviewTier = "must-review";
      } else if (
        analyzed.upstreamCallers.length > 0 ||
        (curatedContext?.nodes.length ?? 0) > 0 ||
        analyzed.configTouches.length > 0 ||
        changedFiles.length > 2
      ) {
        reviewTier = "verify";
      } else if (reasons.length === 0) {
        reasons.push("Isolated change with no external callers, hotfix hooks, protocols, or locked architecture nodes.");
      }

      return {
        changedFiles,
        indexedChangedFiles: analyzed.indexedChangedFiles,
        reviewTier,
        reasons,
        upstreamCallers: analyzed.upstreamCallers.slice(0, maxCallers),
        totalUpstreamCallers: analyzed.upstreamCallers.length,
        hotfixRisks: analyzed.hotfixRisks,
        protocolTouches: analyzed.protocolTouches,
        configTouches: analyzed.configTouches,
        curatedContext,
        build,
      };
    },
  );
}
