import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createDefaultConfig, normalizeExtension } from "../domain/config.js";
import { createEmptyGraph } from "../domain/graph.js";
import type { ProjectConfig } from "../domain/model.js";
import type { LeftOutFiles } from "../domain/structural.js";
import {
  addSourceExtensions,
  ensureLocalStateIgnored,
  fileExists,
  loadConfig,
  loadGraph,
  saveConfig,
  saveGraph,
} from "../infrastructure/project-store.js";
import { projectLayout } from "../infrastructure/layout.js";
import { scanExcludedSources } from "../infrastructure/repository-scanner.js";
import { insideGitWorkTree } from "../infrastructure/repository-state.js";
import { pathMayHaveStructure } from "../structural/freshness.js";
import { leftOutFiles } from "./structure.js";

export interface InitializeResult extends Pick<LeftOutFiles, "excludedFiles" | "excludedFilesTruncated"> {
  root: string;
  projectId: string;
  createdConfig: boolean;
  createdGraph: boolean;
  /** The requested extensions that `source.extensions` did not list before. */
  addedExtensions: string[];
  /**
   * Whether the `.gitignore` of the root names the local state. False for a
   * root outside Git, where no such file is written.
   */
  localStateIgnored: boolean;
}

export interface InitializeOptions {
  /**
   * Extensions to list in `source.extensions`, for a project whose
   * configuration is older than the adapter that reads them. They are never
   * added unasked: the list also decides which files a sync puts up for
   * review and an AI bootstrap may disclose.
   */
  addExtensions?: readonly string[] | undefined;
}

/**
 * What the names of excluded directories keep out of the index that is not
 * built yet. A tree that cannot be read says nothing here; the build says
 * what is wrong with it.
 */
async function excludedByName(root: string, git: boolean): Promise<LeftOutFiles> {
  try {
    const { source } = await loadConfig(root);
    const { files, truncated } = await scanExcludedSources(root, source, {
      include: pathMayHaveStructure,
      git,
    });
    return leftOutFiles({ excludedFiles: files, excludedFilesTruncated: truncated });
  } catch {
    return {};
  }
}

export async function initializeProject(
  root: string,
  options: InitializeOptions = {},
): Promise<InitializeResult> {
  const absoluteRoot = resolve(root);
  // Checked before anything is written.
  const extensions = (options.addExtensions ?? []).map(normalizeExtension);
  const rootStat = await stat(absoluteRoot);
  if (!rootStat.isDirectory()) throw new Error(`Project root is not a directory: ${absoluteRoot}`);

  const layout = projectLayout(absoluteRoot);
  const hasConfig = await fileExists(layout.configFile);
  const hasGraph = await fileExists(layout.graphFile);
  let config: ProjectConfig;

  if (hasConfig) {
    config = await loadConfig(absoluteRoot);
  } else {
    config = createDefaultConfig(basename(absoluteRoot));
    await saveConfig(absoluteRoot, config);
  }

  if (hasGraph) {
    const graph = await loadGraph(absoluteRoot);
    if (graph.projectId !== config.projectId) {
      throw new Error(
        `Project identity mismatch: config=${config.projectId}, graph=${graph.projectId}`,
      );
    }
  } else {
    await saveGraph(absoluteRoot, createEmptyGraph(config.projectId));
  }

  const addedExtensions = await addSourceExtensions(absoluteRoot, extensions);
  const git = await insideGitWorkTree(absoluteRoot);
  if (git) await ensureLocalStateIgnored(absoluteRoot);
  return {
    root: absoluteRoot,
    projectId: config.projectId,
    createdConfig: !hasConfig,
    createdGraph: !hasGraph,
    addedExtensions,
    localStateIgnored: git,
    ...await excludedByName(absoluteRoot, git),
  };
}
