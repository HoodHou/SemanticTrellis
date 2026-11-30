import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const yields = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/infrastructure/event-loop.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/event-loop.js")>();
  return {
    ...original,
    yieldToEventLoop: async (): Promise<void> => {
      yields.count += 1;
      await original.yieldToEventLoop();
    },
  };
});

const { buildStructuralIndex, grepStructure, initializeProject } = await import(
  "../src/application/index.js"
);

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function emptyRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-build-memory-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  return root;
}

async function writeSources(root: string, suffix = ""): Promise<void> {
  await writeFile(
    join(root, "src", "helper.ts"),
    `export function helper(): number { return 1; }${suffix}\n`,
    "utf8",
  );
  await writeFile(
    join(root, "src", "main.ts"),
    `import { helper } from "./helper.js";\nexport function main(): number { return helper(); }${suffix}\n`,
    "utf8",
  );
  await writeFile(
    join(root, "src", "extra.ts"),
    `import { main } from "./main.js";\nexport const extra = main();${suffix}\n`,
    "utf8",
  );
}

async function fixture(): Promise<string> {
  const root = await emptyRepository();
  await writeSources(root);
  await initializeProject(root);
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("structural build memory bounds", () => {
  it("yields to the event loop after every parsed file", async () => {
    const root = await fixture();
    yields.count = 0;

    const cold = await buildStructuralIndex(root);
    expect(cold.metrics.parsedFiles).toBe(3);
    expect(yields.count).toBe(3);

    const warm = await buildStructuralIndex(root);
    expect(warm.metrics.parsedFiles).toBe(0);
    expect(yields.count).toBe(3);
  });

  it("runs overlapping builds one at a time so only the first one parses", async () => {
    const root = await fixture();

    const cold = await Promise.all([
      buildStructuralIndex(root),
      buildStructuralIndex(root),
      buildStructuralIndex(root),
    ]);
    expect(cold.map((result) => result.metrics.parsedFiles)).toEqual([3, 0, 0]);
    expect(cold.map((result) => result.metrics.reusedFiles)).toEqual([0, 3, 3]);

    await writeSources(root, " // changed");
    yields.count = 0;
    const stale = await Promise.all([
      grepStructure(root, "helper", { repairStale: true }),
      grepStructure(root, "helper", { repairStale: true }),
      grepStructure(root, "helper", { repairStale: true }),
    ]);
    expect(stale.map((result) => result.filesSearched)).toEqual([3, 3, 3]);
    expect(new Set(stale.map((result) => result.totalHits)).size).toBe(1);
    expect(yields.count).toBe(3);
  });

  it("does not let a failed build block the next one", async () => {
    const root = await emptyRepository();
    await writeSources(root);

    await expect(buildStructuralIndex(root)).rejects.toThrow();

    await initializeProject(root);
    const recovered = await buildStructuralIndex(root);
    expect(recovered.metrics.parsedFiles).toBe(3);
  });
});
