import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getFileSymbols, initializeProject } from "../src/application/index.js";
import type { StructuralSymbol } from "../src/domain/structural.js";
import { runCli } from "../src/cli/index.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";
import { outlineCharacters, outlinePage } from "../src/structural/queries.js";

const ONE_LINE_FUNCTIONS = 2_000;
const HANDLERS = 600;
const INDEX_FILES = 12;
const STATE_FIELDS = 400;
const STATE_METHODS = 200;

const FILES: Record<string, string> = {
  // A bundle, as a minifier writes it: every function starts on line 1.
  "gen/bundle.js": `${Array.from({ length: ONE_LINE_FUNCTIONS }, (_, index) => `function f${index}(a,b){return a+b}`).join(";")}\n`,
  // A generated file with one declaration a line.
  "gen/handlers.ts": `${Array.from(
    { length: HANDLERS },
    (_, index) => `export function handleMessage${index}(payload: Uint8Array, offset: number): number { return offset + payload.length; }`,
  ).join("\n")}\n`,
  // Classes with a constructor each: a kind whose name every object has as a property.
  "gen/shapes.ts": `${Array.from(
    { length: 300 },
    (_, index) => `export class Shape${index} { constructor(readonly width: number, readonly height: number) {} area(): number { return this.width * this.height; } }`,
  ).join("\n")}\n`,
  // A class as people write one: what it holds first, then what it does.
  "gen/State.cs": [
    "namespace Game",
    "{",
    "    public class State",
    "    {",
    ...Array.from({ length: STATE_FIELDS }, (_, index) => `        public int field${index};`),
    ...Array.from({ length: STATE_METHODS }, (_, index) => `        public int Method${index}(int value) { return value + field${index}; }`),
    "    }",
    "}",
    "",
  ].join("\n"),
  "src/store.ts": [
    "export const limit = 10;",
    "",
    "export class Store {",
    "  load(): number {",
    "    return limit;",
    "  }",
    "}",
    "",
    "export const fallback = 2;",
    "",
    "export function helper(): number {",
    "  return limit + fallback;",
    "}",
    "",
  ].join("\n"),
  "src/small.ts": [
    "export function first(): number {",
    "  return 1;",
    "}",
    "",
    "export function second(): number {",
    "  return first() + 1;",
    "}",
    "",
  ].join("\n"),
  "left/shared.ts": "export const left = 1;\n",
  "right/shared.ts": "export const right = 2;\n",
  ...Object.fromEntries(
    Array.from({ length: INDEX_FILES }, (_, index) => [
      `pkg/p${String(index).padStart(2, "0")}/index.ts`,
      `export const value${index} = ${index};\n`,
    ]),
  ),
};

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-outline-bound-"));
  for (const [path, text] of Object.entries(FILES)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  await initializeProject(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function symbol(name: string, signature: string): StructuralSymbol {
  return {
    id: `a.ts#function:${name}`,
    path: "a.ts",
    name,
    qualifiedName: name,
    kind: "function",
    span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
    signature,
    parentId: null,
    callArity: null,
    partial: false,
  };
}

/** Every part of an outline, asked for one after the other. */
async function parts(file: string, maxSymbolCharacters?: number) {
  const pages = [];
  let offset = 0;
  for (;;) {
    const page = await getFileSymbols(root, file, false, { offset, maxSymbolCharacters });
    pages.push(page);
    if (page.omittedSymbols === 0) return pages;
    offset = page.offset + page.symbols.length;
    if (pages.length > 200) throw new Error("The outline does not end.");
  }
}

describe("a part of an outline", () => {
  const symbols = [symbol("one", "x".repeat(40)), symbol("two", "x".repeat(40)), symbol("three", "x".repeat(40))];
  const cost = outlineCharacters(symbols[0] as StructuralSymbol);

  it("lists symbols for as long as they fit and counts the rest", () => {
    expect(cost).toBe("one".length + 40 + 60);
    expect(outlinePage(symbols, 0, 1_000)).toEqual({ symbols, offset: 0, omitted: 0 });
    const cut = outlinePage(symbols, 0, cost + outlineCharacters(symbols[1] as StructuralSymbol));
    expect(cut.symbols.map((entry) => entry.name)).toEqual(["one", "two"]);
    expect(cut.omitted).toBe(1);
    expect(outlinePage(symbols, 2, 1_000)).toEqual({ symbols: [symbols[2]], offset: 2, omitted: 0 });
  });

  it("counts the id of a symbol whose kind and name do not give it", () => {
    const overload = { ...symbol("one", "x".repeat(40)), id: "a.ts#function:one@2" };
    expect(outlineCharacters(overload)).toBe(cost + "a.ts#function:one@2".length);
    // The file itself is `<path>#file`, which its entry does not repeat.
    const file = { ...symbol("a.ts", ""), id: "a.ts#file", kind: "file" as const };
    expect(outlineCharacters(file)).toBe("a.ts".length + 60);
  });

  it("lists its first symbol whatever that costs", () => {
    expect(outlinePage(symbols, 0, 0).symbols.map((entry) => entry.name)).toEqual(["one"]);
    expect(outlinePage(symbols, 1, 10)).toEqual({ symbols: [symbols[1]], offset: 1, omitted: 1 });
  });

  it("is empty behind the last symbol", () => {
    expect(outlinePage(symbols, 3, 1_000)).toEqual({ symbols: [], offset: 3, omitted: 0 });
    expect(outlinePage(symbols, 40, 1_000)).toEqual({ symbols: [], offset: 3, omitted: 0 });
    expect(outlinePage(symbols, -5, 1_000).offset).toBe(0);
  });
});

describe("the outline of a file with more symbols than an outline lists", () => {
  it("is cut at its budget and goes on from an offset", async () => {
    const whole = await getFileSymbols(root, "gen/handlers.ts", false, { maxSymbolCharacters: 400_000 });
    expect(whole.omittedSymbols).toBe(0);
    expect(whole.totalSymbols).toBe(whole.symbols.length);
    expect(whole.symbols.filter((entry) => entry.kind === "function")).toHaveLength(HANDLERS);
    const wholeCost = whole.symbols.reduce((sum, entry) => sum + outlineCharacters(entry), 0);
    expect(wholeCost).toBeGreaterThan(80_000);

    const first = await getFileSymbols(root, "gen/handlers.ts");
    expect(first.path).toBe("gen/handlers.ts");
    expect(first.offset).toBe(0);
    expect(first.totalSymbols).toBe(whole.totalSymbols);
    expect(first.omittedSymbols).toBe(whole.totalSymbols - first.symbols.length);
    expect(first.omittedSymbols).toBeGreaterThan(0);
    const listed = first.symbols.reduce((sum, entry) => sum + outlineCharacters(entry), 0);
    expect(listed).toBeLessThanOrEqual(40_000);
    // The next symbol did not fit.
    expect(listed + outlineCharacters(whole.symbols[first.symbols.length] as StructuralSymbol)).toBeGreaterThan(40_000);

    const pages = await parts("gen/handlers.ts");
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap((page) => page.symbols.map((entry) => entry.id))).toEqual(whole.symbols.map((entry) => entry.id));
  });

  it("goes on in a file whose symbols all start on one line", async () => {
    const whole = await getFileSymbols(root, "gen/bundle.js", false, { maxSymbolCharacters: 400_000 });
    expect(whole.symbols.filter((entry) => entry.kind === "function")).toHaveLength(ONE_LINE_FUNCTIONS);
    expect(new Set(whole.symbols.filter((entry) => entry.kind === "function").map((entry) => entry.span.startLine))).toEqual(new Set([1]));

    const pages = await parts("gen/bundle.js");
    expect(pages.length).toBeGreaterThan(2);
    const ids = pages.flatMap((page) => page.symbols.map((entry) => entry.id));
    expect(ids).toEqual(whole.symbols.map((entry) => entry.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("returns source for the listed symbols only", async () => {
    const page = await getFileSymbols(root, "gen/handlers.ts", false, {
      offset: 10,
      maxSymbolCharacters: 1_000,
      includeBody: true,
      maxSourceCharacters: 200_000,
    });
    expect(page.symbols.length).toBeGreaterThan(1);
    expect(page.symbols.length).toBeLessThan(20);
    const listed = new Set(page.symbols.map((entry) => entry.id));
    expect(page.sourceContexts.length).toBe(page.symbols.length);
    expect(page.sourceContexts.every((source) => listed.has(source.symbolId))).toBe(true);
  });

  it("leaves the outline of a file that fits as it was", async () => {
    const small = await getFileSymbols(root, "src/small.ts");
    expect(small.omittedSymbols).toBe(0);
    expect(small.offset).toBe(0);
    expect(small.symbols.map((entry) => entry.name)).toEqual(["small.ts", "first", "second"]);
    // An offset behind the last symbol lists nothing and still names the file.
    const behind = await getFileSymbols(root, "small.ts", false, { offset: 50 });
    expect(behind).toMatchObject({ path: "src/small.ts", symbols: [], offset: 3, omittedSymbols: 0, totalSymbols: 3 });
  });
});

describe("the order of an outline", () => {
  it("lists what a file does before what it holds", async () => {
    const store = await getFileSymbols(root, "src/store.ts");
    expect(store.symbols.map((entry) => `${entry.kind} ${entry.qualifiedName} L${entry.span.startLine}`)).toEqual([
      "file src/store.ts L1",
      "class Store L3",
      "method Store.load L4",
      "function helper L11",
      "variable limit L1",
      "variable fallback L9",
    ]);
  });

  it("cuts a long outline in its data and says which kinds are left", async () => {
    const whole = await getFileSymbols(root, "gen/State.cs", false, { maxSymbolCharacters: 400_000 });
    expect(whole.omittedKinds).toEqual({});
    expect(whole.symbols.filter((entry) => entry.kind === "field")).toHaveLength(STATE_FIELDS);
    // The fields are declared first and listed last.
    expect(whole.symbols[0]?.kind).toBe("file");
    expect(whole.symbols.findIndex((entry) => entry.kind === "field")).toBe(whole.symbols.length - STATE_FIELDS);
    expect(whole.symbols.at(-1)?.name).toBe(`field${STATE_FIELDS - 1}`);

    const first = await getFileSymbols(root, "gen/State.cs");
    expect(first.omittedSymbols).toBeGreaterThan(0);
    // Every method is in the first part, and only fields are left out of it.
    expect(first.symbols.filter((entry) => entry.kind === "method")).toHaveLength(STATE_METHODS);
    expect(first.omittedKinds).toEqual({ field: first.omittedSymbols });
    const rest = await getFileSymbols(root, "gen/State.cs", false, {
      offset: first.offset + first.symbols.length,
      maxSymbolCharacters: 400_000,
    });
    expect(rest.symbols.every((entry) => entry.kind === "field")).toBe(true);
    expect([...first.symbols, ...rest.symbols].map((entry) => entry.id)).toEqual(whole.symbols.map((entry) => entry.id));
  });

  it("counts every kind that is left, a constructor too", async () => {
    const whole = await getFileSymbols(root, "gen/shapes.ts", false, { maxSymbolCharacters: 400_000 });
    const first = await getFileSymbols(root, "gen/shapes.ts");
    expect(first.omittedSymbols).toBeGreaterThan(0);
    const left = whole.symbols.slice(first.symbols.length);
    const count = (kind: string) => left.filter((entry) => entry.kind === kind).length;
    expect(count("constructor")).toBeGreaterThan(0);
    expect(first.omittedKinds).toEqual({
      class: count("class"),
      constructor: count("constructor"),
      method: count("method"),
    });
  });
});

describe("the outline tool and command", () => {
  it("say how many symbols are left and where they start", async () => {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-outline-bound-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    type Outline = {
      path: string;
      symbols: Array<{ name: string }>;
      omittedSymbols?: number;
      omittedKinds?: Record<string, number>;
      nextOffset?: number;
    };
    const outline = async (input: Record<string, unknown>): Promise<{ text: string; outline: Outline }> => {
      const result = await client.callTool({ name: "semantic_trellis_file_symbols", arguments: input });
      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
      return { text, outline: JSON.parse(text) as Outline };
    };
    try {
      const whole = await getFileSymbols(root, "gen/bundle.js", false, { maxSymbolCharacters: 400_000 });

      // The tool lists a part of a long outline and says where the rest starts.
      const first = await outline({ file: "gen/bundle.js" });
      expect(first.text.length).toBeLessThan(45_000);
      expect(first.outline.symbols.length).toBeLessThan(whole.symbols.length);
      expect(first.outline.nextOffset).toBe(first.outline.symbols.length);
      expect(first.outline.omittedSymbols).toBe(whole.symbols.length - first.outline.symbols.length);

      const second = await outline({ file: "gen/bundle.js", offset: first.outline.nextOffset });
      expect(second.outline.symbols[0]?.name).toBe(whole.symbols[first.outline.symbols.length]?.name);
      expect(second.outline.nextOffset).toBe(first.outline.symbols.length + second.outline.symbols.length);

      // The budget is not an input of the tool: a caller that names one gets
      // the same part as a caller that does not.
      const guessed = await outline({ file: "gen/bundle.js", maxSymbolCharacters: 1_000 });
      expect(guessed.outline.symbols.length).toBe(first.outline.symbols.length);

      // What is left is said before the symbols, by kind.
      const state = await outline({ file: "gen/State.cs" });
      expect(Object.keys(state.outline)).toEqual([
        "path",
        "omittedSymbols",
        "omittedKinds",
        "nextOffset",
        "symbols",
        "sourceContexts",
      ]);
      expect(state.outline.omittedKinds).toEqual({ field: state.outline.omittedSymbols });
      expect(first.outline.omittedKinds).toEqual({ function: first.outline.omittedSymbols });

      // An outline that fits says nothing about a rest.
      const small = await outline({ file: "src/small.ts" });
      expect(Object.keys(small.outline)).toEqual(["path", "symbols", "sourceContexts"]);
    } finally {
      await client.close();
    }

    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
    expect(await runCli(["symbols", "gen/handlers.ts", root, "--max-symbol-characters", "1000"], io)).toBe(0);
    const listed = lines.length - 1;
    expect(listed).toBeGreaterThan(1);
    expect(lines.at(-1)).toBe(
      `${HANDLERS + 1 - listed} more of ${HANDLERS + 1} symbols: ${HANDLERS + 1 - listed} function. Go on with --offset ${listed}.`,
    );

    lines.length = 0;
    expect(await runCli(["symbols", "gen/handlers.ts", root, "--offset", String(HANDLERS - 1), "--max-symbol-characters", "1000"], io)).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`handleMessage${HANDLERS - 1}`);
  });

  it("name a few of the files that share a name", async () => {
    await expect(getFileSymbols(root, "shared.ts")).rejects.toThrow(
      "File name is ambiguous: left/shared.ts, right/shared.ts",
    );
    const many = await getFileSymbols(root, "index.ts").then(() => "", (error: unknown) => (error as Error).message);
    expect(many).toBe(
      `File name is ambiguous: ${Array.from({ length: 8 }, (_, index) => `pkg/p0${index}/index.ts`).join(", ")}, and 4 more. Give a path.`,
    );
  });
});
