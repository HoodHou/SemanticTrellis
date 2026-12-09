import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  grepStructure,
  initializeProject,
} from "../src/application/index.js";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type FileContribution,
  type StructuralReference,
  type StructuralSymbol,
} from "../src/domain/structural.js";
import { projectLayout } from "../src/infrastructure/layout.js";
import { openSqliteDatabase } from "../src/infrastructure/sqlite.js";
import {
  createStructuralStore,
  openStructuralStore,
  type SqliteStructuralStore,
} from "../src/infrastructure/sqlite-structural-store.js";
import {
  resolutionLookupKeys,
  resolveFileReferences,
  resolveStructuralGraph,
} from "../src/structural/resolver.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-store-"));
  temporaryRoots.push(root);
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

function symbol(
  path: string,
  kind: StructuralSymbol["kind"],
  qualifiedName: string,
  overrides: Partial<StructuralSymbol> = {},
): StructuralSymbol {
  const name = qualifiedName.split(".").at(-1) ?? qualifiedName;
  return {
    id: kind === "file" ? `${path}#file` : `${path}#${kind}:${qualifiedName}`,
    path,
    name: kind === "file" ? path : name,
    qualifiedName: kind === "file" ? path : qualifiedName,
    kind,
    span: { startLine: 1, startColumn: 1, endLine: 9, endColumn: 2 },
    signature: kind === "file" ? path : `function ${name}()`,
    parentId: kind === "file" ? null : `${path}#file`,
    callArity: null,
    partial: false,
    ...overrides,
  };
}

function reference(
  owner: StructuralSymbol,
  kind: StructuralReference["kind"],
  targetName: string,
  ordinal: number,
  overrides: Partial<StructuralReference> = {},
): StructuralReference {
  return {
    id: `${owner.id}#ref:${kind}:${targetName}:${ordinal}`,
    path: owner.path,
    ownerSymbolId: owner.id,
    kind,
    targetName,
    targetQualifier: null,
    argumentCount: 0,
    line: 2 + ordinal,
    column: 5,
    ...overrides,
  };
}

function contribution(
  path: string,
  symbols: StructuralSymbol[],
  references: StructuralReference[],
  overrides: Partial<FileContribution> = {},
): FileContribution {
  return {
    path,
    hash: `${path}-hash`,
    sourceSize: 120,
    sourceMtimeMs: 1_732_950_000_123.456,
    language: "typescript",
    extractorVersion: "test",
    symbols,
    references,
    diagnostics: [],
    ...overrides,
  };
}

/** Contributions with the shapes that are easy to lose in a relational store. */
function sampleContributions(): Record<string, FileContribution> {
  const helperFile = symbol("src/helper.ts", "file", "");
  const helper = symbol("src/helper.ts", "function", "helper", {
    signature: 'function helper(): string // multi\nline "quoted" 注释',
    callArity: { min: 0, max: 0 },
  });
  const variadic = symbol("src/helper.ts", "function", "Tools.join", {
    callArity: { min: 1, max: null },
    partial: true,
  });
  const mainFile = symbol("src/main.ts", "file", "");
  const main = symbol("src/main.ts", "function", "main");
  const duplicateA = symbol("src/main.ts", "variable", "copy", {
    span: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 9 },
  });
  const duplicateB = symbol("src/main.ts", "variable", "copy", {
    span: { startLine: 7, startColumn: 1, endLine: 7, endColumn: 9 },
  });
  return {
    "src/helper.ts": contribution("src/helper.ts", [helperFile, helper, variadic], []),
    "src/main.ts": contribution(
      "src/main.ts",
      [mainFile, main, duplicateA, duplicateB],
      [
        reference(main, "call", "helper", 0),
        reference(main, "call", "join", 1, { targetQualifier: "Tools.join", argumentCount: 3 }),
        reference(main, "call", "__proto__", 2),
        reference(main, "call", "constructor", 3, { argumentCount: null }),
        reference(main, "import", "./helper.js", 4),
        // An id that does not start with its owner is stored as it is.
        reference(main, "call", "missing", 5, { id: "detached-reference-id" }),
      ],
      {
        diagnostics: [{
          path: "src/main.ts",
          code: "sample",
          message: "A sample diagnostic.",
          line: 4,
          column: 2,
        }],
      },
    ),
  };
}

