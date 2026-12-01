import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  gitState: 0,
  treeWalks: 0,
  /** Replaces the directory limit of the tree stamp when set. */
  maxDirectories: null as number | null,
}));

vi.mock("../src/infrastructure/repository-state.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/repository-state.js")>();
  return {
    ...original,
    readGitRepositoryState: async (root: string) => {
      calls.gitState += 1;
      return original.readGitRepositoryState(root);
    },
  };
});

vi.mock("../src/infrastructure/source-tree-stamp.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/source-tree-stamp.js")>();
  const stampSourceTree: typeof original.stampSourceTree = (root, options) => {
    calls.treeWalks += 1;
    return original.stampSourceTree(
      root,
      calls.maxDirectories === null ? options : { ...options, maxDirectories: calls.maxDirectories },
    );
  };
  return { ...original, stampSourceTree };
});

const {
  buildStructuralIndex,
  grepStructure,
  initializeProject,
} = await import("../src/application/index.js");

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function git(root: string, ...args: string[]): Promise<void> {
  await execFileAsync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: root, windowsHide: true },
  );
}

async function writeRepoFile(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

async function repository(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-freshness-"));
  temporaryRoots.push(root);
  await git(root, "init", "--quiet");
  for (const [path, content] of Object.entries(files)) await writeRepoFile(root, path, content);
  await initializeProject(root);
  return root;
}

/**
 * Builds the index and reads it once, so this process records the tree as
 * fresh. Later reads in the same test are the reads of a long-running server.
 */
async function recordFreshState(root: string): Promise<void> {
  await buildStructuralIndex(root);
  const clean = await grepStructure(root, "helper", { repairStale: true });
  expect(clean.totalHits).toBeGreaterThan(0);
}

const HELPER = "export function helper(): number { return 1; }\n";
/** The entry `initializeProject` adds to the root `.gitignore`. */
const LOCAL_STATE = "/.semantic-trellis/local/\n";

afterEach(async () => {
  calls.maxDirectories = null;
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("structural freshness in a long-running process", () => {
  it("finds a source file created in a directory that holds only subdirectories", async () => {
    // `src` holds no file of its own, only the `core` directory.
    const root = await repository({ "src/core/helper.ts": HELPER });
    await recordFreshState(root);

    await writeRepoFile(root, "src/added.ts", "export const addedBesideCore = 1;\n");
    const result = await grepStructure(root, "addedBesideCore", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
    expect(result.filesSearched).toBe(2);
  });

  it("finds a source file created in a directory that holds only other files", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordFreshState(root);

    await writeRepoFile(root, "assets/tool.ts", "export const addedBesideNotes = 1;\n");
    const result = await grepStructure(root, "addedBesideNotes", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
    expect(result.filesSearched).toBe(2);
  });

  it("finds a source file created in an empty directory", async () => {
    const root = await repository({ "src/helper.ts": HELPER });
    await mkdir(join(root, "empty"));
    await recordFreshState(root);

    await writeRepoFile(root, "empty/tool.ts", "export const addedToEmpty = 1;\n");
    const result = await grepStructure(root, "addedToEmpty", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
  });

  it("finds a source file created in a directory that holds only ignored files", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      ".gitignore": "*.log\n",
      "logs/run.log": "ignored\n",
    });
    await recordFreshState(root);

    await writeRepoFile(root, "logs/tool.ts", "export const addedBesideLogs = 1;\n");
    const result = await grepStructure(root, "addedBesideLogs", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
  });

  it("finds a source file created in a new directory below one that holds no source", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordFreshState(root);

    await writeRepoFile(root, "assets/new/deep/tool.ts", "export const addedDeep = 1;\n");
    const result = await grepStructure(root, "addedDeep", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
  });

  it("keeps skipping Git while no directory changes", async () => {
    const root = await repository({
      "src/core/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordFreshState(root);

    calls.gitState = 0;
    await grepStructure(root, "helper", { repairStale: true });
    await grepStructure(root, "helper", { repairStale: true });

    expect(calls.gitState).toBe(0);
  });

  it("does not ask Git when a file that cannot be indexed appears", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordFreshState(root);

    await writeRepoFile(root, "assets/more.txt", "Still not a source file.\n");
    await writeRepoFile(root, "src/data.bin", "binary\n");
    calls.gitState = 0;
    const result = await grepStructure(root, "helper", { repairStale: true });

    expect(result.filesSearched).toBe(1);
    expect(calls.gitState).toBe(0);
  });

  it("drops a file that a rewritten .gitignore hides", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      "src/generated.ts": "export const generatedValue = 1;\n",
    });
    await recordFreshState(root);
    expect((await grepStructure(root, "generatedValue", { repairStale: true })).totalHits)
      .toBeGreaterThan(0);

    // The file exists since `initializeProject`, so no directory entry changes.
    await writeRepoFile(root, ".gitignore", `generated.ts\n${LOCAL_STATE}`);
    const result = await grepStructure(root, "generatedValue", { repairStale: true });

    expect(result.totalHits).toBe(0);
    expect(result.filesSearched).toBe(1);
  });

  it("drops a file that a new .gitignore in its directory hides", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      "src/generated.ts": "export const generatedValue = 1;\n",
    });
    await recordFreshState(root);

    await writeRepoFile(root, "src/.gitignore", "generated.ts\n");
    const result = await grepStructure(root, "generatedValue", { repairStale: true });

    expect(result.totalHits).toBe(0);
    expect(result.filesSearched).toBe(1);
  });

  it("finds a file that a rewritten .gitignore no longer hides", async () => {
    const root = await repository({
      "src/helper.ts": HELPER,
      "src/generated.ts": "export const generatedValue = 1;\n",
      ".gitignore": "generated.ts\n",
    });
    await recordFreshState(root);
    expect((await grepStructure(root, "generatedValue", { repairStale: true })).totalHits).toBe(0);

    // Rewritten in place: no directory entry is added or removed.
    await writeRepoFile(root, ".gitignore", LOCAL_STATE);
    const result = await grepStructure(root, "generatedValue", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
  });

  it("asks Git on every read when the tree has too many directories to stamp", async () => {
    // The root, src, src/core, and assets are four directories.
    calls.maxDirectories = 3;
    const root = await repository({
      "src/core/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordFreshState(root);

    calls.gitState = 0;
    calls.treeWalks = 0;
    await grepStructure(root, "helper", { repairStale: true });
    await grepStructure(root, "helper", { repairStale: true });
    expect(calls.gitState).toBe(2);
    // The tree is known to be too large, so it is not walked again.
    expect(calls.treeWalks).toBe(0);

    await writeRepoFile(root, "assets/tool.ts", "export const addedBesideNotes = 1;\n");
    const result = await grepStructure(root, "addedBesideNotes", { repairStale: true });
    expect(result.totalHits).toBeGreaterThan(0);
  });
});
