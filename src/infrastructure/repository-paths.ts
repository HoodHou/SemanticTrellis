import { stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

/** Failures that say an entry is there although it cannot be looked at. */
const PRESENT_BUT_CLOSED = new Set(["EACCES", "EBUSY", "EPERM"]);

/**
 * Whether a repository-relative path names a file or directory on disk. A
 * path that leads out of the repository names nothing, and what is there is
 * not looked at.
 */
export async function repositoryPathExists(root: string, path: string): Promise<boolean> {
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(absoluteRoot, path);
  const rootPrefix = absoluteRoot.endsWith(sep) ? absoluteRoot : `${absoluteRoot}${sep}`;
  if (absolutePath !== absoluteRoot && !absolutePath.startsWith(rootPrefix)) return false;
  try {
    await stat(absolutePath);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error &&
      PRESENT_BUT_CLOSED.has((error as NodeJS.ErrnoException).code ?? "");
  }
}
