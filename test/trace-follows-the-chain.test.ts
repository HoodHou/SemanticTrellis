import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { initializeProject, traceProjectStructure } from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

const LEAVES = 6;
const LONG = 50;

const one = (name: string, calls: string, imports: Array<[file: string, name: string]> = []): string[] => [
  ...imports.map(([file, imported]) => `import { ${imported} } from "./${file}.js";`),
  `export function ${name}(value: number): number {`,
  `  return ${calls};`,
  "}",
];

/**
 * `startApp` calls `renderPage`, which calls `handleClick`. `handleClick`
 * calls `submitOrder`, which calls `validateOrder` and `storeOrder`. The first
 * goes on to `checkStock`, the second to `writeRecord` and then to
 * `encodeRecord`: four levels below `handleClick` and two above it.
 *
 * `wideRoot` calls three branches and each branch calls six leaves.
 *
 * `longCaller` calls `handleLong` on line 30 of a long body, and `handleLong`
 * calls `longStep`, which is as long.
 */
const FILES: Record<string, string[]> = {
  "src/app.ts": [
    ...one("startApp", "renderPage(value)", [["page", "renderPage"]]),
    "",
    'export const boot = { name: "startApp" };',
  ],
  "src/page.ts": one("renderPage", "handleClick(value)", [["entry", "handleClick"]]),
  "src/entry.ts": one("handleClick", "submitOrder(value)", [["order", "submitOrder"]]),
  "src/order.ts": one(
    "submitOrder",
    "validateOrder(value) + storeOrder(value)",
    [["validate", "validateOrder"], ["store", "storeOrder"]],
  ),
  "src/validate.ts": one("validateOrder", "checkStock(value)", [["stock", "checkStock"]]),
  "src/stock.ts": one("checkStock", "value > 0 ? 1 : 0"),
  "src/store.ts": one("storeOrder", "writeRecord(value)", [["record", "writeRecord"]]),
  "src/record.ts": one("writeRecord", "encodeRecord(value)", [["encode", "encodeRecord"]]),
  "src/encode.ts": one("encodeRecord", "value * 31"),
  "src/wide.ts": [
    "export function wideRoot(): number {",
    "  return branch0() + branch1() + branch2();",
    "}",
    ...[0, 1, 2].flatMap((branch) => [
      `function branch${branch}(): number {`,
      `  return ${Array.from({ length: LEAVES }, (_, leaf) => `leaf${branch}${leaf}()`).join(" + ")};`,
      "}",
      ...Array.from({ length: LEAVES }, (_, leaf) => [
        `function leaf${branch}${leaf}(): number {`,
        `  return ${branch}${leaf};`,
        "}",
      ]).flat(),
    ]),
  ],
  "src/long.ts": [
    "export function longCaller(input: number): number {",
    ...Array.from({ length: 28 }, (_, index) => `  const before${index} = input + ${index};`),
    "  const reached = handleLong(input);",
    ...Array.from({ length: LONG - 32 }, (_, index) => `  const after${index} = reached + ${index};`),
    "  return reached;",
    "}",
    "export function handleLong(input: number): number {",
    "  return longStep(input);",
    "}",
    "export function longStep(input: number): number {",
    ...Array.from({ length: LONG - 3 }, (_, index) => `  const step${index} = input + ${index};`),
    "  return input;",
    "}",
  ],
};

const id = (file: string, name: string): string => `src/${file}.ts#function:${name}`;
const CLICK = id("entry", "handleClick");
const SUBMIT = id("order", "submitOrder");
const PAGE = id("page", "renderPage");
const APP = id("app", "startApp");
const CHAIN = [
  APP,
  PAGE,
  CLICK,
  SUBMIT,
  id("validate", "validateOrder"),
  id("stock", "checkStock"),
  id("store", "storeOrder"),
  id("record", "writeRecord"),
  id("encode", "encodeRecord"),
];

let root: string;
const clients: Client[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-trace-chain-"));
  for (const [path, lines] of Object.entries(FILES)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, `${lines.join("\n")}\n`, "utf8");
  }
  await initializeProject(root);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type Options = Parameters<typeof traceProjectStructure>[5];

function follow(
  query: string,
  options: Options = {},
  direction: "both" | "incoming" | "outgoing" = "both",
  depth = 1,
) {
  return traceProjectStructure(root, query, direction, depth, false, {
    includeBody: true,
    followChain: true,
    repairStale: true,
    ...options,
  });
}

const ids = (items: ReadonlyArray<{ id: string }>): string[] => items.map((item) => item.id).sort();

