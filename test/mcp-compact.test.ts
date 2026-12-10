import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  askProject,
  getFileSymbols,
  grepStructure,
  initializeProject,
  searchProjectSymbols,
  traceProjectStructure,
} from "../src/application/index.js";
import {
  compactAsk,
  compactFileSymbols,
  compactGrep,
  compactSymbolSearch,
  compactTrace,
} from "../src/application/agent-views.js";
import {
  fileSymbolsOutputSchema,
  structuralAskOutputSchema,
  structuralGrepOutputSchema,
  structuralSymbolSearchOutputSchema,
  structuralTraceOutputSchema,
} from "../src/mcp/schemas.js";

const temporaryRoots: string[] = [];
const CALLERS = 30;

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

/** One shared helper, callers in two files, and a file of many functions. */
async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-compact-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src", "features"), { recursive: true });
  await writeFile(
    join(root, "src", "shared.ts"),
    "export function sharedHelper(value: number): number {\n  return value + 1;\n}\n",
    "utf8",
  );
  const callers = Array.from({ length: CALLERS }, (_, index) => [
    `export function caller${index}(input: number): number {`,
    "  // Two call sites in one function are one fact for a reader of the graph.",
    "  const first = sharedHelper(input);",
    "  const second = sharedHelper(first);",
    `  return second + ${index};`,
    "}",
    "",
  ].join("\n"));
  for (const name of ["alpha", "beta"]) {
    await writeFile(
      join(root, "src", "features", `${name}.ts`),
      `import { sharedHelper } from "../shared.js";\n\n${callers.join("\n")}`,
      "utf8",
    );
  }
  // Two files share a base name, so asking by base name returns both.
  await writeFile(join(root, "src", "index.ts"), "export const first = 1;\n", "utf8");
  await writeFile(
    join(root, "src", "features", "index.ts"),
    "export const second = [1, 2].map((value) => value + 1).map((value) => value + 2);\n",
    "utf8",
  );
  await initializeProject(root);
  return root;
}

const characters = (value: unknown): number => JSON.stringify(value).length;

