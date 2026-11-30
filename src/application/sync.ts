import { createReviewItems, meaningfulReviewCount, mergeReviewQueue } from "../domain/review.js";
import type { ReviewStructure } from "../domain/review.js";
import { createSnapshot, diffSnapshots } from "../domain/snapshot.js";
import type { FileChangeKind } from "../domain/model.js";
import { scanRepository } from "../infrastructure/repository-scanner.js";
import {
  loadConfig,
  loadGraph,
  loadReviewQueue,
  loadSnapshot,
  saveReviewQueue,
  saveSnapshot,
} from "../infrastructure/project-store.js";
import { collectReviewStructure } from "../structural/review-structure.js";
import { buildStructuralIndex, withStoredStructuralIndex } from "./structure.js";

export interface SyncResult {
  files: number;
  changes: number;
  byKind: Record<FileChangeKind, number>;
  pendingReviews: number;
  fullAuditRecommended: boolean;
}

/** The stored structural facts of the changed paths, or null without an index. */
function storedReviewStructure(root: string, paths: string[]): Promise<ReviewStructure | null> {
  return withStoredStructuralIndex(root, (index) =>
    index === null || !index.header().complete ? null : collectReviewStructure(index, paths),
  );
}

export async function syncProject(root: string): Promise<SyncResult> {
  const previous = await loadSnapshot(root);
  if (previous === null) {
    throw new Error("Project has no snapshot. Run `strellis bootstrap` first.");
  }

  const config = await loadConfig(root);
  const graph = await loadGraph(root);
  const current = createSnapshot(await scanRepository(root, config.source, {
    previousFiles: previous.files,
  }));
  const changes = diffSnapshots(previous, current);
  const changedPaths = changes.map((change) => change.path);
  // The build replaces the stored rows of changed files, so their previous
  // structure is read before it runs.
  const previousStructure = changes.length === 0
    ? null
    : await storedReviewStructure(root, changedPaths);
  if (changes.length > 0) await buildStructuralIndex(root);
  const nextStructure = changes.length === 0
    ? null
    : await storedReviewStructure(root, changedPaths);
  const currentQueue = await loadReviewQueue(root);
  const incoming = createReviewItems(changes, graph, previousStructure, nextStructure);
  const queue = mergeReviewQueue(currentQueue, incoming);

  await saveReviewQueue(root, queue);
  await saveSnapshot(root, current);

  const byKind: Record<FileChangeKind, number> = { added: 0, changed: 0, removed: 0 };
  for (const change of changes) byKind[change.kind] += 1;
  const baseline = Math.max(previous.files.length, 1);

  return {
    files: current.files.length,
    changes: changes.length,
    byKind,
    pendingReviews: queue.items.length,
    fullAuditRecommended: meaningfulReviewCount(incoming) / baseline >= config.maintenance.fullAuditChangeRatio,
  };
}