describe("a trace that follows the chain", () => {
  it("walks to both ends of the chain without being told how long it is", async () => {
    const result = await follow("handleClick");

    expect(ids(result.trace.symbols)).toEqual([...CHAIN].sort());
    // Four levels below the focus; the two above it are fewer.
    expect(result.trace.depth).toBe(4);
    expect(result.omittedSymbols).toBe(0);
    expect(result.sourceContexts.map((source) => source.symbolId).sort()).toEqual([...CHAIN].sort());
    // The focus first, then one level at a time.
    expect(result.sourceContexts.slice(0, 3).map((source) => source.symbolId))
      .toEqual([CLICK, PAGE, SUBMIT]);
    expect(result.sourceContexts.at(-1)?.symbolId).toBe(id("encode", "encodeRecord"));

    // One level is what a trace that does not follow the chain still returns.
    const one = await traceProjectStructure(root, "handleClick", "both", 1, false, { repairStale: true });
    expect(ids(one.trace.symbols)).toEqual([CLICK, SUBMIT, PAGE].sort());
    expect(one.trace.depth).toBe(1);

    // Only downward, and only upward.
    expect(ids((await follow("handleClick", {}, "outgoing")).trace.symbols))
      .toEqual(CHAIN.slice(2).sort());
    const callers = await follow("handleClick", { includeBody: false }, "incoming");
    expect(ids(callers.trace.symbols)).toEqual([APP, PAGE, CLICK].sort());
    expect(callers.trace.depth).toBe(2);

    // A depth of 0 asks for the focus alone, and nothing is followed.
    const alone = await follow("handleClick", {}, "both", 0);
    expect(ids(alone.trace.symbols)).toEqual([CLICK]);
    expect(alone.trace.depth).toBe(0);
  });

  it("lists a symbol past the depth that was asked for only with its source", async () => {
    const whole = await follow("handleClick");
    const lengths = whole.sourceContexts.map((source) => source.context.text.length);
    const order = whole.sourceContexts.map((source) => source.symbolId);

    // Room for the focus, its two neighbors, the first symbol of the second
    // level, and a part of the next one.
    const budget = lengths.slice(0, 4).reduce((total, length) => total + length, 0) + 10;
    const cut = await follow("handleClick", { maxSourceCharacters: budget });
    expect(cut.sourceContexts.map((source) => source.symbolId)).toEqual(order.slice(0, 5));
    expect(cut.sourceContexts.at(-1)?.context).toMatchObject({ truncated: true });
    expect(ids(cut.trace.symbols)).toEqual(order.slice(0, 5).sort());
    expect(cut.omittedSymbols).toBe(CHAIN.length - 5);
    expect(cut.trace.depth).toBe(2);
    // No edge leads to a symbol that is not listed.
    const listed = new Set(ids(cut.trace.symbols));
    expect(cut.trace.edges.every((edge) => listed.has(edge.from) && listed.has(edge.to))).toBe(true);

    // The neighbors of the focus stay listed when the budget ends at the focus.
    const focusOnly = await follow("handleClick", { maxSourceCharacters: lengths[0] ?? 0 });
    expect(focusOnly.sourceContexts.map((source) => source.symbolId)).toEqual([CLICK]);
    expect(ids(focusOnly.trace.symbols)).toEqual([CLICK, SUBMIT, PAGE].sort());
    expect(focusOnly.omittedSymbols).toBe(CHAIN.length - 3);
    expect(focusOnly.trace.depth).toBe(1);
    // So do both levels of a depth of two.
    const twoLevels = await follow("handleClick", { maxSourceCharacters: lengths[0] ?? 0 }, "both", 2);
    expect(twoLevels.sourceContexts.map((source) => source.symbolId)).toEqual([CLICK]);
    expect(ids(twoLevels.trace.symbols)).toEqual(order.slice(0, 6).sort());
    expect(twoLevels.omittedSymbols).toBe(CHAIN.length - 6);
    expect(twoLevels.trace.depth).toBe(2);

    // Without source the chain is a list, and nothing is left out for a budget.
    const names = await follow("handleClick", { includeBody: false });
    expect(ids(names.trace.symbols)).toEqual([...CHAIN].sort());
    expect(names.sourceContexts).toEqual([]);
    expect(names.omittedSymbols).toBe(0);
  });

  it("returns at most twelve symbols from past the depth that was asked for", async () => {
    const wide = await follow("wideRoot", {}, "outgoing");
    // The root, its three branches, and twelve of the eighteen leaves.
    expect(wide.trace.symbols).toHaveLength(1 + 3 + 12);
    expect(wide.omittedSymbols).toBe(3 * LEAVES - 12);
    expect(wide.trace.depth).toBe(2);
    expect(ids(wide.trace.symbols)).toEqual(expect.arrayContaining([
      id("wide", "wideRoot"),
      id("wide", "branch0"),
      id("wide", "branch1"),
      id("wide", "branch2"),
    ]));

    const fewer = await follow("wideRoot", { maxChainSymbols: 2 }, "outgoing");
    expect(fewer.trace.symbols).toHaveLength(1 + 3 + 2);
    expect(fewer.omittedSymbols).toBe(3 * LEAVES - 2);

    // `maxSymbols` counts every symbol, the neighbors too.
    const five = await follow("wideRoot", { maxSymbols: 5 }, "outgoing");
    expect(five.trace.symbols).toHaveLength(5);
    expect(five.omittedSymbols).toBe(3 + 3 * LEAVES - 4);

    // The levels that were asked for are listed whole.
    const two = await follow("wideRoot", {}, "outgoing", 2);
    expect(two.trace.symbols).toHaveLength(1 + 3 + 3 * LEAVES);
    expect(two.omittedSymbols).toBe(0);
    // A trace that does not follow the chain is as before.
    const exact = await traceProjectStructure(root, "wideRoot", "outgoing", 1, false, { repairStale: true });
    expect(exact.trace.symbols).toHaveLength(1 + 3);
    expect(exact.omittedSymbols).toBe(0);
  });

  it("returns what the chain calls within its own share of lines", async () => {
    const result = await follow("handleLong", { focusLines: 120, neighborLines: 9, calleeLines: 120 });
    const source = (symbol: string) =>
      result.sourceContexts.find((candidate) => candidate.symbolId === id("long", symbol))?.context;

    // The callee is the next step of the chain and is returned whole.
    expect(source("longStep")).toMatchObject({ startLine: LONG + 4, endLine: 2 * LONG + 3, truncated: false });
    // The caller is returned around the line of its call.
    expect(source("longCaller")).toMatchObject({ startLine: 26, endLine: 34, truncated: true });
    expect(source("longCaller")?.text).toContain("handleLong(input)");

    // Without that share a callee is cut as any other neighbor is.
    const cut = await follow("handleLong", { focusLines: 120, neighborLines: 9 });
    expect(cut.sourceContexts.find((candidate) => candidate.symbolId === id("long", "longStep"))?.context)
      .toMatchObject({ startLine: LONG + 4, endLine: LONG + 12, truncated: true });
  });

  it("still lists the lines that mention a focus without callers", async () => {
    const result = await follow("startApp");

    expect(result.trace.depth).toBe(6);
    expect(result.mentions?.total).toBe(1);
    expect(result.mentions?.groups[0]?.hits[0]?.text).toContain('"startApp"');
    // A symbol that calls nothing and that nothing calls: no level is walked.
    const alone = await follow("boot");
    expect(alone.trace.depth).toBe(0);
    expect(alone.trace.symbols).toHaveLength(1);
  });
});