describe("compact views for agents", () => {
  it("returns a file outline smaller than the file and smaller than the full result", async () => {
    const root = await repository();
    const full = await getFileSymbols(root, "src/features/alpha.ts", false, { repairStale: true });
    const compact = compactFileSymbols(full);

    expect(fileSymbolsOutputSchema.parse(compact)).toEqual(compact);
    expect(compact.path).toBe("src/features/alpha.ts");
    expect(compact.symbols).toContainEqual({
      kind: "function",
      name: "caller7",
      lines: [52, 57],
      signature: expect.stringContaining("caller7"),
    });
    // Every symbol of the full result is listed, and the path is said twice:
    // once for the result and once as the name of the file symbol.
    expect(compact.symbols).toHaveLength(full.symbols.length);
    expect(compact.symbols[0]).toEqual({ kind: "file", name: "src/features/alpha.ts", lines: [1, 212] });
    const text = JSON.stringify(compact);
    expect(text.split("src/features/alpha.ts").length - 1).toBe(2);

    const alpha = join(root, "src", "features", "alpha.ts");
    const source = await readFile(alpha, "utf8");
    expect(text.length).toBeLessThan(source.length);
    expect(text.length).toBeLessThan(characters(full) / 2);

    // A read that had to refresh the index says so; any other read does not.
    // The first read built the index, with or without Git.
    expect(compact.refreshed).toMatchObject({ parsedFiles: 5, removedFiles: 0 });
    const unchanged = compactFileSymbols(
      await getFileSymbols(root, "src/features/alpha.ts", false, { repairStale: true }),
    );
    expect(unchanged.refreshed).toBeUndefined();
    await writeFile(alpha, `${source}\nexport const added = 1;\n`, "utf8");
    const repaired = compactFileSymbols(
      await getFileSymbols(root, "src/features/alpha.ts", false, { repairStale: true }),
    );
    expect(repaired.refreshed).toMatchObject({ parsedFiles: 1, removedFiles: 0 });
    expect(repaired.symbols.at(-1)).toMatchObject({ kind: "variable", name: "added" });
  });

  it("answers a base name by its path and gives an id only where the rule does not hold", async () => {
    const root = await repository();
    const compact = compactFileSymbols(
      await getFileSymbols(root, "shared.ts", false, { repairStale: true }),
    );
    expect(compact.path).toBe("src/shared.ts");
    expect(compact.symbols.every((symbol) => symbol.id === undefined)).toBe(true);

    const nested = compactFileSymbols(
      await getFileSymbols(root, "src/features/index.ts", false, { repairStale: true }),
    );
    const callbacks = nested.symbols.filter((symbol) => symbol.kind === "callback");
    expect(callbacks).toHaveLength(2);
    // The second callback of the same name cannot be named by the rule.
    expect(callbacks.filter((symbol) => symbol.id === undefined)).toHaveLength(1);
    expect(callbacks.find((symbol) => symbol.id !== undefined)?.id).toMatch(/~2$/);
  });

  it("says each symbol of a trace once, with what references it", async () => {
    const root = await repository();
    const full = await traceProjectStructure(root, "sharedHelper", "incoming", 1, false, {
      repairStale: true,
    });
    const compact = compactTrace(full);

    expect(structuralTraceOutputSchema.parse(compact)).toEqual(compact);
    expect(compact).not.toHaveProperty("sourceContexts");
    expect(compact.trace).not.toHaveProperty("edges");
    expect(compact.trace).not.toHaveProperty("focus");
    // The focus comes first and says so.
    const [focus, ...others] = compact.trace.symbols;
    expect(focus).toMatchObject({
      id: "src/shared.ts#function:sharedHelper",
      lines: [1, 3],
      focus: true,
      signature: expect.stringContaining("sharedHelper"),
    });
    expect(others.some((symbol) => symbol.focus)).toBe(false);
    // Sixty functions call the helper twice each, and each is listed once,
    // with both lines.
    expect(full.trace.edges.filter((edge) => edge.kind === "call")).toHaveLength(CALLERS * 4);
    const callers = focus?.referencedBy?.call ?? [];
    expect(callers).toHaveLength(CALLERS * 2);
    expect(new Set(callers).size).toBe(CALLERS * 2);
    // Two files declare a `caller29`, so a name would not say which one.
    expect(callers).toContain("src/features/beta.ts#function:caller29:208,209");
    expect(callers.some((name) => name.startsWith("caller29:"))).toBe(false);

    expect(compact.trace.symbols).toHaveLength(full.trace.symbols.length);
    expect(compact.trace.symbols).toContainEqual({
      id: "src/features/alpha.ts#function:caller0",
      lines: [3, 8],
      signature: expect.stringContaining("caller0"),
    });
    expect(characters(compact)).toBeLessThan(characters(full) / 4);

    // With source, a symbol holds its own: no second list, and no id twice
    // where the names tell the symbols apart.
    const withSource = compactTrace(
      await traceProjectStructure(root, "caller7", "outgoing", 1, false, {
        includeBody: true,
        maxSymbols: 3,
        repairStale: true,
      }),
    );
    expect(structuralTraceOutputSchema.parse(withSource)).toEqual(withSource);
    const helper = withSource.trace.symbols.find((symbol) => symbol.id.endsWith(":sharedHelper"));
    // The whole symbol is returned, so its lines and its signature are not
    // said a second time.
    expect(helper).toEqual({
      id: "src/shared.ts#function:sharedHelper",
      lines: [1, 3],
      referencedBy: {
        call: ["src/features/alpha.ts#function:caller7:54,55", "src/features/beta.ts#function:caller7:54,55"],
      },
      source: { text: expect.stringContaining("return value + 1;") },
    });

    const missing = compactTrace(
      await traceProjectStructure(root, "helper shared", "incoming", 1, false, { repairStale: true }),
    );
    expect(missing.trace.found).toBe(false);
    expect(missing.trace.suggestions[0]).toMatchObject({
      id: "src/shared.ts#function:sharedHelper",
      score: expect.any(Number),
    });
  });

  it("names each grep group by its symbol and keeps line and text of every hit", async () => {
    const root = await repository();
    const full = await grepStructure(root, "sharedHelper(first)", {
      contextLines: 1,
      maxHitsPerGroup: 50,
      repairStale: true,
    });
    const compact = compactGrep(full);

    expect(structuralGrepOutputSchema.parse(compact)).toEqual(compact);
    expect(compact.totalHits).toBe(CALLERS * 2);
    expect(compact.groups).toHaveLength(full.groups.length);
    const group = compact.groups.find(
      (candidate) => candidate.symbol === "src/features/alpha.ts#function:caller3",
    );
    expect(group).toEqual({
      symbol: "src/features/alpha.ts#function:caller3",
      inDegree: 0,
      hits: [{
        line: 27,
        text: "const second = sharedHelper(first);",
        context: {
          lines: [26, 28],
          text: expect.stringContaining("const first = sharedHelper(input);"),
        },
      }],
    });
    expect(characters(compact)).toBeLessThan(characters(full) * 0.7);

    const cut = compactGrep(await grepStructure(root, "sharedHelper", {
      pathPrefix: "src/features/alpha.ts",
      maxHitsPerGroup: 1,
      repairStale: true,
    }));
    const truncated = cut.groups.find(
      (candidate) => candidate.symbol === "src/features/alpha.ts#function:caller3",
    );
    expect(truncated).toMatchObject({ totalHits: 2, truncatedHits: 1 });
    expect(truncated?.hits).toHaveLength(1);
  });

  it("flattens search and ask hits and keeps the source text", async () => {
    const root = await repository();
    const search = compactSymbolSearch(
      await searchProjectSymbols(root, "shared helper", 5, false, true, null),
    );
    expect(structuralSymbolSearchOutputSchema.parse(search)).toEqual(search);
    expect(search.hits[0]).toMatchObject({
      id: "src/shared.ts#function:sharedHelper",
      lines: [1, 3],
      inDegree: CALLERS * 4,
      score: expect.any(Number),
    });
    expect(search.hits[0]).not.toHaveProperty("symbol");

    const ask = compactAsk(await askProject(root, "shared helper", {
      limit: 2,
      includeBody: true,
      repairStale: true,
    }));
    expect(structuralAskOutputSchema.parse(ask)).toEqual(ask);
    expect(ask.sourceContexts[0]).toEqual({
      symbol: "src/shared.ts#function:sharedHelper",
      lines: [1, 3],
      text: expect.stringContaining("return value + 1;"),
    });
  });
});
