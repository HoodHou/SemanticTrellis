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
const { TypeScriptLanguageAdapter } = await import(
  "../src/adapters/typescript/typescript-adapter.js"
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
  it("yields while parsing by the amount parsed", async () => {
    const root = await emptyRepository();
    // Twelve files of about 60,000 characters: the 256 KiB budget is crossed
    // at least twice, whatever the timing.
    const body = Array.from(
      { length: 1_000 },
      (_, index) => `export function generated${index}(): number { return ${index}; }`,
    ).join("\n");
    for (let index = 0; index < 12; index += 1) {
      await writeFile(join(root, "src", `generated${index}.ts`), `${body}\n`, "utf8");
    }
    await initializeProject(root);
    yields.count = 0;

    const cold = await buildStructuralIndex(root);
    expect(cold.metrics.parsedFiles).toBe(12);
    expect(yields.count).toBeGreaterThanOrEqual(2);

    const afterCold = yields.count;
    const warm = await buildStructuralIndex(root);
    expect(warm.metrics.parsedFiles).toBe(0);
    expect(yields.count).toBe(afterCold);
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
    const extract = vi.spyOn(TypeScriptLanguageAdapter.prototype, "extract");
    const stale = await Promise.all([
      grepStructure(root, "helper", { repairStale: true }),
      grepStructure(root, "helper", { repairStale: true }),
      grepStructure(root, "helper", { repairStale: true }),
    ]);
    expect(stale.map((result) => result.filesSearched)).toEqual([3, 3, 3]);
    expect(new Set(stale.map((result) => result.totalHits)).size).toBe(1);
    // Three changed files parsed once each, not once per overlapping read.
    expect(extract).toHaveBeenCalledTimes(3);
    extract.mockRestore();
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