/** Stores and resolves contributions the way a build does. */
function storeContributions(
  store: SqliteStructuralStore,
  contributions: Record<string, FileContribution>,
  trackDefinitions = false,
): string[] {
  for (const value of Object.values(contributions)) {
    store.replaceFile(value, { document: false, catalogEpoch: 0, trackDefinitions });
  }
  store.markPendingResolutions();
  const lookup = store.symbolLookup();
  const resolved: string[] = [];
  for (const path of store.pendingResolutionPage(100)) {
    const input = store.resolutionInput(path);
    if (input === null) continue;
    lookup.useFileSymbols(input.symbols);
    lookup.prime(resolutionLookupKeys(lookup, input.references));
    const resolution = resolveFileReferences(lookup, input.references);
    store.writeResolution(
      path,
      resolution.targets.map((target) => target?.id ?? null),
      resolution.metrics,
    );
    resolved.push(path);
  }
  expect(store.finish({
    discoveryMode: "git",
    repositoryRevision: "0123456789abcdef0123456789abcdef01234567",
    untrackedPaths: ["src/helper.ts"],
    extractorFingerprint: "fingerprint",
  })).toBe(true);
  return resolved.sort();
}

async function repository(): Promise<string> {
  const root = await temporaryRoot();
  await mkdir(join(root, "src"));
  await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  await writeFile(
    join(root, "src", "helper.ts"),
    "export function helper(): number { return 1; }\n",
    "utf8",
  );
  await writeFile(
    join(root, "src", "main.ts"),
    'import { helper } from "./helper.js";\nexport function main(): number { return helper(); }\n',
    "utf8",
  );
  await initializeProject(root);
  return root;
}

