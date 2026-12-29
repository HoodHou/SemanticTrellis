import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeProject, traceProjectStructure } from "../src/application/index.js";
import { createSemanticTrellisMcpServer, type McpServerOptions } from "../src/mcp/server.js";

const temporaryRoots: string[] = [];
const clients: Client[] = [];
const MANY = 40;
const CALL_LINE = 44;
const SCRIPT_CALL_LINE = 42;

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

/**
 * `topCaller` calls `longCaller`, which calls `target` on line 44 of a long
 * body. `target` calls `leaf`. `otherUser` also calls `leaf`, forty short
 * functions in one file call `target`, and a script calls it at module level,
 * far below the line that imports it.
 */
async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-trace-source-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  const write = (name: string, lines: string[]): Promise<void> =>
    writeFile(join(root, "src", name), `${lines.join("\n")}\n`, "utf8");
  await write("leaf.ts", [
    "export function leaf(value: number): number {",
    "  return value * 2;",
    "}",
  ]);
  await write("core.ts", [
    'import { leaf } from "./leaf.js";',
    "",
    "export function target(value: number): number {",
    "  return leaf(value) + 1;",
    "}",
  ]);
  await write("long.ts", [
    'import { target } from "./core.js";',
    "",
    "export function longCaller(input: number): number {",
    ...Array.from({ length: 40 }, (_, index) => `  const before${index} = input + ${index};`),
    "  const reached = target(input);",
    ...Array.from({ length: 20 }, (_, index) => `  const after${index} = reached + ${index};`),
    "  return reached;",
    "}",
  ]);
  await write("top.ts", [
    'import { longCaller } from "./long.js";',
    "",
    "export function topCaller(): number {",
    "  return longCaller(1);",
    "}",
  ]);
  await write("other.ts", [
    'import { leaf } from "./leaf.js";',
    "",
    "export function otherUser(): number {",
    "  return leaf(3);",
    "}",
  ]);
  await write("script.ts", [
    'import { target } from "./core.js";',
    ...Array.from({ length: 40 }, (_, index) => `export const filler${index} = ${index};`),
    "export const started = target(7);",
    ...Array.from({ length: 20 }, (_, index) => `export const later${index} = ${index};`),
  ]);
  await write("many.ts", [
    'import { target } from "./core.js";',
    "",
    ...Array.from({ length: MANY }, (_, index) => [
      `export function many${index}(): number {`,
      `  return target(${index});`,
      "}",
      "",
    ]).flat(),
  ]);
  await initializeProject(root);
  return root;
}

