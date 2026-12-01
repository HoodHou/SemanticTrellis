import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { FileRecord, SourcePolicy } from "../domain/model.js";
import { decodeSourceText } from "./text-decoder.js";

const execFileAsync = promisify(execFile);

/** Directories listed at the same time when Git does not name the files. */
const WALK_CONCURRENCY = 16;
/** Files whose metadata is read at the same time. */
const METADATA_CONCURRENCY = 32;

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
  excludedDirectories: ReadonlySet<string>;
  extensions: ReadonlySet<string>;
  maxFileBytes: number;
  /**
   * Skip paths with another extension before reading their metadata. An
   * inventory needs every artifact; a source scan needs only eligible ones.
   */
  sourcesOnly: boolean;
  /** Narrows a source scan further, also before any metadata is read. */
  include: ((relativePath: string) => boolean) | null;
}

function scanPolicy(
  policy: SourcePolicy,
  sourcesOnly: boolean,
  include: ((relativePath: string) => boolean) | null = null,
): ScanPolicy {
  return {
    excludedDirectories: new Set(policy.excludeDirectories.map((name) => name.toLowerCase())),
    extensions: new Set(policy.extensions.map((extension) => extension.toLowerCase())),
    maxFileBytes: policy.maxFileBytes,
    sourcesOnly,
    include,
  };
}

function directoryAllowed(relativePath: string, policy: ScanPolicy): boolean {
  const segments = toPosixPath(relativePath).split("/");
  return !segments.some((segment) => policy.excludedDirectories.has(segment.toLowerCase()));
}

function extensionAllowed(relativePath: string, policy: ScanPolicy): boolean {
  return policy.extensions.has(extname(relativePath).toLowerCase());
}

/** Whether the scan wants this file at all; decided from the path alone. */
function wanted(relativePath: string, policy: ScanPolicy): boolean {
  if (!policy.sourcesOnly) return true;
  if (!extensionAllowed(relativePath, policy)) return false;
  return policy.include === null || policy.include(relativePath);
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
    if (!directoryAllowed(relativePath, policy)) return null;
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

/** A directory or file met by the walk. */
interface WalkEntry {
  absolutePath: string;
  /** Repository-relative with forward slashes; empty for the root. */
  relativePath: string;
}

/**
 * Lists the wanted regular files below the root when Git does not name them.
 *
 * Several directories are listed at once, so the result has no defined order.
 * Symbolic links are not followed and excluded directories are not entered.
 */
async function walkWantedFiles(root: string, policy: ScanPolicy): Promise<WalkEntry[]> {
  const found: WalkEntry[] = [];
  const pending: WalkEntry[] = [{ absolutePath: root, relativePath: "" }];

  const list = async (directory: WalkEntry): Promise<void> => {
    const entries = await readdir(directory.absolutePath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      // An excluded name is skipped as a directory and as a file, as Git paths are.
      if (policy.excludedDirectories.has(entry.name.toLowerCase())) continue;
      const absolutePath = join(directory.absolutePath, entry.name);
      const relativePath = toPosixPath(
        directory.relativePath === "" ? entry.name : `${directory.relativePath}/${entry.name}`,
      );
      if (entry.isDirectory()) {
        pending.push({ absolutePath, relativePath });
      } else if (entry.isFile() && wanted(relativePath, policy)) {
        found.push({ absolutePath, relativePath });
      }
    }
  };

  await new Promise<void>((finish, fail) => {
    let listing = 0;
    let failed = false;
    const listMore = (): void => {
      while (!failed && listing < WALK_CONCURRENCY) {
        const directory = pending.pop();
        if (directory === undefined) break;
        listing += 1;
        list(directory).then(
          () => {
            listing -= 1;
            if (pending.length === 0 && listing === 0) finish();
            else listMore();
          },
          (error: unknown) => {
            failed = true;
            fail(error);
          },
        );
      }
    };
    listMore();
  });
  return found;
}

async function collectCandidates(root: string, policy: ScanPolicy): Promise<Candidate[]> {
  const found = await walkWantedFiles(root, policy);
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
  return candidates.filter((candidate): candidate is Candidate => candidate !== null);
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
}

function mustHash(path: string, option: RepositoryScanOptions["forceHash"]): boolean {
  if (option === true) return true;
  if (option === false || option === undefined) return false;
  return option.has(path);
}

async function discoverCandidates(
  root: string,
  policy: ScanPolicy,
): Promise<{ discoveryMode: "git" | "filesystem"; candidates: Candidate[] }> {
  const absoluteRoot = resolve(root);
  const rootStat = await stat(absoluteRoot);
  if (!rootStat.isDirectory()) throw new Error(`Repository root is not a directory: ${absoluteRoot}`);

  const gitPaths = await gitVisiblePaths(absoluteRoot);
  const candidates = gitPaths === null
    ? await collectCandidates(absoluteRoot, policy)
    : await collectGitCandidates(absoluteRoot, gitPaths, policy);
  candidates.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return {
    discoveryMode: gitPaths === null ? "filesystem" : "git",
    candidates,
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
  const discovered = await discoverCandidates(
    absoluteRoot,
    scanPolicy(policy, true, options.include ?? null),
  );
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
  };
}

export async function scanRepository(
  root: string,
  policy: SourcePolicy,
  options: RepositoryScanOptions = {},
): Promise<FileRecord[]> {
  return (await scanRepositoryDetailed(root, policy, options)).files;
}
