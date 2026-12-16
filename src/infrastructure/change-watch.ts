import { readdirSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  compileDirectoryExclusions,
  isPathExcludedByDirectory,
  type DirectoryExclusionRules,
} from "../domain/config.js";
import { ignoredBy, ignoredWithAncestors, type IgnoreScope } from "../domain/ignore-rules.js";

/**
 * When the operating system last reported a change that may matter to an
 * index of one tree, kept by watching the tree.
 *
 * A process that answers many reads can ask this instead of checking every
 * indexed file each time. It is only a witness: whoever uses it still checks
 * the tree itself now and then, and stops using a watch that missed a change.
 * Times are `performance.now()` values.
 */
export interface ChangeWatch {
  /** When the watch began. Nothing earlier is known to it. */
  readonly startedAt: number;
  /** When the last change that may matter was reported; before any, negative infinity. */
  lastChangeAt(): number;
  /**
   * When the last change was reported that may have added, removed, or
   * renamed an entry, or when events were last lost. Content edits do not
   * count.
   */
  lastShapeChangeAt(): number;
  /** False once the watch failed, was closed, or no longer covers the tree. */
  alive(): boolean;
  close(): void;
}

export interface ChangeWatchOptions {
  /** Names of directories whose contents never matter, in any letter case. */
  excludeDirectories: Iterable<string>;
  /** Whether a change to the content of a file with this name matters. */
  indexable: (name: string) => boolean;
  /**
   * The rules of the ignore files in the root, when a scan of the tree
   * follows them. Nothing below a directory they ignore matters.
   */
  ignoreRules?: IgnoreScope | null | undefined;
}

export type ChangeWatchFactory = (root: string, options: ChangeWatchOptions) => ChangeWatch | null;

// The index lives inside the tree it describes; writing it must not count.
const ALWAYS_EXCLUDED = [".semantic-trellis", ".git"];
// New content of one of these changes which files a scan finds.
const RULE_FILES = new Set([".gitignore", ".ignore", ".rgignore"]);

export type ChangeKind = "none" | "content" | "shape";

/**
 * What one reported event may change in an index of the tree. `name` is the
 * path below the root, with either kind of slash.
 *
 * - An event without a name means the watch lost events; anything may have
 *   changed, the set of files included.
 * - Nothing below an excluded directory matters, and nothing that the given
 *   ignore rules ignore: a directory above the path, or the path itself
 *   whatever kind of entry it is.
 * - `rename` is how a created, removed, or renamed entry is reported. It may
 *   be a directory that carries source files with it, and a moved directory
 *   is reported without its files, so every such event may change the set of
 *   files.
 * - `change` is new content. It matters for a file that can be indexed, and
 *   for a `.gitignore`, an `.ignore`, or an `.rgignore`, which are part of
 *   the stamp of the tree.
 */
export function classifyChange(
  eventType: string,
  name: string | null,
  excluded: ReadonlySet<string> | DirectoryExclusionRules,
  indexable: (name: string) => boolean,
  ignoreRules: IgnoreScope | null = null,
): ChangeKind {
  if (name === null || name === "") return "shape";
  const path = name.replace(/\\/g, "/");
  const rules: DirectoryExclusionRules = "names" in excluded
    ? excluded
    : compileDirectoryExclusions(excluded);
  if (isPathExcludedByDirectory(path, rules)) return "none";
  const segments = path.split("/");
  if (ignoredWithAncestors(ignoreRules, path)) return "none";
  if (eventType === "rename") return "shape";
  if (RULE_FILES.has(segments[segments.length - 1] ?? "")) return "shape";
  return indexable(path) ? "content" : "none";
}

/**
 * Only Windows is supported. Its recursive watch is one handle for a whole
 * subtree, reports a change before the write that caused it returns, and
 * reports lost events as an event without a name; that was measured
 * (ADR 0033). Other platforms batch or emulate recursive watching and were
 * not measured.
 */
export function supportsChangeWatch(platform: string = process.platform): boolean {
  return platform === "win32";
}

/**
 * Watches the tree, or returns null where that is not supported.
 *
 * The root is watched for its own entries only, and each directory in it that
 * a scan would enter is watched with its subtree. An excluded directory in the
 * root is therefore not watched at all, and neither is one that the ignore
 * rules of the root ignore. That matters: the index is stored in one, and
 * every read creates and removes files next to it, which a watch of the
 * whole tree would report again and again. A build or cache directory in the
 * root, and the scratch directory of another tool, stay silent in the same
 * way.
 *
 * When an entry of the root itself is created, removed, or renamed, the set
 * of watched directories may be wrong, so the watch ends; a new one is
 * started for the tree as it then is.
 */
export const watchChanges: ChangeWatchFactory = (root, options) => {
  if (!supportsChangeWatch()) return null;
  const excluded = compileDirectoryExclusions([...options.excludeDirectories, ...ALWAYS_EXCLUDED]);
  const watchers: FSWatcher[] = [];
  let lastChangeAt = Number.NEGATIVE_INFINITY;
  let lastShapeChangeAt = Number.NEGATIVE_INFINITY;
  let alive = true;
  const close = (): void => {
    alive = false;
    for (const watcher of watchers.splice(0)) watcher.close();
  };
  const ignoreRules = options.ignoreRules ?? null;
  const report = (eventType: string, path: string | null): ChangeKind => {
    const kind = classifyChange(eventType, path, excluded, options.indexable, ignoreRules);
    if (kind === "none") return kind;
    lastChangeAt = performance.now();
    if (kind === "shape") lastShapeChangeAt = lastChangeAt;
    return kind;
  };
  const text = (name: string | Buffer | null): string | null =>
    typeof name === "string" ? name : name === null ? null : name.toString("utf8");
  // Not persistent: a watch alone does not keep the process running.
  const start = (
    directory: string,
    recursive: boolean,
    listener: (eventType: string, name: string | null) => void,
  ): void => {
    const watcher = watch(directory, { recursive, persistent: false });
    watcher.on("change", (eventType, name) => listener(eventType, text(name)));
    watcher.on("error", close);
    watchers.push(watcher);
  };

  let startedAt: number;
  try {
    // The root first, so an entry created while the others start is reported.
    start(root, false, (eventType, name) => {
      if (report(eventType, name) === "shape") close();
    });
    startedAt = performance.now();
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (isPathExcludedByDirectory(entry.name, excluded)) continue;
      if (ignoredBy(ignoreRules, entry.name, true)) continue;
      start(join(root, entry.name), true, (eventType, name) => {
        report(eventType, name === null ? null : `${entry.name}/${name}`);
      });
    }
  } catch {
    close();
    return null;
  }
  return {
    startedAt,
    lastChangeAt: () => lastChangeAt,
    lastShapeChangeAt: () => lastShapeChangeAt,
    alive: () => alive,
    close,
  };
};
