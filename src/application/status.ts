import { agentBootstrapStatus, type AgentBootstrapStage } from "../domain/agent-bootstrap.js";
import { loadAgentBootstrapSession } from "../infrastructure/agent-bootstrap-store.js";
import {
  loadConfig,
  loadGraph,
  loadReviewQueue,
  loadSnapshot,
} from "../infrastructure/project-store.js";
import { withStoredStructuralIndex } from "./structure.js";

export interface ProjectStatus {
  projectId: string;
  bootstrapped: boolean;
  aiBootstrapped: boolean;
  aiBootstrapStage: AgentBootstrapStage | null;
  files: number;
  nodes: number;
  edges: number;
  pendingReviews: number;
  /**
   * Files that an adapter reads and that `source.extensions` keeps out of the
   * structural index, counted by extension at its last scan. Left out when
   * there are none.
   */
  unlistedFiles?: Record<string, number> | undefined;
}

/** What the last scan left out. The index is disposable, so a broken one says nothing. */
async function storedUnlistedFiles(root: string): Promise<Record<string, number>> {
  try {
    return await withStoredStructuralIndex(root, (index) => index?.header().unlistedFiles ?? {});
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
  const unlistedFiles = await storedUnlistedFiles(root);
  return {
    projectId: config.projectId,
    bootstrapped: snapshot !== null,
    aiBootstrapped: bootstrapStatus?.stage === "complete",
    aiBootstrapStage: bootstrapStatus?.stage ?? null,
    files: snapshot?.files.length ?? 0,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    pendingReviews: queue.items.length,
    ...(Object.keys(unlistedFiles).length > 0 ? { unlistedFiles } : {}),
  };
}
