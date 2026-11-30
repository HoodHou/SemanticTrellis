import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type StructuralEdge,
  type StructuralIndex,
} from "../src/domain/structural.js";
import { projectLayout } from "../src/infrastructure/layout.js";
import {
  loadStructuralIndex,
  readStructuralIndexFile,
  saveStructuralIndex,
} from "../src/infrastructure/structural-store.js";

const temporaryRoots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-store-"));
  temporaryRoots.push(root);
  return root;
}

function sampleIndex(edgeCount: number): StructuralIndex {
  const edges: StructuralEdge[] = Array.from({ length: edgeCount }, (_, index) => ({
    id: `src/main.ts#main->src/helper.ts#helper@${index}`,
    from: "src/main.ts#main",
    to: "src/helper.ts#helper",
    kind: "call",
    referenceId: `src/main.ts#main:call:helper:${index}`,
  }));
  const referenceFilesByName = Object.create(null) as Record<string, string[]>;
  referenceFilesByName.helper = ["src/main.ts"];
  referenceFilesByName.__proto__ = ["src/main.ts"];
  referenceFilesByName.constructor = ["src/helper.ts"];
  const metrics = {
    resolvedReferences: 1,
    unresolvedReferences: 0,
    ambiguousReferences: 0,
    unknownReceiverReferences: 0,
  };
  return {
    schemaVersion: STRUCTURAL_SCHEMA_VERSION,
    discoveryMode: "git",
    repositoryRevision: "0123456789abcdef0123456789abcdef01234567",
    untrackedPaths: ["src/helper.ts"],
    contributions: {
      "src/helper.ts": {
        path: "src/helper.ts",
        hash: "helper-hash",
        sourceSize: 46,
        sourceMtimeMs: 1,
        language: "typescript",
        extractorVersion: "test",
        symbols: [{
          id: "src/helper.ts#helper",
          path: "src/helper.ts",
          name: "helper",
          qualifiedName: "helper",
          kind: "function",
          span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 46 },
          signature: "function helper(): string // multi\nline \"quoted\" 注释",
          parentId: "src/helper.ts#file",
          callArity: { min: 0, max: 0 },
          partial: false,
        }],
        references: [],
        diagnostics: [],
      },
      "src/main.ts": {
        path: "src/main.ts",
        hash: "main-hash",
        sourceSize: 80,
        sourceMtimeMs: 2,
        language: "typescript",
        extractorVersion: "test",
        symbols: [],
        references: [{
          id: "src/main.ts#main:call:helper:0",
          path: "src/main.ts",
          ownerSymbolId: "src/main.ts#main",
          kind: "call",
          targetName: "helper",
          targetQualifier: null,
          argumentCount: 0,
          line: 2,
          column: 40,
        }],
        diagnostics: [],
      },
    },
    edges,
    resolution: metrics,
    resolutionByFile: { "src/main.ts": metrics },
    referenceFilesByName,
    referenceNamesByFile: { "src/main.ts": ["__proto__", "helper"] },
    extractorFingerprint: "fingerprint",
  };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("structural index store", () => {
  it("round-trips an index through newline-delimited records", async () => {
    const root = await temporaryRoot();
    const index = sampleIndex(3);
    await saveStructuralIndex(root, index);

    const loaded = await readStructuralIndexFile(projectLayout(root).structuralIndexFile);

    expect(loaded).toEqual(index);
    expect(Object.keys(loaded?.referenceFilesByName ?? {}).sort()).toEqual([
      "__proto__",
      "constructor",
      "helper",
    ]);
    expect(loaded?.referenceFilesByName.__proto__).toEqual(["src/main.ts"]);
    expect(await loadStructuralIndex(root)).toBe(index);
  });

  it("splits large collections so no record approaches the string limit", async () => {
    const root = await temporaryRoot();
    const index = sampleIndex(30_000);
    await saveStructuralIndex(root, index);

    const path = projectLayout(root).structuralIndexFile;
    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    const edgeRecords = lines.filter((line) => line.startsWith('{"record":"edges"'));

    expect(edgeRecords.length).toBeGreaterThan(1);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(2 * 1024 * 1024);
    expect((await readStructuralIndexFile(path))?.edges).toEqual(index.edges);
  });

  it("treats a truncated or foreign document as a missing index", async () => {
    const root = await temporaryRoot();
    await saveStructuralIndex(root, sampleIndex(3));
    const path = projectLayout(root).structuralIndexFile;
    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);

    await writeFile(path, `${lines.slice(0, -1).join("\n")}\n`, "utf8");
    expect(await readStructuralIndexFile(path)).toBeNull();

    await writeFile(path, `${lines.slice(0, 2).join("\n")}\n{"record":"edg`, "utf8");
    expect(await readStructuralIndexFile(path)).toBeNull();

    const olderHeader = lines[0]?.replace(
      `"schemaVersion":${STRUCTURAL_SCHEMA_VERSION}`,
      '"schemaVersion":8',
    );
    await writeFile(path, `${[olderHeader, ...lines.slice(1)].join("\n")}\n`, "utf8");
    expect(await readStructuralIndexFile(path)).toBeNull();
    expect(await loadStructuralIndex(root)).toBeNull();
  });

  it("ignores the legacy single-document index and removes it on save", async () => {
    const root = await temporaryRoot();
    const layout = projectLayout(root);
    await mkdir(layout.localDirectory, { recursive: true });
    await writeFile(
      layout.legacyStructuralIndexFile,
      JSON.stringify({ schemaVersion: 8, discoveryMode: "git", contributions: {}, edges: [] }),
      "utf8",
    );

    expect(await loadStructuralIndex(root)).toBeNull();

    await saveStructuralIndex(root, sampleIndex(1));
    await expect(stat(layout.legacyStructuralIndexFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await loadStructuralIndex(root)).not.toBeNull();
  });
});
