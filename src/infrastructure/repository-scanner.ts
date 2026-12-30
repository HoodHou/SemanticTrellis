import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  compileDirectoryExclusions,
  directoryExcludedByName,
  isPathExcludedByDirectory,
  type DirectoryExclusionRules,
} from "../domain/config.js";
import { ignoredBy } from "../domain/ignore-rules.js";
import type { FileRecord, SourcePolicy } from "../domain/model.js";
import {
  IGNORE_RULE_FILES,
  ignoreScopeOf,
  walkSourceTree,
  type SourceTreeDirectory,
  type SourceTreeStamp,
} from "./source-tree-stamp.js";
import { decodeSourceText } from "./text-decoder.js";

const execFileAsync = promisify(execFile);

/** Files whose metadata is read at the same time. */
const METADATA_CONCURRENCY = 32;
/** Directories listed at the same time while the files nearest the root are looked for. */
const LISTING_CONCURRENCY = 16;
/** Directories listed before it is looked whether enough files were found. */
const LISTING_BATCH = 64;
/**
 * Directories read without Git to count what the excluded ones hold: in one
 * of them, whose first levels show what it is, and in all of them together.
 */
const READ_IN_ONE_EXCLUDED = 100;
const READ_IN_ALL_EXCLUDED = 1_000;
/** Excluded directories that a scan names. */
const EXCLUDED_NAMED = 20;

interface Candidate {
  absolutePath: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
}

function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** The source policy with its lookups built once for a whole scan. */
interface ScanPolicy {
  excludedDirectories: DirectoryExclusionRules;
  rawExcludeDirectories: readonly string[];
  extensions: ReadonlySet<string>;
  maxFileBytes: number;
  /**
   * Skip paths with another extension before reading their metadata. An
   * inventory needs every artifact; a source scan needs only eligible ones.
   */
  sourcesOnly: boolean;
  /** Narrows a source scan further, also before any metadata is read. */
  include: ((relativePath: string) => boolean) | null;
  /** The file names that a walk without Git records in its tree stamp. */
  stamped: (name: string) => boolean;
  /** Counts, by extension, the files that only their extension keeps out. */
  unlisted: Map<string, number>;
  /** Collects what the names of directories keep out, when the caller asks for it. */
  excluded: ExcludedFiles | null;
}

interface ExcludedFiles {
  /** How many files the scan would take from each directory that its name excludes. */
  counts: Map<string, number>;
  /** The excluded directories that a walk met, in no defined order. */
  met: SourceTreeDirectory[];
}

function scanPolicy(
  policy: SourcePolicy,
  sourcesOnly: boolean,
  include: ((relativePath: string) => boolean) | null = null,
  stamped: (name: string) => boolean = () => false,
  excluded: ExcludedFiles | null = null,
): ScanPolicy {
  return {
    excludedDirectories: compileDirectoryExclusions(policy.excludeDirectories),
    rawExcludeDirectories: policy.excludeDirectories,
    extensions: new Set(policy.extensions.map((extension) => extension.toLowerCase())),
    maxFileBytes: policy.maxFileBytes,
    sourcesOnly,
    include,
    stamped,
    unlisted: new Map(),
    excluded,
  };
}

function directoryAllowed(relativePath: string, policy: ScanPolicy): boolean {
  return !isPathExcludedByDirectory(relativePath, policy.excludedDirectories);
}

function extensionAllowed(relativePath: string, policy: ScanPolicy): boolean {
  return policy.extensions.has(extname(relativePath).toLowerCase());
}

/** Whether the scan wants this file at all; decided from the path alone. */
function wanted(relativePath: string, policy: ScanPolicy): boolean {
  if (!policy.sourcesOnly) return true;
  const extension = extname(relativePath).toLowerCase();
  if (!policy.extensions.has(extension)) {
    policy.unlisted.set(extension, (policy.unlisted.get(extension) ?? 0) + 1);
    return false;
  }
  return included(relativePath, policy);
}

