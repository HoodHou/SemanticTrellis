import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceTreeStamp } from "../src/infrastructure/source-tree-stamp.js";

const calls = vi.hoisted(() => ({
  gitState: 0,
  /** Walks made for a probe; the walk inside a scan is not counted. */
  treeWalks: 0,
  indexOpens: 0,
  /** Replaces the directory limit a probe passes to the tree stamp. */
  maxDirectories: null as number | null,
  /** Makes every walk report a tree of this size and a walk of this length. */
  walked: null as { directories: number; durationMs: number } | null,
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
  const reported = (stamp: SourceTreeStamp | null): SourceTreeStamp | null =>
    stamp === null || calls.walked === null ? stamp : { ...stamp, ...calls.walked };
  const stampSourceTree: typeof original.stampSourceTree = async (root, options) => {
    calls.treeWalks += 1;
    return reported(await original.stampSourceTree(
      root,
      calls.maxDirectories === null || options.maxDirectories === undefined
        ? options
        : { ...options, maxDirectories: calls.maxDirectories },
    ));
  };
  const walkSourceTree: typeof original.walkSourceTree = async (root, options) =>
    reported(await original.walkSourceTree(root, options));
  return { ...original, stampSourceTree, walkSourceTree };
});

vi.mock("../src/infrastructure/sqlite-structural-store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/sqlite-structural-store.js")>();
  const openStructuralStore: typeof original.openStructuralStore = (root) => {
    calls.indexOpens += 1;
    return original.openStructuralStore(root);
  };
  const createStructuralStore: typeof original.createStructuralStore = (root) => {
    calls.indexOpens += 1;
    return original.createStructuralStore(root);
  };
  return { ...original, openStructuralStore, createStructuralStore };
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

/** The same files in a directory that is not a Git repository. */
async function plainTree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-freshness-"));
  temporaryRoots.push(root);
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

/** Builds without Git and reads once, as a server that has been running does. */
async function recordScannedState(root: string): Promise<void> {
  const built = await buildStructuralIndex(root);
  // The temporary directory must not lie inside a Git work tree.
  expect(built.metrics.discoveryMode).toBe("filesystem");
  const clean = await grepStructure(root, "helper", { repairStale: true });
  expect(clean.totalHits).toBeGreaterThan(0);
}

const HELPER = "export function helper(): number { return 1; }\n";
/** The entry `initializeProject` adds to the root `.gitignore`. */
const LOCAL_STATE = "/.semantic-trellis/local/\n";

afterEach(async () => {
  calls.maxDirectories = null;
  calls.walked = null;
  vi.restoreAllMocks();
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

describe("structural freshness without Git", () => {
  it("finds a source file created next to an indexed file", async () => {
    const root = await plainTree({ "src/helper.ts": HELPER });
    await recordScannedState(root);

    await writeRepoFile(root, "src/beside.ts", "export const besideIndexed = 1;\n");
    calls.gitState = 0;
    const result = await grepStructure(root, "besideIndexed", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
    expect(result.filesSearched).toBe(2);
    // The refresh does not ask Git for a state the index says does not exist.
    expect(calls.gitState).toBe(0);
  });

  it("finds a source file created in a directory that holds only other files", async () => {
    const root = await plainTree({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordScannedState(root);

    await writeRepoFile(root, "assets/tool.ts", "export const besideNotes = 1;\n");
    const result = await grepStructure(root, "besideNotes", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
  });

  it("finds a source file created in a new directory", async () => {
    const root = await plainTree({ "src/core/helper.ts": HELPER });
    await recordScannedState(root);

    await writeRepoFile(root, "tools/new/tool.ts", "export const inNewDirectory = 1;\n");
    const result = await grepStructure(root, "inNewDirectory", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
  });

  it("parses a new file when a refresh is requested", async () => {
    const root = await plainTree({ "src/helper.ts": HELPER });
    await recordScannedState(root);

    await writeRepoFile(root, "src/beside.ts", "export const besideIndexed = 1;\n");
    const refreshed = await buildStructuralIndex(root);

    expect(refreshed.metrics.parsedFiles).toBe(1);
  });

  it("reads an unchanged tree without starting Git and opens the index once", async () => {
    const root = await plainTree({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordScannedState(root);

    calls.gitState = 0;
    calls.indexOpens = 0;
    const result = await grepStructure(root, "helper", { repairStale: true });

    expect(result.totalHits).toBeGreaterThan(0);
    expect(calls.gitState).toBe(0);
    expect(calls.indexOpens).toBe(1);
  });

  it("does not scan when a file that cannot be indexed appears", async () => {
    const root = await plainTree({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordScannedState(root);

    await writeRepoFile(root, "assets/more.txt", "Still not a source file.\n");
    calls.indexOpens = 0;
    await grepStructure(root, "helper", { repairStale: true });

    // A scan would open the index again to write and to read.
    expect(calls.indexOpens).toBe(1);
  });

  it("reuses the walk of a large tree for a while, then finds a file away from the source", async () => {
    // Every walk reports 5,000 directories read in one minute, so it is
    // reused for ten minutes.
    calls.walked = { directories: 5_000, durationMs: 60_000 };
    const root = await plainTree({
      "src/helper.ts": HELPER,
      "assets/notes.txt": "Not a source file.\n",
    });
    await recordScannedState(root);

    await writeRepoFile(root, "assets/tool.ts", "export const besideNotes = 1;\n");
    calls.treeWalks = 0;
    const now = performance.now.bind(performance);
    // After two minutes no directory that holds source has changed.
    vi.spyOn(performance, "now").mockImplementation(() => now() + 120_000);
    const early = await grepStructure(root, "besideNotes", { repairStale: true });
    expect(early.totalHits).toBe(0);
    expect(calls.treeWalks).toBe(0);

    vi.spyOn(performance, "now").mockImplementation(() => now() + 601_000);
    const late = await grepStructure(root, "besideNotes", { repairStale: true });
    expect(late.totalHits).toBeGreaterThan(0);
    expect(calls.treeWalks).toBe(1);
  });

  it("walks a large tree again sooner when a directory that holds source changed", async () => {
    calls.walked = { directories: 5_000, durationMs: 60_000 };
    const root = await plainTree({ "src/core/helper.ts": HELPER });
    await recordScannedState(root);

    // Next to an indexed file, then in a directory above one.
    await writeRepoFile(root, "src/core/beside.ts", "export const besideIndexed = 1;\n");
    calls.treeWalks = 0;
    const atOnce = await grepStructure(root, "besideIndexed", { repairStale: true });
    // Less than the duration of one walk has passed, so nothing is checked.
    expect(atOnce.totalHits).toBe(0);
    expect(calls.treeWalks).toBe(0);

    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + 61_000);
    const soon = await grepStructure(root, "besideIndexed", { repairStale: true });
    expect(soon.totalHits).toBeGreaterThan(0);

    await writeRepoFile(root, "src/above.ts", "export const aboveIndexed = 1;\n");
    vi.spyOn(performance, "now").mockImplementation(() => now() + 122_000);
    const above = await grepStructure(root, "aboveIndexed", { repairStale: true });
    expect(above.totalHits).toBeGreaterThan(0);
  });

  it("shares one walk of a large tree between reads that overlap", async () => {
    calls.walked = { directories: 5_000, durationMs: 60_000 };
    const root = await plainTree({ "src/helper.ts": HELPER });
    await recordScannedState(root);

    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + 601_000);
    calls.treeWalks = 0;
    const results = await Promise.all([
      grepStructure(root, "helper", { repairStale: true }),
      grepStructure(root, "helper", { repairStale: true }),
      grepStructure(root, "helper", { repairStale: true }),
    ]);

    expect(results.map((result) => result.totalHits > 0)).toEqual([true, true, true]);
    expect(calls.treeWalks).toBe(1);
  });

  it("walks a large tree at once when a refresh is requested", async () => {
    calls.walked = { directories: 5_000, durationMs: 60_000 };
    const root = await plainTree({ "src/helper.ts": HELPER });
    await recordScannedState(root);

    await writeRepoFile(root, "src/beside.ts", "export const besideIndexed = 1;\n");
    const refreshed = await buildStructuralIndex(root);

    expect(refreshed.metrics.parsedFiles).toBe(1);
  });
});
