import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TypeScriptLanguageAdapter } from "../src/adapters/typescript/typescript-adapter.js";
import { buildStructuralIndex, grepStructure, initializeProject } from "../src/application/index.js";
import { SqliteStructuralStore } from "../src/infrastructure/sqlite-structural-store.js";

const FILES = 150;
const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

const name = (index: number): string => `step${String(index).padStart(3, "0")}`;

/** A chain of small files without Git; each one calls the one before it. */
async function chain(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-batches-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  for (let index = 0; index < FILES; index += 1) {
    const source = index === 0
      ? `export function ${name(0)}(): number { return 0; }\n`
      : `import { ${name(index - 1)} } from "./${name(index - 1)}.js";\n` +
        `export function ${name(index)}(): number { return ${name(index - 1)}() + 1; }\n`;
    await writeFile(join(root, "src", `${name(index)}.ts`), source, "utf8");
  }
  await initializeProject(root);
  return root;
}

describe("structural build write batches", () => {
  it("commits the rows of parsed files in batches instead of one by one", async () => {
    const root = await chain();
    const prototype = SqliteStructuralStore.prototype;
    const original = { batch: prototype.batch, replaceFile: prototype.replaceFile };
    const sizes: number[] = [];
    let depth = 0;
    let insideBatch = 0;
    let outsideBatch = 0;
    prototype.batch = function batch<T>(this: SqliteStructuralStore, write: () => T): T {
      const before = insideBatch;
      depth += 1;
      try {
        return original.batch.call(this, write) as T;
      } finally {
        depth -= 1;
        if (depth === 0 && insideBatch > before) sizes.push(insideBatch - before);
      }
    };
    prototype.replaceFile = function replaceFile(this: SqliteStructuralStore, contribution, options) {
      if (depth === 0) outsideBatch += 1;
      else insideBatch += 1;
      original.replaceFile.call(this, contribution, options);
    };

    let built;
    try {
      built = await buildStructuralIndex(root);
    } finally {
      prototype.batch = original.batch;
      prototype.replaceFile = original.replaceFile;
    }

    expect(built.metrics).toMatchObject({ discoveryMode: "filesystem", parsedFiles: FILES });
    expect(outsideBatch).toBe(0);
    expect(sizes).toEqual([64, 64, 22]);

    // Every file was stored and resolved: each call reaches the file before it.
    const calls = built.index.edges.filter((edge) => edge.kind === "call");
    expect(calls).toHaveLength(FILES - 1);
    expect((await grepStructure(root, `${name(FILES - 1)}(`)).totalHits).toBe(1);
    expect((await buildStructuralIndex(root)).metrics).toMatchObject({
      parsedFiles: 0,
      reusedFiles: FILES,
    });
  });

  it("keeps the files parsed before a build fails", async () => {
    const root = await chain();
    const extract = TypeScriptLanguageAdapter.prototype.extract;
    let parsed = 0;
    vi.spyOn(TypeScriptLanguageAdapter.prototype, "extract").mockImplementation(
      function failing(this: TypeScriptLanguageAdapter, input) {
        parsed += 1;
        if (parsed === 100) throw new Error("parser stopped");
        return extract.call(this, input);
      },
    );

    await expect(buildStructuralIndex(root)).rejects.toThrow("parser stopped");
    vi.restoreAllMocks();

    // Ninety-nine files were parsed; the unfinished batch is stored as well.
    const resumed = await buildStructuralIndex(root);
    expect(resumed.metrics).toMatchObject({ parsedFiles: FILES - 99, reusedFiles: 99 });
    expect(resumed.index.edges.filter((edge) => edge.kind === "call")).toHaveLength(FILES - 1);
  });
});
