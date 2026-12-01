import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { incrementalDigest } from "./digest.js";

const WALK_CONCURRENCY = 16;
/** Git never lists what is inside its own directory. */
const GIT_DIRECTORY = ".git";
/** Its content decides which paths Git reports, so it is stamped by stat. */
const IGNORE_FILE = ".gitignore";

export interface SourceTreeStampOptions {
  /** Directory names that a source scan does not enter, compared without case. */
  excludeDirectories: readonly string[];
  /** Whether a file with this name could add a file to the index. */
  indexable: (name: string) => boolean;
  /** The walk gives up when the tree has more directories than this. */
  maxDirectories: number;
}

interface PendingDirectory {
  absolute: string;
  /** Repository-relative with forward slashes; empty for the root. */
  relative: string;
}

/**
 * A digest of the directories a source scan would enter and of the entries in
 * them that decide which files are indexed: every subdirectory, every
 * indexable file name, and every `.gitignore` with its size and modification
 * time.
 *
 * Creating, removing, or renaming such an entry in any directory changes the
 * digest, including in a directory that holds no indexed file. Files that
 * cannot be indexed do not change it.
 *
 * Returns null when the tree cannot be stamped: it has more than
 * `maxDirectories` directories, or a directory cannot be read. The walk reads
 * at most that many directories before it gives up.
 */
export async function stampSourceTree(
  root: string,
  options: SourceTreeStampOptions,
): Promise<string | null> {
  const excluded = new Set(options.excludeDirectories.map((name) => name.toLowerCase()));
  excluded.add(GIT_DIRECTORY);
  const pending: PendingDirectory[] = [{ absolute: root, relative: "" }];
  const records: string[] = [];
  let directories = 1;
  let unstampable = false;

  const visit = async (directory: PendingDirectory): Promise<void> => {
    const entries = await readdir(directory.absolute, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      // A symbolic link or junction is not a directory here, as in a scan.
      if (entry.isDirectory()) {
        names.push(`d:${entry.name}`);
        if (excluded.has(entry.name.toLowerCase())) continue;
        directories += 1;
        if (directories > options.maxDirectories) {
          unstampable = true;
          return;
        }
        pending.push({
          absolute: join(directory.absolute, entry.name),
          relative: directory.relative === "" ? entry.name : `${directory.relative}/${entry.name}`,
        });
      } else if (entry.name === IGNORE_FILE) {
        const fileStat = await stat(join(directory.absolute, entry.name));
        names.push(`i:${entry.name}:${fileStat.size}:${fileStat.mtimeMs}`);
      } else if (options.indexable(entry.name)) {
        names.push(`f:${entry.name}`);
      }
    }
    names.sort();
    // A NUL cannot occur in a name, so it separates the parts unambiguously.
    records.push(`${directory.relative}\0${names.join("\0")}`);
  };

  await new Promise<void>((finished) => {
    let active = 0;
    const pump = (): void => {
      while (!unstampable && active < WALK_CONCURRENCY) {
        const directory = pending.pop();
        if (directory === undefined) break;
        active += 1;
        visit(directory)
          .catch(() => {
            unstampable = true;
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
  if (unstampable) return null;

  // Directories finish in any order; sorting makes the digest repeatable.
  records.sort();
  const digest = incrementalDigest();
  for (const record of records) digest.update(`${record}\0\0`);
  return digest.digest();
}
