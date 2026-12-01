import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, opendir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { FileRecord, SourcePolicy } from "../domain/model.js";
import { decodeSourceText } from "./text-decoder.js";

const execFileAsync = promisify(execFile);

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
}

function scanPolicy(policy: SourcePolicy, sourcesOnly: boolean): ScanPolicy {
  return {
    excludedDirectories: new Set(policy.excludeDirectories.map((name) => name.toLowerCase())),
    extensions: new Set(policy.extensions.map((extension) => extension.toLowerCase())),
    maxFileBytes: policy.maxFileBytes,
    sourcesOnly,
  };
}

function directoryAllowed(relativePath: string, policy: ScanPolicy): boolean {
  const segments = toPosixPath(relativePath).split("/");
  return !segments.some((segment) => policy.excludedDirectories.has(segment.toLowerCase()));
}

function extensionAllowed(relativePath: string, policy: ScanPolicy): boolean {
  return policy.extensions.has(extname(relativePath).toLowerCase());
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
  const candidates = await mapWithConcurrency(paths, 32, async (gitPath): Promise<Candidate | null> => {
    const relativePath = toPosixPath(gitPath);
    if (!directoryAllowed(relativePath, policy)) return null;
    if (policy.sourcesOnly && !extensionAllowed(relativePath, policy)) return null;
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

async function collectCandidates(
  root: string,
  directory: string,
  policy: ScanPolicy,
  candidates: Candidate[],
): Promise<void> {
  const entries = await opendir(directory);

  for await (const entry of entries) {
    const absolutePath = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (policy.excludedDirectories.has(entry.name.toLowerCase())) continue;
      await collectCandidates(root, absolutePath, policy, candidates);
      continue;
    }
    if (!entry.isFile()) continue;
    const relativePath = toPosixPath(relative(root, absolutePath));
    if (!directoryAllowed(relativePath, policy)) continue;
    if (policy.sourcesOnly && !extensionAllowed(relativePath, policy)) continue;

    const fileStat = await stat(absolutePath);
    candidates.push({
      absolutePath,
      relativePath,
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
    });
  }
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
    ? []
    : await collectGitCandidates(absoluteRoot, gitPaths, policy);
  if (gitPaths === null) {
    await collectCandidates(absoluteRoot, absoluteRoot, policy, candidates);
  }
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
  // Paths with another extension are dropped before their metadata is read.
  const discovered = await discoverCandidates(absoluteRoot, scanPolicy(policy, true));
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
