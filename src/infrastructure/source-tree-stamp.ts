import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { compileDirectoryExclusions, isPathExcludedByDirectory } from "../domain/config.js";
import { ignoredBy, parseIgnoreRules, type IgnoreScope } from "../domain/ignore-rules.js";
import { incrementalDigest } from "./digest.js";

const WALK_CONCURRENCY = 16;
/** Git never lists what is inside its own directory. */
const GIT_DIRECTORY = ".git";
/** Its content decides which paths Git reports, so it is stamped by stat. */
const IGNORE_FILE = ".gitignore";
/**
 * The files whose rules a walk without Git follows, as ripgrep does: a tree
 * that no Git describes says in them what a search should skip. The rules of
 * a later name are asked before those of an earlier one.
 */
export const IGNORE_RULE_FILES: readonly string[] = [".ignore", ".rgignore"];

/**
 * The rules of the ignore files in one directory, on top of those that hold
 * above it. A file that cannot be read gives no rules.
 */
export async function ignoreScopeOf(
  absolute: string,
  relative: string,
  names: readonly string[],
  parent: IgnoreScope | null,
): Promise<IgnoreScope | null> {
  let scope = parent;
  for (const name of names) {
    let text: string;
    try {
      text = await readFile(join(absolute, name), "utf8");
    } catch {
      continue;
    }
    const rules = parseIgnoreRules(text);
    if (rules.length > 0) scope = { base: relative, rules, parent: scope };
  }
  return scope;
}

/** A directory of the tree and the ignore rules that hold in it from above. */
export interface SourceTreeDirectory {
  /** Repository-relative with forward slashes; empty for the root. */
  relative: string;
  scope: IgnoreScope | null;
}

/** An entry of an entered directory that is not itself a directory. */
export interface SourceTreeFile {
  absolutePath: string;
  /** Repository-relative with forward slashes. */
  relativePath: string;
  entry: Dirent;
}

export interface SourceTreeStampOptions {
  /** Directory names that a source scan does not enter, compared without case. */
  excludeDirectories: Iterable<string>;
  /** Whether a file with this name could add a file to the index. */
  indexable: (name: string) => boolean;
  /**
   * Follow the rules of the `.ignore` and `.rgignore` files of the tree: a
   * directory they ignore is not entered and a file they ignore is not seen.
   * For a tree that Git does not describe; with Git, Git says which files
   * exist, and a walk that skipped more would miss a file Git reports.
   */
  ignoreFiles?: boolean | undefined;
  /** The walk gives up when the tree has more directories than this. */
  maxDirectories?: number | undefined;
  /** Receives every entry that is not a directory, in no defined order. */
  onFile?: ((file: SourceTreeFile) => void) | undefined;
  /**
   * Receives, in no defined order, every directory that is not entered only
   * because it is excluded. One that an ignore file names as well is not.
   */
  onExcluded?: ((directory: SourceTreeDirectory) => void) | undefined;
}

export interface SourceTreeStamp {
  /**
   * Changes when a subdirectory, an indexable file, or a `.gitignore` is
   * created, removed, or renamed in any entered directory, and when a
   * `.gitignore` changes its size or modification time. A walk that follows
   * ignore files treats them like a `.gitignore` here, and does not count an
   * indexable file they ignore.
   */
  digest: string;
  /** Directories that were read, the root included. */
  directories: number;
  durationMs: number;
  /** `performance.now()` when the last directory had been read. */
  endedAt: number;
}

interface PendingDirectory extends SourceTreeDirectory {
  absolute: string;
}

/**
 * Reads the directories a source scan enters and stamps them.
 *
 * A directory is entered unless its name is excluded or it is a symbolic
 * link. For each one the stamp digests the names of its subdirectories, the
 * names of the files that could be indexed, and the size and modification
 * time of its `.gitignore`. Files that cannot be indexed do not change it.
 * With `ignoreFiles`, a directory or file that an `.ignore` or `.rgignore`
 * of the tree ignores is treated as if it were not there, except that the
 * name of an ignored directory is still part of the stamp.
 *
 * Returns null when the tree has more than `maxDirectories` directories; the
 * walk reads at most that many before it gives up. Rejects when a directory
 * cannot be read.
 */
