import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangeWatch } from "../src/infrastructure/change-watch.js";

// Counts the metadata reads of files in the tree, which is what a check of
// every indexed file consists of.
const metadata = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const stat = ((path: Parameters<typeof original.stat>[0]) => {
    metadata.paths.push(String(path));
    return original.stat(path);
  }) as typeof original.stat;
  return { ...original, stat };
});

const { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
const {
  ensureStructuralIndex,
  initializeProject,
  searchProjectSymbols,
  stopWatchingStructuralChanges,
  structuralWatchState,
  watchStructuralChanges,
} = await import("../src/application/index.js");
const { classifyChange, supportsChangeWatch } = await import("../src/infrastructure/change-watch.js");
const { pathMayHaveStructure } = await import("../src/structural/freshness.js");

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];
const wait = (milliseconds: number): Promise<void> =>
  new Promise((done) => setTimeout(done, milliseconds));

afterEach(async () => {
  stopWatchingStructuralChanges();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function put(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

/** A small tree without Git. */
async function tree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-watch-"));
  temporaryRoots.push(root);
  await put(root, "src/alpha.ts", "export function alpha(): number { return 1; }\n");
  await put(root, "src/beta.ts", "export function beta(): number { return 2; }\n");
  await put(root, "lib/gamma.ts", "export function gamma(): number { return 3; }\n");
  await put(root, "main.ts", "export function main(): number { return 0; }\n");
  await initializeProject(root);
  return root;
}

/** A watch whose reports the test makes itself. */
function controlledWatch() {
  const state = {
    change: Number.NEGATIVE_INFINITY,
    shape: Number.NEGATIVE_INFINITY,
    alive: true,
    started: 0,
  };
  const start = (): ChangeWatch => {
    state.started += 1;
    state.alive = true;
    return {
      startedAt: performance.now(),
      lastChangeAt: () => state.change,
      lastShapeChangeAt: () => state.shape,
      alive: () => state.alive,
      close: () => {
        state.alive = false;
      },
    };
  };
  return {
    state,
    start,
    reportContent: (): void => {
      state.change = performance.now();
    },
    reportShape: (): void => {
      state.change = performance.now();
      state.shape = state.change;
    },
  };
}

/** Metadata reads of indexed files during one probe of the tree. */
async function checkedFiles(root: string): Promise<string[]> {
  metadata.paths.length = 0;
  await ensureStructuralIndex(root);
  return metadata.paths
    .map((path) => relative(root, path).replace(/\\/g, "/"))
    .filter((path) => path.endsWith(".ts"))
    .sort();
}

async function found(root: string, name: string): Promise<boolean> {
  const result = await searchProjectSymbols(root, name, 5, false, true, null);
  return result.hits.some((hit) => hit.symbol.name === name);
}

const ALL = ["lib/gamma.ts", "main.ts", "src/alpha.ts", "src/beta.ts"];

describe("change classification", () => {
  const excluded = new Set(["library", ".semantic-trellis"]);
  const kind = (type: string, name: string | null): string =>
    classifyChange(type, name, excluded, pathMayHaveStructure);

  it("treats lost events and created, removed, or renamed entries as a change of the file set", () => {
    expect(kind("change", null)).toBe("shape");
    expect(kind("rename", "")).toBe("shape");
    expect(kind("rename", "src\\new.ts")).toBe("shape");
    // A directory moves with its files and is reported alone, whatever its name.
    expect(kind("rename", "packages\\com.example.tools")).toBe("shape");
    expect(kind("rename", "Assets\\Textures\\icon.png")).toBe("shape");
    expect(kind("change", "src\\.gitignore")).toBe("shape");
  });

  it("treats new content as a change only for a file that can be indexed", () => {
    expect(kind("change", "src\\deep\\module.ts")).toBe("content");
    expect(kind("change", "lua/game/Main.lua")).toBe("content");
    expect(kind("change", "Assets\\Textures\\icon.png")).toBe("none");
    // The directory itself is reported as changed when an entry in it is.
    expect(kind("change", "src\\deep")).toBe("none");
  });

  it("ignores everything below an excluded directory, in any letter case", () => {
    expect(kind("rename", "Library\\Cache\\file.cs")).toBe("none");
    expect(kind("change", "client\\LIBRARY\\script.cs")).toBe("none");
    expect(kind("change", ".semantic-trellis\\local\\structural-index.sqlite")).toBe("none");
    expect(kind("rename", ".semantic-trellis\\local\\structural-index.sqlite-wal")).toBe("none");
  });

  it("is offered only where it was measured", () => {
    expect(supportsChangeWatch("win32")).toBe(true);
    expect(supportsChangeWatch("linux")).toBe(false);
    expect(supportsChangeWatch("darwin")).toBe(false);
  });
});

describe("answering reads from a watch of the tree", () => {
  it("checks every indexed file for each read unless asked to watch", async () => {
    const root = await tree();
    await ensureStructuralIndex(root);

    expect(await checkedFiles(root)).toEqual(ALL);
    expect(await checkedFiles(root)).toEqual(ALL);
    expect(structuralWatchState(root)).toEqual({ state: "off", answered: 0 });
  });

  it("stops checking once the watch has seen a check agree with the index", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start });

    // The first read builds the index and checks the tree under the watch.
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).state).toBe("watching");
    expect(await checkedFiles(root)).toEqual([]);
    expect(await checkedFiles(root)).toEqual([]);
    expect(structuralWatchState(root).answered).toBe(2);
    expect(watch.state.started).toBe(1);
    expect(await found(root, "alpha")).toBe(true);
  });

  it("checks again as soon as the watch reports new content, and sees it", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start });
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);

    await appendFile(join(root, "src", "alpha.ts"), "export function added(): number { return 4; }\n");
    watch.reportContent();

    expect(await found(root, "added")).toBe(true);
    // The read after the refresh checks once more; then the watch answers again.
    expect(await checkedFiles(root)).toEqual(ALL);
    expect(await checkedFiles(root)).toEqual([]);
    expect(structuralWatchState(root).state).toBe("watching");
  });

  it("finds a new file when the watch reports a created entry", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start });
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);

    await put(root, "fresh/place/delta.ts", "export function delta(): number { return 5; }\n");
    watch.reportShape();

    expect(await found(root, "delta")).toBe(true);
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);
    expect(structuralWatchState(root).state).toBe("watching");
  });

  it("starts the watch again when the source policy changes", async () => {
    const root = await tree();
    await put(root, "generated/delta.ts", "export function delta(): number { return 5; }\n");
    const configFile = join(root, ".semantic-trellis", "config.json");
    const config = JSON.parse(await readFile(configFile, "utf8")) as {
      source: { excludeDirectories: string[] };
    };
    const { excludeDirectories } = config.source;
    const exclude = async (names: string[]): Promise<void> => {
      config.source.excludeDirectories = names;
      await writeFile(configFile, JSON.stringify(config), "utf8");
    };
    await exclude([...excludeDirectories, "generated"]);
    const watch = controlledWatch();
    const excluded: string[][] = [];
    watchStructuralChanges(root, {
      watch: (_root, options) => {
        excluded.push([...options.excludeDirectories]);
        return watch.start();
      },
    });
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);
    expect(await found(root, "delta")).toBe(false);
    expect(watch.state.started).toBe(1);

    // The running watch says nothing about a directory it leaves out.
    await exclude(excludeDirectories);
    expect(await found(root, "delta")).toBe(true);
    await ensureStructuralIndex(root);
    expect(watch.state.started).toBe(2);
    expect(excluded.map((names) => names.includes("generated"))).toEqual([true, false]);
    expect(await checkedFiles(root)).toEqual([]);
    expect(structuralWatchState(root).state).toBe("watching");
  });

  it("retires a watch that missed a change, at the next check of the tree", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 150 });
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);

    // An edit the watch does not report: the read is answered by the watch.
    await appendFile(join(root, "src", "beta.ts"), "export function missed(): number { return 6; }\n");
    expect(await found(root, "missed")).toBe(false);

    // Once the last check is older than the trust, a read checks the tree,
    // finds the edit, and stops relying on the watch.
    await wait(200);
    expect(await found(root, "missed")).toBe(true);
    expect(structuralWatchState(root).state).toBe("retired");

    // From then on every read checks, so an unreported edit is seen at once.
    await appendFile(join(root, "src", "beta.ts"), "export function later(): number { return 7; }\n");
    expect(await found(root, "later")).toBe(true);
    expect(await checkedFiles(root)).toEqual(ALL);
  });

  it("keeps a watch whose only fault is age", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 100 });
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);

    await wait(150);
    // The check agrees with the watch, so the watch answers again afterwards.
    expect(await checkedFiles(root)).toEqual(ALL);
    expect(await checkedFiles(root)).toEqual([]);
    expect(structuralWatchState(root).state).toBe("watching");
  });

  it("starts again after the watch failed, and checks until a check agrees", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start });
    await ensureStructuralIndex(root);
    expect(await checkedFiles(root)).toEqual([]);

    watch.state.alive = false;
    expect(await checkedFiles(root)).toEqual(ALL);
    expect(watch.state.started).toBe(2);
    // The tree is small, so that check walked it under the new watch.
    expect(await checkedFiles(root)).toEqual([]);
  });

  it("changes nothing where no watch is possible", async () => {
    const root = await tree();
    let asked = 0;
    watchStructuralChanges(root, {
      watch: () => {
        asked += 1;
        return null;
      },
    });
    await ensureStructuralIndex(root);

    expect(await checkedFiles(root)).toEqual(ALL);
    expect(await checkedFiles(root)).toEqual(ALL);
    expect(asked).toBe(1);
    expect(structuralWatchState(root)).toEqual({ state: "off", answered: 0 });
  });

  it("is not used with Git, which answers for the tree itself", async () => {
    const root = await tree();
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start });

    const built = await ensureStructuralIndex(root);
    expect(built.metrics.discoveryMode).toBe("git");
    expect(await checkedFiles(root)).toEqual(ALL);
    expect(structuralWatchState(root)).toEqual({ state: "off", answered: 0 });
    expect(watch.state.alive).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "sees edits, new files, and removed files through the watch of the operating system",
    async () => {
      const root = await tree();
      watchStructuralChanges(root);
      await ensureStructuralIndex(root);
      expect(structuralWatchState(root).state).toBe("watching");
      expect(await checkedFiles(root)).toEqual([]);

      await appendFile(join(root, "src", "alpha.ts"), "export function edited(): number { return 8; }\n");
      expect(await found(root, "edited")).toBe(true);

      await put(root, "brand/new/place/epsilon.ts", "export function epsilon(): number { return 9; }\n");
      expect(await found(root, "epsilon")).toBe(true);

      await rm(join(root, "lib", "gamma.ts"));
      expect(await found(root, "gamma")).toBe(false);

      // A file in the root itself, and a file in the directory created above.
      await appendFile(join(root, "main.ts"), "export function atRoot(): number { return 10; }\n");
      expect(await found(root, "atRoot")).toBe(true);
      await appendFile(
        join(root, "brand", "new", "place", "epsilon.ts"),
        "export function zeta(): number { return 11; }\n",
      );
      expect(await found(root, "zeta")).toBe(true);

      // The index is written inside the tree; that is never taken for a change.
      await ensureStructuralIndex(root);
      const answered = structuralWatchState(root).answered;
      for (let read = 0; read < 5; read += 1) expect(await checkedFiles(root)).toEqual([]);
      expect(structuralWatchState(root).answered).toBe(answered + 5);

      // Nothing was missed, so the watch still answers once a check agreed.
      await ensureStructuralIndex(root);
      expect(await checkedFiles(root)).toEqual([]);
      expect(structuralWatchState(root).state).toBe("watching");
      expect(structuralWatchState(root).answered).toBeGreaterThan(0);
    },
  );
});