describe("a followed chain in the CLI and over MCP", () => {
  async function connect(): Promise<Client> {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-trace-chain-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  interface Answer {
    trace: {
      depth: number;
      symbols: Array<{ id: string; source?: { truncated?: true } }>;
      omittedSymbols?: number;
    };
  }

  it("is not followed by the MCP tool, which takes the depth it is given and two levels by default", async () => {
    const client = await connect();
    const call = async (parameters: Record<string, unknown>): Promise<Answer> =>
      (await client.callTool({ name: "semantic_trellis_trace", arguments: parameters })).structuredContent as Answer;

    // In an agent test the followed chain saved no request and made the
    // answers larger, so the tool does not follow it. See ADR 0039.
    const one = await call({ query: "handleClick", depth: 1 });
    expect(ids(one.trace.symbols)).toEqual([CLICK, SUBMIT, PAGE].sort());
    expect(one.trace.depth).toBe(1);
    expect(one.trace).not.toHaveProperty("omittedSymbols");
    const two = await call({ query: "handleClick", depth: 2 });
    expect(two.trace.symbols).toHaveLength(6);
    expect(two.trace.depth).toBe(2);
    // With one level an agent asked for the next in a request of its own,
    // so a trace that names no depth takes two. See ADR 0053.
    expect((await call({ query: "handleClick" })).trace).toEqual(two.trace);
    // A callee stays a neighbor of thirty lines.
    const long = await call({ query: "handleLong" });
    expect(long.trace.symbols.find((symbol) => symbol.id === id("long", "longStep"))?.source)
      .toMatchObject({ truncated: true });
  });

  it("prints how far the chain was followed", async () => {
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };

    expect(await runCli(["trace", "handleClick", root, "--direction", "both", "--follow"], io)).toBe(0);
    expect(lines[0]).toBe(`Trace "handleClick": ${CHAIN.length} symbols, 8 edges, levels followed: 4.`);
    expect(lines).toContain(`${id("record", "writeRecord")} -call-> ${id("encode", "encodeRecord")} · L3`);

    lines.length = 0;
    expect(await runCli(["trace", "wideRoot", root, "--direction", "outgoing", "--follow"], io)).toBe(0);
    expect(lines[0]).toBe(
      `Trace "wideRoot": 16 symbols, 15 edges, levels followed: 2; reached and not listed: ${3 * LEAVES - 12}.`,
    );

    // The levels of `--depth` are listed whole before the chain is followed.
    lines.length = 0;
    expect(await runCli(
      ["trace", "wideRoot", root, "--direction", "outgoing", "--follow", "--depth", "2"],
      io,
    )).toBe(0);
    expect(lines[0]).toBe('Trace "wideRoot": 22 symbols, 21 edges, levels followed: 2.');

    // Without the flag the trace takes one level, as before.
    lines.length = 0;
    expect(await runCli(["trace", "handleClick", root, "--direction", "both"], io)).toBe(0);
    expect(lines[0]).toBe('Trace "handleClick": 3 symbols, 2 edges.');
  });
});