export async function walkSourceTree(
  root: string,
  options: SourceTreeStampOptions,
): Promise<SourceTreeStamp | null> {
  const started = performance.now();
  const excluded = compileDirectoryExclusions([...options.excludeDirectories, GIT_DIRECTORY]);
  const maxDirectories = options.maxDirectories ?? Number.POSITIVE_INFINITY;
  const ruleFiles = options.ignoreFiles === true ? IGNORE_RULE_FILES : [];
  const pending: PendingDirectory[] = [{ absolute: root, relative: "", scope: null }];
  const records: string[] = [];
  let directories = 1;
  let tooLarge = false;
  let failure: { error: unknown } | null = null;

  const visit = async (directory: PendingDirectory): Promise<void> => {
    const entries = await readdir(directory.absolute, { withFileTypes: true });
    const names: string[] = [];
    // The rules of this directory hold for its own entries too, so they are
    // read before any entry is looked at.
    const present = ruleFiles.filter((name) =>
      entries.some((entry) => entry.name === name && entry.isFile()));
    const scope = present.length === 0
      ? directory.scope
      : await ignoreScopeOf(directory.absolute, directory.relative, present, directory.scope);
    for (const entry of entries) {
      const relative = directory.relative === "" ? entry.name : `${directory.relative}/${entry.name}`;
      // A symbolic link or junction is not a directory here, as in a scan.
      if (entry.isDirectory()) {
        names.push(`d:${entry.name}`);
        if (scope !== null && ignoredBy(scope, relative, true)) continue;
        if (isPathExcludedByDirectory(relative, excluded)) {
          options.onExcluded?.({ relative, scope });
          continue;
        }
        directories += 1;
        if (directories > maxDirectories) {
          tooLarge = true;
          return;
        }
        pending.push({ absolute: join(directory.absolute, entry.name), relative, scope });
        continue;
      }
      if (entry.name === IGNORE_FILE || present.includes(entry.name)) {
        const fileStat = await stat(join(directory.absolute, entry.name));
        names.push(`i:${entry.name}:${fileStat.size}:${fileStat.mtimeMs}`);
      } else if (scope !== null && ignoredBy(scope, relative, false)) {
        continue;
      } else if (options.indexable(entry.name)) {
        names.push(`f:${entry.name}`);
      }
      options.onFile?.({ absolutePath: join(directory.absolute, entry.name), relativePath: relative, entry });
    }
    names.sort();
    // A NUL cannot occur in a name, so it separates the parts unambiguously.
    records.push(`${directory.relative}\0${names.join("\0")}`);
  };

  await new Promise<void>((finished) => {
    let active = 0;
    const pump = (): void => {
      while (!tooLarge && failure === null && active < WALK_CONCURRENCY) {
        const directory = pending.pop();
        if (directory === undefined) break;
        active += 1;
        visit(directory)
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .then(() => {
            active -= 1;
            pump();
          });
      }
      if (active === 0) finished();
    };
    pump();
  });
  const failed = failure as { error: unknown } | null;
  if (failed !== null) throw failed.error;
  if (tooLarge) return null;

  // Directories finish in any order; sorting makes the digest repeatable.
  records.sort();
  const digest = incrementalDigest();
  for (const record of records) digest.update(`${record}\0\0`);
  const endedAt = performance.now();
  return {
    digest: digest.digest(),
    directories,
    durationMs: endedAt - started,
    endedAt,
  };
}

/**
 * Stamps the source tree for a freshness probe. Returns null when the tree
 * cannot be stamped: it has more than `maxDirectories` directories, or a
 * directory cannot be read.
 */
export async function stampSourceTree(
  root: string,
  options: SourceTreeStampOptions,
): Promise<SourceTreeStamp | null> {
  try {
    return await walkSourceTree(root, options);
  } catch {
    return null;
  }
}