describe("checking a watched tree beside its reads", () => {
  it("checks the tree at the start, so that the first read is answered by the watch", async () => {
    const root = await tree();
    await ensureStructuralIndex(root);
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 400, keepCheckedMs: 10_000 });

    // No read has checked the tree under the watch, and none has to.
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root)).toEqual({ state: "watching", answered: 1 });
    expect(watch.state.started).toBe(1);
    expect(await found(root, "alpha")).toBe(true);
  });

  it("repeats the check while reads keep coming, so that its age never makes a read wait", async () => {
    const root = await tree();
    await ensureStructuralIndex(root);
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 300, keepCheckedMs: 10_000 });
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).answered).toBe(1);

    // Three times the trust later the watch still answers: the check was repeated.
    await wait(900);
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root)).toEqual({ state: "watching", answered: 2 });
  });

  it("leaves the tree alone once no read came for the time asked for", async () => {
    const root = await tree();
    await ensureStructuralIndex(root);
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 200, keepCheckedMs: 300 });
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).answered).toBe(1);

    // Long after the last read no check is young enough, so this read makes one.
    await wait(1_200);
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root)).toEqual({ state: "watching", answered: 1 });
    // It agreed with the watch, which answers again.
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).answered).toBe(2);
  });

  it("leaves a change the watch missed to the next read, which then stops relying on the watch", async () => {
    const root = await tree();
    await ensureStructuralIndex(root);
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 2_000, keepCheckedMs: 10_000 });
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).answered).toBe(1);

    // An edit the watch does not report. The trust has not run out when the
    // next read comes, but a check beside the reads has seen the edit.
    await appendFile(join(root, "src", "beta.ts"), "export function missed(): number { return 6; }\n");
    await wait(1_500);
    expect(await found(root, "missed")).toBe(true);
    expect(structuralWatchState(root).state).toBe("retired");
  });

  it("sees a reported change at the next read, as without it", async () => {
    const root = await tree();
    await ensureStructuralIndex(root);
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 300, keepCheckedMs: 10_000 });
    await ensureStructuralIndex(root);

    await appendFile(join(root, "src", "alpha.ts"), "export function reported(): number { return 5; }\n");
    watch.reportContent();
    await wait(400);
    expect(await found(root, "reported")).toBe(true);
    // The watch reported it, so it is kept, and answers once a check agreed.
    expect(structuralWatchState(root).state).toBe("watching");
    await ensureStructuralIndex(root);
    const answered = structuralWatchState(root).answered;
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).answered).toBe(answered + 1);
  });

  it("starts no watch for a tree that Git answers for", async () => {
    const root = await tree();
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
    expect((await ensureStructuralIndex(root)).metrics.discoveryMode).toBe("git");
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 200, keepCheckedMs: 10_000 });

    await wait(300);
    expect(watch.state.started).toBe(0);
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root)).toEqual({ state: "off", answered: 0 });
  });

  it("waits for the first read where there is no index yet", async () => {
    const root = await tree();
    const watch = controlledWatch();
    watchStructuralChanges(root, { watch: watch.start, trustMs: 300, keepCheckedMs: 10_000 });
    await wait(150);
    expect(watch.state.started).toBe(0);

    // The first read builds the index and checks the tree under the watch.
    await ensureStructuralIndex(root);
    await ensureStructuralIndex(root);
    expect(structuralWatchState(root).state).toBe("watching");
    expect(structuralWatchState(root).answered).toBeGreaterThanOrEqual(1);
  });
});