describe("structural index store", () => {
  it("round-trips contributions and resolves them like the in-memory resolver", async () => {
    const root = await temporaryRoot();
    const contributions = sampleContributions();
    const expected = resolveStructuralGraph(contributions);
    const store = createStructuralStore(root);
    let index;
    try {
      storeContributions(store, contributions);
      index = store.materialize();
      expect(store.totals()).toMatchObject({
        files: 2,
        symbols: 7,
        references: 6,
        diagnostics: 1,
        diagnosticFiles: 1,
        edges: expected.edges.length,
        resolution: expected.metrics,
      });
      expect(store.contribution("src/main.ts")).toEqual(contributions["src/main.ts"]);
      expect(store.contribution("src/absent.ts")).toBeNull();
    } finally {
      store.close();
    }

    expect(index.schemaVersion).toBe(STRUCTURAL_SCHEMA_VERSION);
    expect(index.contributions).toEqual(contributions);
    expect(expected.edges.length).toBeGreaterThanOrEqual(2);
    expect(index.edges).toEqual(expected.edges);
    expect(index.resolution).toEqual(expected.metrics);
    expect(index.resolutionByFile).toEqual(expected.metricsByFile);
    expect(index).toMatchObject({
      discoveryMode: "git",
      repositoryRevision: "0123456789abcdef0123456789abcdef01234567",
      untrackedPaths: ["src/helper.ts"],
      extractorFingerprint: "fingerprint",
    });
    // Reference names are source identifiers and must stay plain keys.
    expect(Object.keys(index.referenceFilesByName).sort()).toEqual([
      "./helper.js",
      "__imports__",
      "__proto__",
      "constructor",
      "helper",
      "join",
      "missing",
    ]);
    expect(index.referenceFilesByName.__proto__).toEqual(["src/main.ts"]);
    expect(index.referenceNamesByFile["src/helper.ts"]).toEqual([]);
  });

  it("stores a batch of writes together, or none of them when one fails", async () => {
    const root = await temporaryRoot();
    const sample = sampleContributions();
    const options = { document: false, catalogEpoch: 0, trackDefinitions: false };
    const store = createStructuralStore(root);
    try {
      expect(() => store.batch(() => {
        store.replaceFile(sample["src/helper.ts"]!, options);
        throw new Error("stop");
      })).toThrow("stop");
      expect(store.file("src/helper.ts")).toBeNull();
      expect(store.fileCount()).toBe(0);

      // A batch returns what its writes return and nests inside another one.
      const stored = store.batch(() => {
        store.replaceFile(sample["src/helper.ts"]!, options);
        store.batch(() => store.replaceFile(sample["src/main.ts"]!, options));
        return store.fileCount();
      });
      expect(stored).toBe(2);
    } finally {
      store.close();
    }

    // Both files were committed: another connection reads them.
    const reopened = openStructuralStore(root);
    try {
      expect(reopened?.file("src/helper.ts")?.hash).toBe(sample["src/helper.ts"]!.hash);
      expect(reopened?.file("src/main.ts")?.hash).toBe(sample["src/main.ts"]!.hash);
    } finally {
      reopened?.close();
    }
  });

  it("finds the same symbols through the text index as by reading every row", async () => {
    const indexedRoot = await temporaryRoot();
    const scannedRoot = await temporaryRoot();
    const options = { document: false, catalogEpoch: 0, trackDefinitions: false };
    // A subtree large enough for the text index to serve a path prefix as well.
    const generatedFile = symbol("big/generated.ts", "file", "");
    const generated = contribution(
      "big/generated.ts",
      [
        generatedFile,
        ...Array.from({ length: 9_000 }, (_, index) =>
          symbol("big/generated.ts", "function", `Generated.entry${index}`, {
            signature: `function entry${index}(value: number)`,
          })),
      ],
      [],
    );
    const contributions = { ...sampleContributions(), "big/generated.ts": generated };
    for (const root of [indexedRoot, scannedRoot]) {
      const store = createStructuralStore(root);
      storeContributions(store, contributions);
      store.close();
    }
    // A SQLite build without the trigram module has no such table.
    const database = openSqliteDatabase(projectLayout(scannedRoot).structuralIndexFile);
    database.exec("DROP TABLE symbol_text");
    database.close();

    const needleLists = [
      ["helper"], ["hel"], ["he"], ["join", "tools.join"], ["src/main"], ['"quoted"'],
      ['line "quoted" 注'], ["注释"], ["zzz"], ["main", "x"], ["copy", "helper", "src"],
      ["entry42"], ["entry9", "generated"], ["big/generated"], [],
    ];
    const compare = (): void => {
      const indexed = openStructuralStore(indexedRoot)!;
      const scanned = openStructuralStore(scannedRoot)!;
      try {
        for (const needles of needleLists) {
          for (const prefix of [null, "src", "big"]) {
            const candidates = (store: SqliteStructuralStore): string[] =>
              [...store.searchCandidates(needles, prefix, true)]
                .map((candidate) => `${candidate.symbol.id} ${candidate.inDegree}`)
                .sort();
            // Variables are few, so the answer stays small on the large subtree.
            const unmatched = (store: SqliteStructuralStore): string[] =>
              [...store.unmatchedSymbolIds(needles, ["variable"], null, prefix)].sort();
            const label = `${JSON.stringify(needles)} under ${prefix}`;
            expect(candidates(indexed), label).toEqual(candidates(scanned));
            expect(unmatched(indexed), label).toEqual(unmatched(scanned));
            expect(indexed.termFrequencies(needles, prefix), label)
              .toEqual(scanned.termFrequencies(needles, prefix));
          }
        }
      } finally {
        indexed.close();
        scanned.close();
      }
    };
    compare();
    // The index does find something: these were not pairs of empty answers.
    const first = openStructuralStore(indexedRoot)!;
    try {
      // entry42, entry420 to entry429, and entry4200 to entry4299.
      expect([...first.searchCandidates(["entry42"], "big", false)]).toHaveLength(111);
      expect([...first.searchCandidates(['"quoted"'], null, false)].map(
        (candidate) => candidate.symbol.id,
      )).toEqual(["src/helper.ts#function:helper"]);
    } finally {
      first.close();
    }

    // The index follows a replaced and a removed file; a store without it still writes.
    const helperFile = symbol("src/helper.ts", "file", "");
    const renamed = contribution(
      "src/helper.ts",
      [helperFile, symbol("src/helper.ts", "function", "helperRenamed")],
      [],
    );
    for (const root of [indexedRoot, scannedRoot]) {
      const store = createStructuralStore(root);
      store.replaceFile(renamed, options);
      expect(store.removeFile("src/main.ts", false)).toBe(true);
      store.close();
    }
    needleLists.push(["helperrenamed"], ["renamed"]);
    compare();
    const indexed = openStructuralStore(indexedRoot)!;
    try {
      expect([...indexed.searchCandidates(["tools.join"], null, false)]).toEqual([]);
      expect([...indexed.searchCandidates(["helperrenamed"], null, false)]).toHaveLength(1);
    } finally {
      indexed.close();
    }
    // Two stores of nine thousand symbols each; the default limit is tight under load.
  }, 30_000);

  it("pages the files that hold a source term, and every file whose terms are unknown", async () => {
    const root = await temporaryRoot();
    const options = { document: false, catalogEpoch: 0, trackDefinitions: false };
    const file = (path: string): FileContribution =>
      contribution(path, [symbol(path, "file", "")], []);
    const store = createStructuralStore(root);
    const paths = (terms: string[], after: string | null = null, limit = 10, prefix?: string): string[] =>
      store.sourceTermFilePage(terms, after, limit, prefix).map((indexed) => indexed.path);
    try {
      store.replaceFile(file("lib/a.lua"), { ...options, sourceTerms: ["缓存", "配置"] });
      store.replaceFile(file("lib/b.lua"), { ...options, sourceTerms: ["信息"] });
      // Known to hold no term at all.
      store.replaceFile(file("lib/c.lua"), { ...options, sourceTerms: [] });
      // Stored without its text: it may hold any term.
      store.replaceFile(file("other/d.lua"), options);

      expect(paths(["配置"])).toEqual(["lib/a.lua", "other/d.lua"]);
      expect(paths(["信息", "缓存"])).toEqual(["lib/a.lua", "lib/b.lua", "other/d.lua"]);
      expect(paths(["没有"])).toEqual(["other/d.lua"]);
      expect(paths(["信息", "缓存"], null, 10, "lib")).toEqual(["lib/a.lua", "lib/b.lua"]);
      expect(paths(["信息", "缓存"], "lib/a.lua", 1)).toEqual(["lib/b.lua"]);
      // No term to look for: every file, as an ordinary page.
      expect(paths([])).toEqual(["lib/a.lua", "lib/b.lua", "lib/c.lua", "other/d.lua"]);

      // The index follows a file that is replaced or removed.
      store.replaceFile(file("lib/a.lua"), { ...options, sourceTerms: ["信息"] });
      expect(paths(["配置"])).toEqual(["other/d.lua"]);
      expect(paths(["信息"])).toEqual(["lib/a.lua", "lib/b.lua", "other/d.lua"]);
      expect(store.removeFile("lib/b.lua", false)).toBe(true);
      expect(paths(["信息"])).toEqual(["lib/a.lua", "other/d.lua"]);
      // A file that loses its terms no longer counts as unknown either.
      store.replaceFile(file("other/d.lua"), { ...options, sourceTerms: ["配置"] });
      expect(paths(["信息"])).toEqual(["lib/a.lua"]);
    } finally {
      store.close();
    }

    // A SQLite build without the full-text module has no term index: every file may match.
    const database = openSqliteDatabase(projectLayout(root).structuralIndexFile);
    database.exec("DROP TABLE source_terms");
    database.close();
    const plain = createStructuralStore(root);
    try {
      plain.replaceFile(file("lib/e.lua"), { ...options, sourceTerms: ["别的"] });
      expect(plain.sourceTermFilePage(["信息"], null, 10).map((indexed) => indexed.path)).toEqual([
        "lib/a.lua",
        "lib/c.lua",
        "lib/e.lua",
        "other/d.lua",
      ]);
    } finally {
      plain.close();
    }
  });

  it("keeps the words of every file and names the ones that hold a text", async () => {
    const root = await temporaryRoot();
    const options = { document: false, catalogEpoch: 0, trackDefinitions: false };
    const file = (path: string): FileContribution =>
      contribution(path, [symbol(path, "file", "")], []);
    const store = createStructuralStore(root);
    const holding = (text: string, limit = 10): string[] | null =>
      store.sourceWordsHolding(text, limit)?.sort() ?? null;
    try {
      // CJK terms and the term of a long run are no words.
      store.replaceFile(file("lib/a.lua"), {
        ...options,
        sourceTerms: ["SaveScore", "OnSaveScoreDone", "40404", "缓存", "*"],
      });
      store.replaceFile(file("lib/b.lua"), { ...options, sourceTerms: ["savescore", "940404", "SaveScore"] });
      // Stored without its text: it adds no word.
      store.replaceFile(file("lib/c.lua"), options);

      // Whatever the letter case of the text or of the word.
      expect(holding("aveSco")).toEqual(["OnSaveScoreDone", "SaveScore", "savescore"]);
      expect(holding("SAVESCORE")).toEqual(["OnSaveScoreDone", "SaveScore", "savescore"]);
      expect(holding("40404")).toEqual(["40404", "940404"]);
      expect(holding("Done")).toEqual(["OnSaveScoreDone"]);
      expect(holding("缓存x")).toEqual([]);
      expect(holding("NoSuchWord")).toEqual([]);
      // Three characters in a word are not yet the text in that order.
      expect(holding("SaveDone")).toEqual([]);
      // Shorter than the index can answer for, and more words than asked for.
      expect(holding("Pi")).toBeNull();
      expect(holding("ave", 2)).toBeNull();
      expect(holding("ave", 3)).toEqual(["OnSaveScoreDone", "SaveScore", "savescore"]);

      // Words are only added: one whose file is gone still stands, and finds no file.
      expect(store.removeFile("lib/b.lua", false)).toBe(true);
      store.replaceFile(file("lib/a.lua"), { ...options, sourceTerms: ["Other"] });
      expect(holding("aveSco")).toEqual(["OnSaveScoreDone", "SaveScore", "savescore"]);
      expect(store.sourceTermFilePage(["savescore"], null, 10).map((indexed) => indexed.path))
        .toEqual(["lib/c.lua"]);
      expect(holding("Other")).toEqual(["Other"]);
    } finally {
      store.close();
    }

    // A SQLite build without the trigram tokenizer keeps no vocabulary: it cannot tell.
    const database = openSqliteDatabase(projectLayout(root).structuralIndexFile);
    database.exec("DROP TRIGGER source_words_text");
    database.exec("DROP TABLE source_word_text");
    database.exec("DROP TABLE source_words");
    database.close();
    const plain = createStructuralStore(root);
    try {
      plain.replaceFile(file("lib/d.lua"), { ...options, sourceTerms: ["SaveScore"] });
      expect(plain.sourceWordsHolding("aveSco", 10)).toBeNull();
      // The term index still names the files of a whole word.
      expect(plain.sourceTermFilePage(["SaveScore"], null, 10).map((indexed) => indexed.path))
        .toEqual(["lib/c.lua", "lib/d.lua"]);
    } finally {
      plain.close();
    }
  });

  it("leaves one database file and no connection behind", async () => {
    const root = await temporaryRoot();
    const store = createStructuralStore(root);
    storeContributions(store, sampleContributions());
    store.close();

    const layout = projectLayout(root);
    expect(await readdir(layout.localDirectory)).toEqual(["structural-index.sqlite"]);
    // No handle is held, so the local state can be removed on every platform.
    await rm(layout.localDirectory, { recursive: true });
    expect(openStructuralStore(root)).toBeNull();
  });

  it("marks only the files that reference a changed definition", async () => {
    const root = await temporaryRoot();
    const contributions = sampleContributions();
    const unrelatedFile = symbol("src/unrelated.ts", "file", "");
    const unrelated = symbol("src/unrelated.ts", "function", "unrelated");
    contributions["src/unrelated.ts"] = contribution(
      "src/unrelated.ts",
      [unrelatedFile, unrelated],
      [reference(unrelated, "call", "elsewhere", 0)],
    );
    const store = createStructuralStore(root);
    try {
      expect(storeContributions(store, contributions)).toEqual([
        "src/helper.ts",
        "src/main.ts",
        "src/unrelated.ts",
      ]);

      // A body-only edit keeps every definition, so only the file itself is resolved.
      const sameDefinitions = { ...contributions["src/helper.ts"]!, hash: "edited" };
      expect(storeContributions(store, { "src/helper.ts": sameDefinitions }, true)).toEqual([
        "src/helper.ts",
      ]);

      // Renaming helper changes a name that src/main.ts references.
      const helperFile = symbol("src/helper.ts", "file", "");
      const renamed = contribution(
        "src/helper.ts",
        [helperFile, symbol("src/helper.ts", "function", "helperRenamed")],
        [],
      );
      expect(storeContributions(store, { "src/helper.ts": renamed }, true)).toEqual([
        "src/helper.ts",
        "src/main.ts",
      ]);
      const index = store.materialize();
      expect(index.edges.some((edge) => edge.to === "src/helper.ts#function:helper")).toBe(false);

      // Removing a file changes the file set, so files with imports are resolved again.
      expect(store.removeFile("src/unrelated.ts", true)).toBe(true);
      expect(store.header().complete).toBe(false);
      store.markPendingResolutions();
      expect(store.pendingResolutionPage(10)).toEqual(["src/main.ts"]);
    } finally {
      store.close();
    }
  });

  it("removes the index files of earlier formats when the database is created", async () => {
    const root = await temporaryRoot();
    const layout = projectLayout(root);
    await mkdir(layout.localDirectory, { recursive: true });
    for (const legacy of layout.legacyStructuralIndexFiles) {
      await writeFile(legacy, '{"record":"header","schemaVersion":9}\n', "utf8");
    }
    expect(openStructuralStore(root)).toBeNull();

    createStructuralStore(root).close();

    for (const legacy of layout.legacyStructuralIndexFiles) {
      await expect(stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const store = openStructuralStore(root);
    expect(store?.header().complete).toBe(false);
    expect(store?.fileCount()).toBe(0);
    store?.close();
  });

  it("empties a database of another schema version in place", async () => {
    const root = await temporaryRoot();
    const layout = projectLayout(root);
    const store = createStructuralStore(root);
    storeContributions(store, sampleContributions());
    store.close();
    const database = openSqliteDatabase(layout.structuralIndexFile);
    database.exec(`PRAGMA user_version = ${STRUCTURAL_SCHEMA_VERSION - 1}`);
    database.exec("CREATE TABLE earlier_format (value TEXT)");
    database.close();

    expect(openStructuralStore(root)).toBeNull();

    const recreated = createStructuralStore(root);
    try {
      expect(recreated.fileCount()).toBe(0);
      expect(recreated.header().complete).toBe(false);
      expect(recreated.contribution("src/main.ts")).toBeNull();
    } finally {
      recreated.close();
    }
    const inspected = openSqliteDatabase(layout.structuralIndexFile);
    const tables = inspected
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'earlier_format'")
      .all();
    inspected.close();
    expect(tables).toEqual([]);
  });

  it("replaces a file that is not a database", async () => {
    const root = await temporaryRoot();
    const layout = projectLayout(root);
    await mkdir(layout.localDirectory, { recursive: true });
    await writeFile(layout.structuralIndexFile, "this is not a database ".repeat(200), "utf8");

    expect(openStructuralStore(root)).toBeNull();

    const store = createStructuralStore(root);
    try {
      storeContributions(store, sampleContributions());
      expect(store.header().complete).toBe(true);
    } finally {
      store.close();
    }
  });

  it("rebuilds from the earlier record format through a normal build", async () => {
    const root = await repository();
    const layout = projectLayout(root);
    await mkdir(layout.localDirectory, { recursive: true });
    await writeFile(layout.legacyStructuralIndexFiles[0]!, '{"record":"header"}\n', "utf8");

    const built = await buildStructuralIndex(root);

    expect(built.metrics.parsedFiles).toBe(2);
    await expect(stat(layout.legacyStructuralIndexFiles[0]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(Object.keys(built.index.contributions)).toEqual(["src/helper.ts", "src/main.ts"]);
    expect((await buildStructuralIndex(root)).metrics.parsedFiles).toBe(0);
  });

  it("returns metrics without loading the index until a caller asks for it", async () => {
    const root = await repository();
    const built = await buildStructuralIndex(root);

    // Copying or serializing a result must not read the whole index.
    expect(Object.keys(built)).toEqual(["metrics"]);
    expect(JSON.stringify(built)).not.toContain("contributions");
    expect({ ...built }).toEqual({ metrics: built.metrics });

    const index = built.index;
    expect(Object.keys(index.contributions)).toEqual(["src/helper.ts", "src/main.ts"]);
    expect(built.index).toBe(index);
    expect(built.metrics).toMatchObject({
      symbols: Object.values(index.contributions)
        .reduce((total, value) => total + value.symbols.length, 0),
      edges: index.edges.length,
    });
  });

  it("matches anchored expressions per line and skips files without the literal", async () => {
    const root = await repository();
    await buildStructuralIndex(root);

    // The match starts the second line of its file, not the file itself.
    const anchored = await grepStructure(root, "^export function main", { fixed: false });
    expect(anchored).toMatchObject({ totalHits: 1, filesSearched: 2 });
    expect(anchored.groups[0]?.hits[0]).toMatchObject({ line: 2, column: 1 });

    const insensitive = await grepStructure(root, "EXPORT FUNCTION HELPER", { ignoreCase: true });
    expect(insensitive.totalHits).toBe(1);
    expect(insensitive.groups[0]?.path).toBe("src/helper.ts");

    const absent = await grepStructure(root, "no such text");
    expect(absent).toMatchObject({ totalHits: 0, filesSearched: 2, groups: [] });
  });

  it("finishes an interrupted build without parsing stored files again", async () => {
    const root = await repository();
    const complete = await buildStructuralIndex(root);
    const helper = complete.index.contributions["src/helper.ts"]!;

    // A build that stops after storing a file leaves the index incomplete.
    const store = createStructuralStore(root);
    store.replaceFile(helper, { document: false, catalogEpoch: 1, trackDefinitions: true });
    expect(store.header().complete).toBe(false);
    store.close();

    const grep = await grepStructure(root, "helper(", { repairStale: true });
    expect(grep.totalHits).toBe(2);
    const reopened = openStructuralStore(root);
    expect(reopened?.header().complete).toBe(true);
    reopened?.close();

    const resumed = await buildStructuralIndex(root);
    expect(resumed.metrics).toMatchObject({ parsedFiles: 0, reusedFiles: 2 });
    expect(resumed.index.edges).toEqual(complete.index.edges);
  });
});
