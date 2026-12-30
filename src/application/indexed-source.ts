import {
  readVerifiedSource,
  SourceHashMismatchError,
  type VerifiedReadOptions,
} from "../infrastructure/source-cache.js";

// What the file system answers when a file is no longer at its path: nothing
// is there, a directory of the path is now a file, or the file is a directory.
const GONE = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

/** Whether a read failed because a file changed or went away after it was indexed. */
export function isStaleSourceError(error: unknown): boolean {
  return error instanceof SourceHashMismatchError ||
    (error instanceof Error && "code" in error && GONE.has(String(error.code)));
}

/**
 * The text of a file as it was indexed, or null when the file changed or went
 * away since. Such a file joins `stale`, which the answer names: one changed
 * file then leaves a gap in the answer instead of failing it. Without `stale`
 * the read fails.
 */
export async function readIndexedSource(
  root: string,
  path: string,
  hash: string,
  stale: Set<string> | undefined,
  options: VerifiedReadOptions = {},
): Promise<string | null> {
  if (stale?.has(path) === true) return null;
  try {
    return await readVerifiedSource(root, path, hash, options);
  } catch (error) {
    if (stale === undefined || !isStaleSourceError(error)) throw error;
    stale.add(path);
    return null;
  }
}

/**
 * The text of a file as it is on disk now, also when it changed since it was
 * indexed with `hash`; null when it is gone.
 */
export async function readCurrentSource(root: string, path: string, hash: string): Promise<string | null> {
  try {
    return await readVerifiedSource(root, path, hash, { sweep: true });
  } catch (error) {
    if (!isStaleSourceError(error)) throw error;
    // The failed read says what the file holds now.
    return error instanceof SourceHashMismatchError
      ? readIndexedSource(root, path, error.actualHash, new Set(), { sweep: true })
      : null;
  }
}

/** The changed files an answer met, those it shows something of first; nothing when it met none. */
export function staleFilesOf(
  stale: ReadonlySet<string>,
  shown: Iterable<string>,
): { staleFiles?: string[] } {
  if (stale.size === 0) return {};
  const first = new Set(shown);
  return {
    staleFiles: [...stale].sort((left, right) =>
      Number(first.has(right)) - Number(first.has(left)) || (left < right ? -1 : 1)),
  };
}