async function connect(root: string, options?: McpServerOptions): Promise<Client> {
  const server = createSemanticTrellisMcpServer(root, options);
  const client = new Client({ name: "semantic-trellis-trace-source-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

const TARGET = "src/core.ts#function:target";
const LEAF = "src/leaf.ts#function:leaf";
const LONG = "src/long.ts#function:longCaller";
const TOP = "src/top.ts#function:topCaller";
const OTHER = "src/other.ts#function:otherUser";
const SCRIPT = "src/script.ts#file";

describe("source of a trace", () => {
  it("returns the focus first, then the nearest callers and callees, each within its share", async () => {
    const root = await repository();
    const result = await traceProjectStructure(root, "target", "both", 2, false, {
      includeBody: true,
      focusLines: 120,
      neighborLines: 9,
      repairStale: true,
    });

    const symbols = result.trace.symbols.map((symbol) => symbol.id);
    expect(symbols).toEqual(expect.arrayContaining([TARGET, LEAF, LONG, TOP, "src/many.ts#function:many0"]));
    // `otherUser` calls what `target` calls. It is not on a chain through `target`.
    expect(symbols).not.toContain(OTHER);
    expect(result.omittedSymbols).toBe(0);

    const sources = result.sourceContexts;
    expect(sources[0]).toMatchObject({
      symbolId: TARGET,
      context: { startLine: 3, endLine: 5, truncated: false },
    });
    const order = sources.map((source) => source.symbolId);
    // The one callee comes right after the first caller, not after all forty-two.
    expect(order.indexOf(LEAF)).toBe(2);
    expect(order.indexOf(LONG)).toBeGreaterThan(0);
    // A caller of a caller comes after every direct caller.
    expect(order.indexOf(TOP)).toBe(order.length - 1);
    expect(order).toHaveLength(1 + 1 + (MANY + 2) + 1);
    // The long caller is cut to its share, around the line that makes the call.
    const long = sources.find((source) => source.symbolId === LONG);
    expect(long?.context).toMatchObject({ startLine: CALL_LINE - 4, endLine: CALL_LINE + 4, truncated: true });
    expect(long?.context.text).toContain("const reached = target(input);");
    expect(long?.context.text.split("\n")).toHaveLength(9);
    // So is the script, around its call and not around the import on line 1.
    const script = sources.find((source) => source.symbolId === SCRIPT);
    expect(script?.context).toMatchObject({
      startLine: SCRIPT_CALL_LINE - 4,
      endLine: SCRIPT_CALL_LINE + 4,
      truncated: true,
    });
    expect(script?.context.text).toContain("export const started = target(7);");

    // Without a share every symbol is whole.
    const whole = await traceProjectStructure(root, "target", "both", 2, false, {
      includeBody: true,
      repairStale: true,
    });
    expect(whole.sourceContexts.find((source) => source.symbolId === LONG)?.context).toMatchObject({
      startLine: 3,
      endLine: 66,
      truncated: false,
    });
  });

  it("spends a small budget on the focus before anything else", async () => {
    const root = await repository();
    const result = await traceProjectStructure(root, "target", "both", 2, false, {
      includeBody: true,
      maxSourceCharacters: 90,
      repairStale: true,
    });
    expect(result.sourceContexts[0]?.symbolId).toBe(TARGET);
    expect(result.sourceContexts[0]?.context.truncated).toBe(false);
    const used = result.sourceContexts.reduce((sum, source) => sum + source.context.text.length, 0);
    expect(used).toBeLessThanOrEqual(90);

    const none = await traceProjectStructure(root, "target", "both", 2, false, { repairStale: true });
    expect(none.sourceContexts).toEqual([]);
  });

  it("keeps the nearest symbols when asked for fewer and says how many it left out", async () => {
    const root = await repository();
    const whole = await traceProjectStructure(root, "target", "both", 2, false, { repairStale: true });
    const result = await traceProjectStructure(root, "target", "both", 2, false, {
      maxSymbols: 6,
      includeBody: true,
      repairStale: true,
    });

    expect(result.trace.symbols).toHaveLength(6);
    expect(result.omittedSymbols).toBe(whole.trace.symbols.length - 6);
    const kept = new Set(result.trace.symbols.map((symbol) => symbol.id));
    // The focus and its one callee stay; the forty-two callers share the rest.
    expect(kept.has(TARGET)).toBe(true);
    expect(kept.has(LEAF)).toBe(true);
    expect(kept.has(TOP)).toBe(false);
    expect(result.trace.edges.every((edge) => kept.has(edge.from) && kept.has(edge.to))).toBe(true);
    expect(result.sourceContexts.every((source) => kept.has(source.symbolId))).toBe(true);
  });
});

describe("MCP trace", () => {
  it("returns the same grouped trace in both server modes and keeps caller line evidence", async () => {
    const root = await repository();
    const full = await connect(root);
    const query = await connect(root, { mode: "query" });
    const args = { query: "longCaller", also: ["target", "leaf"], depth: 1, limit: 4 };
    const request = { name: "semantic_trellis_trace", arguments: args };
    const first = await full.callTool(request);
    expect(first.isError).not.toBe(true);
    const second = await query.callTool(request);
    const body = JSON.parse((second.content as Array<{ text: string }>)[0]!.text);
    expect(body.trace).toEqual((first.structuredContent as { trace: unknown }).trace);
    expect(body.trace.queries.map((q: { focus: number[] }) => q.focus)).toEqual([[0], [1], [2]]);
    expect(body.trace.symbols).toHaveLength(4);
    expect(body.trace.symbols[1].referencedBy.call).toContain(`longCaller:${CALL_LINE}`);
    expect(body.trace.symbols[2].referencedBy.call).toContain("target:4");
    expect(body.trace.omittedSymbols).toBeGreaterThan(0);
  });

  it("rejects an oversized list of related endpoints in query mode", async () => {
    const root = await repository();
    const client = await connect(root, { mode: "query" });
    const result = await client.callTool({
      name: "semantic_trellis_trace",
      arguments: { query: "target", also: Array(8).fill("leaf") },
    });
    expect(result.isError).toBe(true);
  });

  it("returns the chain and its source in one call unless told otherwise", async () => {
    const root = await repository();
    const client = await connect(root);

    const tool = (await client.listTools()).tools.find(
      (candidate) => candidate.name === "semantic_trellis_trace",
    );
    expect(tool?.description).toContain("call chain");
    expect(tool?.inputSchema.properties).toMatchObject({
      depth: { default: 2 },
      direction: { default: "both" },
      includeBody: { default: true },
      limit: { default: 30 },
      maxSourceCharacters: { default: 8_000 },
    });

    const answer = await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "target" } });
    expect(answer.isError).not.toBe(true);
    const result = answer.structuredContent as {
      trace: {
        direction: string;
        symbols: Array<{
          id: string;
          lines: [number, number];
          focus?: true;
          signature?: string;
          referencedBy?: Record<string, string[]>;
          source?: { lines?: [number, number]; text: string; truncated?: true };
        }>;
        omittedSymbols?: number;
      };
    };
    expect(result.trace.direction).toBe("both");
    expect(result).not.toHaveProperty("sourceContexts");
    // Callers and the callee, with their source, from one call. The focus
    // comes first; its source is whole, so it says neither its lines nor its
    // signature a second time.
    expect(result.trace.symbols[0]).toMatchObject({
      id: TARGET,
      lines: [3, 5],
      focus: true,
      source: { text: expect.stringContaining("return leaf(value) + 1;") },
    });
    expect(result.trace.symbols[0]).not.toHaveProperty("signature");
    expect(result.trace.symbols[0]?.source).not.toHaveProperty("lines");
    const sourced = result.trace.symbols.filter((symbol) => symbol.source !== undefined);
    expect(sourced.map((symbol) => symbol.id)).toEqual(
      expect.arrayContaining([LEAF, "src/many.ts#function:many0"]),
    );
    // A caller that is longer than its share is shown around its call: its
    // lines are given, and its signature, which the excerpt leaves out.
    expect(result.trace.symbols.find((symbol) => symbol.id === "src/long.ts#function:longCaller")).toMatchObject({
      lines: [3, 66],
      signature: expect.stringContaining("longCaller"),
      source: { lines: [29, 58], truncated: true },
    });
    // Forty-two callers and a callee are more than one answer lists, and
    // the second level that a trace takes by default reaches one symbol more.
    expect(result.trace.symbols).toHaveLength(30);
    expect(result.trace.omittedSymbols).toBe(MANY + 5 - 30);
    // An id is written where its symbol is listed and nowhere else: what
    // references a symbol is named by the end of its id.
    const names = new Set(result.trace.symbols.map((symbol) => symbol.id.replace(/^.*#[a-z]+:/, "")));
    const callers = result.trace.symbols[0]?.referencedBy?.call ?? [];
    // Each with the line of its call, which an answer cites.
    expect(callers).toContain(`longCaller:${CALL_LINE}`);
    expect(callers.every((name) => names.has(name.slice(0, name.lastIndexOf(":"))))).toBe(true);
    expect(result.trace.symbols.find((symbol) => symbol.id === LEAF)?.referencedBy).toEqual({ call: ["target:4"] });
    const text = JSON.stringify(result);
    for (const symbol of result.trace.symbols) {
      if (symbol.id.endsWith("#file")) continue;
      expect(text.split(JSON.stringify(symbol.id)).length - 1, symbol.id).toBe(1);
    }

    const everything = await client.callTool({
      name: "semantic_trellis_trace",
      arguments: { query: "target", limit: 200, includeBody: false, direction: "incoming", depth: 1 },
    });
    const complete = everything.structuredContent as typeof result;
    expect(complete.trace.symbols).toHaveLength(MANY + 3);
    expect(complete.trace.omittedSymbols).toBeUndefined();
    // Without source every symbol keeps its signature.
    expect(complete.trace.symbols.some((symbol) => symbol.source !== undefined)).toBe(false);
    expect(complete.trace.symbols[0]).toMatchObject({ id: TARGET, signature: expect.stringContaining("target") });
    // A script calls the focus at module level; a file is named by its id.
    expect(complete.trace.symbols[0]?.referencedBy?.call).toContain(`src/script.ts#file:${SCRIPT_CALL_LINE}`);
  });

  it("says in both modes which question trace answers", async () => {
    const root = await repository();
    const full = await connect(root);
    const query = await connect(root, { mode: "query" });
    for (const client of [full, query]) {
      expect(client.getInstructions()).toContain("Use trace for a named symbol's callers, callees, and source");
    }
  });

  it("says how to ask within what a host shows of the instructions", async () => {
    const root = await repository();
    const full = await connect(root);
    const query = await connect(root, { mode: "query" });
    const asking = "Send all independent calls at once. Prefer defaults.";
    // A host that was measured shows its model 247 characters of a server's
    // instructions and then three dots.
    const shown = 247;

    // Query mode is read whole by a host that cuts the instructions.
    const reader = query.getInstructions() ?? "";
    expect(reader.length).toBeLessThanOrEqual(shown);
    expect(reader).toContain(asking);
    expect(reader).toContain("Stay on the requested path. Skip steps already shown.");

    // Full mode is longer: the approval rule, the tools, and how to ask come
    // first, and the cut falls behind them.
    const head = (full.getInstructions() ?? "").slice(0, shown);
    expect(head).toContain("Never apply a patch without validation and user approval.");
    expect(head).toContain("Use trace for a named symbol's callers, callees, and source");
    expect(head).toContain(asking);
  });
});
