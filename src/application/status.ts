import { agentBootstrapStatus, type AgentBootstrapStage } from "../domain/agent-bootstrap.js";
import type { LeftOutFiles } from "../domain/structural.js";
import { loadAgentBootstrapSession } from "../infrastructure/agent-bootstrap-store.js";
import {
  loadConfig,
  loadGraph,
  loadReviewQueue,
  loadSnapshot,
} from "../infrastructure/project-store.js";
import { leftOutFiles, withStoredStructuralIndex } from "./structure.js";

export interface ProjectStatus extends LeftOutFiles {
  projectId: string;
  bootstrapped: boolean;
  aiBootstrapped: boolean;
  aiBootstrapStage: AgentBootstrapStage | null;
  files: number;
  nodes: number;
  edges: number;
  pendingReviews: number;
}

/** What the last scan left out. The index is disposable, so a broken one says nothing. */
async function storedLeftOutFiles(root: string): Promise<LeftOutFiles> {
  try {
    return await withStoredStructuralIndex(root, (index) =>
      index === null ? {} : leftOutFiles(index.header()));
  } catch {
    return {};
  }
}

export async function projectStatus(root: string): Promise<ProjectStatus> {
  const config = await loadConfig(root);
  const graph = await loadGraph(root);
  const snapshot = await loadSnapshot(root);
  const queue = await loadReviewQueue(root);
  const bootstrapSession = await loadAgentBootstrapSession(root);
  const bootstrapStatus = bootstrapSession === null ? null : agentBootstrapStatus(bootstrapSession);
  return {
    projectId: config.projectId,
    bootstrapped: snapshot !== null,
    aiBootstrapped: bootstrapStatus?.stage === "complete",
    aiBootstrapStage: bootstrapStatus?.stage ?? null,
    files: snapshot?.files.length ?? 0,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    pendingReviews: queue.items.length,
    ...await storedLeftOutFiles(root),
  };
}