function included(relativePath: string, policy: ScanPolicy): boolean {
  return policy.include === null || policy.include(relativePath);
}

/** Counts a file that Git names for the directory whose name keeps it out. */
function countExcluded(relativePath: string, policy: ScanPolicy): void {
  if (policy.excluded === null || !extensionAllowed(relativePath, policy)) return;
  if (!included(relativePath, policy)) return;
  const directory = directoryExcludedByName(relativePath, policy.excludedDirectories);
  if (directory === null) return;
  const { counts } = policy.excluded;
  counts.set(directory, (counts.get(directory) ?? 0) + 1);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function gitVisiblePaths(root: string): Promise<string[] | null> {
  try {
    const result = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return result.stdout.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

async function collectGitCandidates(
  root: string,
  paths: string[],
  policy: ScanPolicy,
): Promise<Candidate[]> {
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const candidates = await mapWithConcurrency(paths, METADATA_CONCURRENCY, async (gitPath): Promise<Candidate | null> => {
    const relativePath = toPosixPath(gitPath);
    if (!directoryAllowed(relativePath, policy)) {
      countExcluded(relativePath, policy);
      return null;
    }
    if (!wanted(relativePath, policy)) return null;
    const absolutePath = resolve(root, gitPath);
    if (absolutePath !== root && !absolutePath.startsWith(rootPrefix)) return null;
    try {
      const fileStat = await lstat(absolutePath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        return null;
      }
      return {
        absolutePath,
        relativePath,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      };
    } catch {
      // A tracked file deleted in the worktree is still returned by --cached.
      return null;
    }
  });
  return candidates.filter((candidate): candidate is Candidate => candidate !== null);
}

/** A wanted file met by the walk. */
interface WalkEntry {
  absolutePath: string;
  /** Repository-relative with forward slashes. */
  relativePath: string;
}

interface WalkedFiles {
  found: WalkEntry[];
  tree: SourceTreeStamp;
}

/**
 * Lists the wanted regular files below the root when Git does not name them,
 * and stamps the directories it reads on the way.
 *
 * Several directories are listed at once, so the result has no defined order.
 * Symbolic links are not followed, excluded directories are not entered, and
 * what an `.ignore` or `.rgignore` of the tree ignores is left out.
 * The stamp describes exactly the listings the files were taken from.
 */
async function walkWantedFiles(root: string, policy: ScanPolicy): Promise<WalkedFiles> {
  const found: WalkEntry[] = [];
  const tree = await walkSourceTree(root, {
    excludeDirectories: policy.rawExcludeDirectories,
    indexable: policy.stamped,
    // Git does not name the files of this tree; its ignore files say what to skip.
    ignoreFiles: true,
    onFile: ({ absolutePath, relativePath, entry }) => {
      if (entry.isSymbolicLink()) return;
      // An excluded name or path is skipped as a directory and as a file, as Git paths are.
      if (isPathExcludedByDirectory(relativePath, policy.excludedDirectories)) return;
      if (entry.isFile() && wanted(relativePath, policy)) found.push({ absolutePath, relativePath });
    },
    onExcluded: (directory) => policy.excluded?.met.push(directory),
  });
  // Only a walk with a directory limit returns null.
  if (tree === null) throw new Error("The source tree could not be walked: " + root);
  return { found, tree };
}

interface WalkedCandidates {
  candidates: Candidate[];
  tree: SourceTreeStamp;
}

async function collectCandidates(root: string, policy: ScanPolicy): Promise<WalkedCandidates> {
  const { found, tree } = await walkWantedFiles(root, policy);
  const candidates = await mapWithConcurrency(
    found,
    METADATA_CONCURRENCY,
    async ({ absolutePath, relativePath }): Promise<Candidate | null> => {
      try {
        const fileStat = await stat(absolutePath);
        return {
          absolutePath,
          relativePath,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
        };
      } catch (error) {
        // Deleted after its directory was listed; the scan sees it as absent.
        if (isMissing(error)) return null;
        throw error;
      }
    },
  );
  return {
    candidates: candidates.filter((candidate): candidate is Candidate => candidate !== null),
    tree,
  };
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  transform: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      while (next < values.length) {
        const index = next;
        next += 1;
        const value = values[index];
        if (value !== undefined) results[index] = await transform(value);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export interface RepositoryScan {
  discoveryMode: "git" | "filesystem";
  files: FileRecord[];
  sources: Record<string, string>;
  /**
   * The stamp of the directories the scan read to find the files. Absent
   * when Git named the files, because no directory was read.
   */
  tree?: SourceTreeStamp | undefined;
  /**
   * How many files of each extension, in lower case, were left out because
   * the source policy does not list it. Counted by name alone.
   */
  unlisted: ReadonlyMap<string, number>;
  /** Given when the scan was to count them. */
  excluded?: ExcludedSources | undefined;
}

/** What the names in `source.excludeDirectories` keep out. */
export interface ExcludedSources {
  /**
   * How many files the scan would otherwise take from each directory, the
   * outermost one that a name excludes, and counted by name alone. First come
   * the directories that a tool less likely made.
   */
  files: Record<string, number>;
  /** There may be more: a directory was not read to its end, or some are not listed. */
  truncated: boolean;
}

export interface RepositoryInventoryArtifact {
  path: string;
  size: number;
  mtimeMs: number;
  extension: string;
  eligible: boolean;
  reasons: Array<"unsupported-extension" | "file-too-large">;
}

export interface RepositoryInventory {
  discoveryMode: "git" | "filesystem";
  artifacts: RepositoryInventoryArtifact[];
}

export interface RepositoryScanOptions {
  previousFiles?: readonly FileRecord[] | undefined;
  /** Looked up before `previousFiles`; lets a caller answer from a store. */
  previousFile?: ((path: string) => FileRecord | undefined) | undefined;
  captureSource?: ((path: string) => boolean) | undefined;
  forceHash?: boolean | ReadonlySet<string> | undefined;
  /**
   * Keeps only the eligible paths this accepts. A rejected file is never
   * read, not even its metadata, so a caller that uses a subset of the source
   * policy does not pay for the rest.
   */
  include?: ((path: string) => boolean) | undefined;
  /**
   * The file names a scan without Git records in its tree stamp, as
   * `stampSourceTree` takes them. A probe that passes the same predicate
   * gets the same digest while the tree keeps its shape.
   */
  stampIndexable?: ((name: string) => boolean) | undefined;
  /** Count what the names of excluded directories keep out. */
  countExcluded?: boolean | undefined;
}

function mustHash(path: string, option: RepositoryScanOptions["forceHash"]): boolean {
  if (option === true) return true;
  if (option === false || option === undefined) return false;
  return option.has(path);
}

async function discoverCandidates(
  root: string,
  policy: ScanPolicy,
): Promise<{
  discoveryMode: "git" | "filesystem";
  candidates: Candidate[];
  tree?: SourceTreeStamp | undefined;
}> {
  const absoluteRoot = resolve(root);
  const rootStat = await stat(absoluteRoot);
  if (!rootStat.isDirectory()) throw new Error(`Repository root is not a directory: ${absoluteRoot}`);

  const gitPaths = await gitVisiblePaths(absoluteRoot);
  const walked = gitPaths === null ? await collectCandidates(absoluteRoot, policy) : null;
  const candidates = walked?.candidates ??
    await collectGitCandidates(absoluteRoot, gitPaths ?? [], policy);
  candidates.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return {
    discoveryMode: gitPaths === null ? "filesystem" : "git",
    candidates,
    tree: walked?.tree,
  };
}

export async function scanRepositoryInventory(
  root: string,
  policy: SourcePolicy,
): Promise<RepositoryInventory> {
  const prepared = scanPolicy(policy, false);
  const discovered = await discoverCandidates(root, prepared);
  return {
    discoveryMode: discovered.discoveryMode,
    artifacts: discovered.candidates.map((candidate) => {
      const reasons: RepositoryInventoryArtifact["reasons"] = [];
      if (!extensionAllowed(candidate.relativePath, prepared)) reasons.push("unsupported-extension");
      if (candidate.size > policy.maxFileBytes) reasons.push("file-too-large");
      const extension = extname(candidate.relativePath).toLowerCase();
      return {
        path: candidate.relativePath,
        size: candidate.size,
        mtimeMs: candidate.mtimeMs,
        extension: extension || "(none)",
        eligible: reasons.length === 0,
        reasons,
      };
    }),
  };
}

export async function scanRepositoryDetailed(
  root: string,
  policy: SourcePolicy,
  options: RepositoryScanOptions = {},
): Promise<RepositoryScan> {
  const absoluteRoot = resolve(root);
  // Paths the scan does not want are dropped before their metadata is read.
  const prepared = scanPolicy(
    policy,
    true,
    options.include ?? null,
    options.stampIndexable,
    options.countExcluded === true ? { counts: new Map(), met: [] } : null,
  );
  const discovered = await discoverCandidates(absoluteRoot, prepared);
  const candidates = discovered.candidates.filter(
    (candidate) => candidate.size <= policy.maxFileBytes,
  );

  const previousByPath = new Map(
    (options.previousFiles ?? []).map((file) => [file.path, file]),
  );
  const sources: Record<string, string> = {};
  const files = await mapWithConcurrency(candidates, 16, async (candidate) => {
    const previous = options.previousFile?.(candidate.relativePath) ??
      previousByPath.get(candidate.relativePath);
    if (
      !mustHash(candidate.relativePath, options.forceHash) &&
      previous !== undefined &&
      previous.mtimeMs !== undefined &&
      previous.size === candidate.size &&
      previous.mtimeMs === candidate.mtimeMs
    ) {
      return {
        path: candidate.relativePath,
        hash: previous.hash,
        size: candidate.size,
        mtimeMs: candidate.mtimeMs,
      };
    }
    const bytes = await readFile(candidate.absolutePath);
    if (options.captureSource?.(candidate.relativePath) === true) {
      sources[candidate.relativePath] = decodeSourceText(bytes, candidate.relativePath);
    }
    return {
      path: candidate.relativePath,
      hash: createHash("sha256").update(bytes).digest("hex"),
      size: candidate.size,
      mtimeMs: candidate.mtimeMs,
    };
  });
  return {
    discoveryMode: discovered.discoveryMode,
    files,
    sources,
    tree: discovered.tree,
    unlisted: prepared.unlisted,
    ...(prepared.excluded === null
      ? {}
      : { excluded: await excludedSources(absoluteRoot, prepared, prepared.excluded) }),
  };
}

export async function scanRepository(
  root: string,
  policy: SourcePolicy,
  options: RepositoryScanOptions = {},
): Promise<FileRecord[]> {
  return (await scanRepositoryDetailed(root, policy, options)).files;
}

export interface RepositoryFileListOptions {
  /** Keeps only the eligible paths this accepts. */
  include: (path: string) => boolean;
  /** Lists only what is at or below this repository-relative path. */
  pathPrefix?: string | null | undefined;
  /** The most paths to list. */
  limit?: number | undefined;
  /** False when Git is known not to name the files, so that it is not asked. */
  git?: boolean | undefined;
}

export interface RepositoryFileList {
  /** Repository-relative, those nearest the root first and otherwise by path. */
  paths: string[];
  /** False when more files exist than were listed, or a directory could not be read. */
  complete: boolean;
}

/** Orders split paths by their depth and then name by name, as a walk level by level meets them. */
function nearestFirst(left: readonly string[], right: readonly string[]): number {
  if (left.length !== right.length) return left.length - right.length;
  for (let index = 0; index < left.length; index += 1) {
    const from = left[index] ?? "";
    const to = right[index] ?? "";
    if (from !== to) return from < to ? -1 : 1;
  }
  return 0;
}

/** Which entries of a directory a listing takes, by their repository-relative paths. */
interface ListingRules {
  file: (path: string) => boolean;
  directory: (path: string) => boolean;
}

interface DirectoryListing {
  files: string[];
  directories: SourceTreeDirectory[];
  readable: boolean;
}

/**
 * The files of one directory that the rules take and the directories to list
 * next, both in order of their names. It leaves out what the ignore files of
 * the tree name, as a scan without Git does.
 */
async function listDirectory(
  root: string,
  directory: SourceTreeDirectory,
  rules: ListingRules,
): Promise<DirectoryListing> {
  const absolute = resolve(root, directory.relative);
  let entries: Dirent[];
  try {
    entries = await readdir(absolute, { withFileTypes: true });
  } catch (error) {
    return { files: [], directories: [], readable: isMissing(error) };
  }
  const present = IGNORE_RULE_FILES.filter((name) =>
    entries.some((entry) => entry.name === name && entry.isFile()));
  const scope = present.length === 0
    ? directory.scope
    : await ignoreScopeOf(absolute, directory.relative, present, directory.scope);
  const files: string[] = [];
  const directories: SourceTreeDirectory[] = [];
  entries.sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const entry of entries) {
    const path = directory.relative === "" ? entry.name : `${directory.relative}/${entry.name}`;
    if (!(entry.isDirectory() ? rules.directory(path) : entry.isFile() && rules.file(path))) continue;
    if (scope !== null && ignoredBy(scope, path, entry.isDirectory())) continue;
    if (entry.isDirectory()) directories.push({ relative: path, scope });
    else files.push(path);
  }
  return { files, directories, readable: true };
}

/**
 * Counts the files in the excluded directories that a walk met. They can hold
 * more than the rest of the tree, so only their first levels are read.
 *
 * Returns whether one of them was not read to its end.
 */
async function countInExcluded(
  root: string,
  policy: ScanPolicy,
  { counts, met }: ExcludedFiles,
): Promise<boolean> {
  const { excludedDirectories } = policy;
  let truncated = false;
  let budget = READ_IN_ALL_EXCLUDED;
  const directories = met
    .filter(({ relative }) => directoryExcludedByName(`${relative}/`, excludedDirectories) === relative)
    .sort(({ relative: left }, { relative: right }) =>
      asATool(left, excludedDirectories) - asATool(right, excludedDirectories) || (left < right ? -1 : 1));
  for (const directory of directories) {
    const inside = (path: string): boolean =>
      directoryExcludedByName(path, excludedDirectories) === directory.relative;
    const rules: ListingRules = {
      file: (path) => extensionAllowed(path, policy) && included(path, policy) && inside(path),
      directory: (path) => inside(`${path}/`),
    };
    let files = 0;
    let room = Math.min(READ_IN_ONE_EXCLUDED, budget);
    const pending = [directory];
    while (pending.length > 0 && room > 0) {
      const batch = pending.splice(0, Math.min(LISTING_CONCURRENCY, room));
      room -= batch.length;
      budget -= batch.length;
      const listings = await Promise.all(batch.map((next) => listDirectory(root, next, rules)));
      for (const listing of listings) {
        files += listing.files.length;
        for (const next of listing.directories) pending.push(next);
      }
    }
    if (files > 0) counts.set(directory.relative, files);
    if (pending.length > 0) truncated = true;
  }
  return truncated;
}

/**
 * 1 for an excluded directory whose name is written as the configuration
 * writes it, else 0, so that a sort puts the others first. A tool names its
 * directory the same way every time, and so does the configuration: `build`
 * is what a build leaves behind, `Build` what somebody called a part of the
 * program.
 */
function asATool(path: string, rules: DirectoryExclusionRules): number {
  return Number(rules.written.has(path.split("/").at(-1) ?? ""));
}

async function excludedSources(
  root: string,
  policy: ScanPolicy,
  excluded: ExcludedFiles,
): Promise<ExcludedSources> {
  const unread = await countInExcluded(root, policy, excluded);
  const rules = policy.excludedDirectories;
  const directories = [...excluded.counts].sort(([left, leftFiles], [right, rightFiles]) =>
    asATool(left, rules) - asATool(right, rules) || rightFiles - leftFiles || (left < right ? -1 : 1));
  return {
    files: Object.fromEntries(directories.slice(0, EXCLUDED_NAMED)),
    truncated: directories.length > 0 && (unread || directories.length > EXCLUDED_NAMED),
  };
}

/**
 * Says what the names in `source.excludeDirectories` keep out of a
 * repository, as a scan does. No file is read, not even its metadata.
 */
export async function scanExcludedSources(
  root: string,
  source: SourcePolicy,
  options: Pick<RepositoryFileListOptions, "include" | "git">,
): Promise<ExcludedSources> {
  const absoluteRoot = resolve(root);
  const excluded: ExcludedFiles = { counts: new Map(), met: [] };
  const policy = scanPolicy(source, true, options.include, undefined, excluded);
  const gitPaths = options.git === false ? null : await gitVisiblePaths(absoluteRoot);
  if (gitPaths === null) {
    await walkSourceTree(absoluteRoot, {
      excludeDirectories: source.excludeDirectories,
      indexable: () => false,
      ignoreFiles: true,
      onExcluded: (directory) => excluded.met.push(directory),
    });
  } else {
    for (const path of gitPaths) countExcluded(toPosixPath(path), policy);
  }
  return excludedSources(absoluteRoot, policy, excluded);
}

/**
 * Lists the eligible files of a repository without reading any of them, not
 * even their metadata.
 *
 * With a limit, a tree that Git does not describe is walked level by level
 * and only until more files than that were seen, so that the cost depends on
 * the limit and not on the size of the tree.
 */
export async function listRepositoryFiles(
  root: string,
  source: SourcePolicy,
  options: RepositoryFileListOptions,
): Promise<RepositoryFileList> {
  const absoluteRoot = resolve(root);
  const policy = scanPolicy(
    { ...source, excludeDirectories: [...source.excludeDirectories, ".git"] },
    true,
    options.include,
  );
  const prefix = options.pathPrefix ?? null;
  const below = (path: string): boolean =>
    prefix === null || path === prefix || path.startsWith(`${prefix}/`);
  const rules: ListingRules = {
    file: (path) => below(path) && wanted(path, policy) && directoryAllowed(path, policy),
    directory: (path) =>
      (below(path) || prefix?.startsWith(`${path}/`) === true) && directoryAllowed(path, policy),
  };
  const limit = options.limit ?? Number.POSITIVE_INFINITY;

  const gitPaths = options.git === false ? null : await gitVisiblePaths(absoluteRoot);
  if (gitPaths !== null) {
    const paths = [...new Set(gitPaths.map(toPosixPath))]
      .filter(rules.file)
      .map((path) => path.split("/"))
      .sort(nearestFirst)
      .map((parts) => parts.join("/"));
    return { paths: paths.slice(0, limit), complete: paths.length <= limit };
  }

  const paths: string[] = [];
  let complete = true;
  let level: SourceTreeDirectory[] = [{ relative: "", scope: null }];
  while (level.length > 0) {
    const next: SourceTreeDirectory[] = [];
    for (let start = 0; start < level.length; start += LISTING_BATCH) {
      const listings = await mapWithConcurrency(
        level.slice(start, start + LISTING_BATCH),
        LISTING_CONCURRENCY,
        (directory) => listDirectory(absoluteRoot, directory, rules),
      );
      for (const listing of listings) {
        for (const path of listing.files) paths.push(path);
        for (const directory of listing.directories) next.push(directory);
        if (!listing.readable) complete = false;
      }
      if (paths.length > limit) return { paths: paths.slice(0, limit), complete: false };
    }
    level = next;
  }
  return { paths, complete };
}
