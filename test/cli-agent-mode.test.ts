import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildStructuralIndex, initializeProject } from "../src/application/index.js";
import { runCli, type CliIo } from "../src/cli/index.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

const temporaryRoots: string[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-cli-agent-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "value.ts"), "export function value(): number {\n  return 1;\n}\n", "utf8");
  await writeFile(
    join(root, "src", "caller.ts"),
    'import { value } from "./value.js";\n// The caller adds one.\nexport function caller(): number {\n  return value() + 1;\n}\n',
    "utf8",
  );
  await writeFile(
    join(root, "src", "entry.ts"),
    'import { caller } from "./caller.js";\nexport function entry(): number {\n  return caller() * 2;\n}\n',
    "utf8",
  );
  await initializeProject(root);
  // Built here, so that no read reports a refresh of its own.
  await buildStructuralIndex(root);
  return root;
}

async function connect(root: string, repairStale = true, mode: "full" | "query" = "query"): Promise<Client> {
  const server = createSemanticTrellisMcpServer(root, { mode, repairStale });
  const client = new Client({ name: "semantic-trellis-cli-agent-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  return first?.type === "text" ? first.text ?? "" : "";
}

/** The text with its timings blanked: two runs of one read take different times. */
function untimed(text: string | undefined): string {
  return (text ?? "").replace(/"(queryDurationMs|durationMs)":[0-9.]+/g, '"$1":0');
}

async function cli(args: string[]): Promise<{ code: number; out: string[]; error: string[] }> {
  const out: string[] = [];
  const error: string[] = [];
  const io: CliIo = { out: (message) => out.push(message), error: (message) => error.push(message) };
  const code = await runCli(args, io);
  return { code, out, error };
}

describe("strellis --agent", () => {
  it("offers the same bounded entry points and nearby assignments through both transports", async () => {
    const root = await fixture();
    await writeFile(join(root, "src", "routes.ts"), [
      "// Order status",
      "const WAIT_SECONDS = 4;",
      "export function handle_862() { return WAIT_SECONDS; }",
      "export function register() {",
      ...Array.from({ length: 10 }, () => "  // Order status 862"),
      "}",
    ].join("\n"));
    await buildStructuralIndex(root);
    const client = await connect(root);
    const grep = async (pattern: string, maxHitsPerGroup?: number) => {
      const flags = maxHitsPerGroup ? ["--max-hits-per-group", String(maxHitsPerGroup)] : [];
      const result = await cli(["grep", pattern, root, "--agent", ...flags]);
      expect(result.code).toBe(0);
      const remote = await tool(client, "semantic_trellis_grep", { pattern, maxHitsPerGroup });
      expect(untimed(result.out[0])).toBe(untimed(remote));
      return JSON.parse(remote);
    };
    expect((await grep("Order status")).groups[0].callables).toContain("handle_862:3");
    expect((await grep("862")).truncatedHits).toBe(4);
    expect((await grep("862", 10)).truncatedHits).toBe(0);
    const result = await cli(["trace", "handle_862", root, "--agent"]);
    const remote = await tool(client, "semantic_trellis_trace", { query: "handle_862" });
    expect(untimed(result.out[0])).toBe(untimed(remote));
    expect(JSON.parse(remote).trace.symbols[0].source.assignments)
      .toEqual([{ line: 2, text: "const WAIT_SECONDS = 4;" }]);
  });

  it("prints the text of the MCP read tool for the same input", async () => {
    const root = await fixture();
    const client = await connect(root);
    const cases: Array<[string[], string, Record<string, unknown>]> = [
      [["trace", "caller", root, "--agent"], "semantic_trellis_trace", { query: "caller" }],
      [
        ["trace", "caller", root, "--agent", "--also", "value", "--also", "entry"],
        "semantic_trellis_trace",
        { query: "caller", also: ["value", "entry"] },
      ],
      [
        ["trace", "value", root, "--agent", "--direction", "incoming", "--depth", "1", "--no-body"],
        "semantic_trellis_trace",
        { query: "value", direction: "incoming", depth: 1, includeBody: false },
      ],
      [["grep", "value()", root, "--agent"], "semantic_trellis_grep", { pattern: "value()" }],
      [
        ["grep", "val[a-z]+", root, "--agent", "--regex", "--in", "src", "--include-body"],
        "semantic_trellis_grep",
        { pattern: "val[a-z]+", fixed: false, pathPrefix: "src", includeBody: true },
      ],
      [["symbols", "src/caller.ts", root, "--agent"], "semantic_trellis_file_symbols", { file: "src/caller.ts" }],
      [["search-symbols", "caller value", root, "--agent"], "semantic_trellis_symbol_search", { query: "caller value" }],
      [["ask", "adds one", root, "--agent"], "semantic_trellis_ask", { query: "adds one" }],
      [
        ["ask", "adds one", root, "--agent", "--limit", "2", "--no-body"],
        "semantic_trellis_ask",
        { query: "adds one", limit: 2, includeBody: false },
      ],
    ];
    for (const [args, name, input] of cases) {
      const run = await cli(args);
      expect(run.error, args.join(" ")).toEqual([]);
      expect(run.code, args.join(" ")).toBe(0);
      // One line of JSON, character for character the tool's text.
      expect(run.out, args.join(" ")).toHaveLength(1);
      expect(untimed(run.out[0]), args.join(" ")).toBe(untimed(await tool(client, name, input)));
      expect(() => JSON.parse(run.out[0] ?? "")).not.toThrow();
    }
  });

  it("prints the text of the MCP tool for tables, bridges, and impact too", async () => {
    const root = await fixture();
    await writeFile(join(root, "src", "Skill.csv"), "id,name\n101,Slash\n102,Heal\n", "utf8");
    await writeFile(
      join(root, "src", "skill.lua"),
      'local M = {}\nfunction M.Cast(id)\n  SendProto("CS_CAST", Config.Skill.get(id))\nend\nreturn M\n',
      "utf8",
    );
    const client = await connect(root);
    const cases: Array<[string[], string, Record<string, unknown>]> = [
      [
        ["query-config", root, "--table", "skill", "--id", "101"],
        "semantic_trellis_query_config",
        { table: "skill", rowId: "101" },
      ],
      [["query-config", root, "--query", "heal"], "semantic_trellis_query_config", { query: "heal" }],
      [["bridges", root], "semantic_trellis_bridges", {}],
      [
        ["bridges", root, "--kinds", "sends_proto", "--target", "cast"],
        "semantic_trellis_bridges",
        { kinds: ["sends_proto"], target: "cast" },
      ],
      [["bridges", root, "--limit", "1"], "semantic_trellis_bridges", { limit: 1 }],
      [["bridges", root, "--limit", "1", "--offset", "1"], "semantic_trellis_bridges", { limit: 1, offset: 1 }],
      [
        ["impact", root, "--files", "src/value.ts,src/gone.ts"],
        "semantic_trellis_impact",
        { files: ["src/value.ts", "src/gone.ts"] },
      ],
    ];
    // The first read finds the two new files and says that it refreshed.
    const refreshing = await cli([...(cases[0]?.[0] ?? []), "--agent"]);
    expect(JSON.parse(refreshing.out[0] ?? "{}")).toMatchObject({ rows: [{ rowId: "101" }], refreshed: { parsedFiles: 2 } });
    for (const [args, name, input] of cases) {
      const run = await cli([...args, "--agent"]);
      expect(run.error, args.join(" ")).toEqual([]);
      expect(run.out, args.join(" ")).toHaveLength(1);
      expect(untimed(run.out[0]), args.join(" ")).toBe(untimed(await tool(client, name, input)));
      // The metrics of the index are no part of an answer; --json keeps them.
      expect(JSON.parse(run.out[0] ?? "{}"), args.join(" ")).not.toHaveProperty("build");
      expect(JSON.parse((await cli([...args, "--json"])).out.join("\n")), args.join(" ")).toHaveProperty("build");
    }
  });

  it("leaves the index as it is stored with --no-refresh, whatever the read", async () => {
    const root = await fixture();
    const client = await connect(root, false);
    // Added since the build, so a read that refreshes finds it.
    await writeFile(
      join(root, "src", "later.ts"),
      'import { value } from "./value.js";\nexport function later(): number {\n  return value() + 2;\n}\n',
      "utf8",
    );
    const cases: Array<[string[], string, Record<string, unknown>]> = [
      [["trace", "value"], "semantic_trellis_trace", { query: "value" }],
      [["search-symbols", "later value"], "semantic_trellis_symbol_search", { query: "later value" }],
      [["ask", "later value"], "semantic_trellis_ask", { query: "later value" }],
      [["symbols", "src/value.ts"], "semantic_trellis_file_symbols", { file: "src/value.ts" }],
      [["grep", "value()"], "semantic_trellis_grep", { pattern: "value()" }],
    ];
    for (const [args, name, input] of cases) {
      const run = await cli([...args, root, "--agent", "--no-refresh"]);
      expect(run.error, args.join(" ")).toEqual([]);
      const answer = run.out[0] ?? "";
      expect(answer, args.join(" ")).not.toContain("refreshed");
      expect(untimed(answer), args.join(" ")).toBe(untimed(await tool(client, name, input)));
      // Only a search looks at files outside the index, and it takes this one
      // for a file without symbols.
      expect(answer.includes("#function:later"), args.join(" ")).toBe(false);
    }
    // No read above put the file in the index; the first that may, does.
    expect((await cli(["symbols", "src/later.ts", root, "--agent", "--no-refresh"])).error.join("\n"))
      .toContain("No indexed file matches src/later.ts");
    expect((await cli(["trace", "value", root, "--agent"])).out[0]).toContain("#function:later");
  });

  it("traces two levels both ways with source, unlike the plain trace", async () => {
    const root = await fixture();
    const run = await cli(["trace", "caller", root, "--agent"]);
    const { trace } = JSON.parse(run.out[0] ?? "{}") as {
      trace: { depth: number; direction: string; symbols: Array<{ id: string; source?: { text: string } }> };
    };
    expect(trace.depth).toBe(2);
    expect(trace.direction).toBe("both");
    const ids = trace.symbols.map((symbol) => symbol.id);
    // Its caller above and its callee below.
    expect(ids).toEqual(expect.arrayContaining([
      "src/caller.ts#function:caller",
      "src/entry.ts#function:entry",
      "src/value.ts#function:value",
    ]));
    expect(trace.symbols.some((symbol) => symbol.source?.text.includes("value() + 1") === true)).toBe(true);

    // The plain trace keeps its own defaults: one level, incoming, no source.
    const plain = await cli(["trace", "caller", root]);
    expect(plain.out.join("\n")).toContain("entry");
    expect(plain.out.join("\n")).not.toContain("return value() + 1;");
  });

  it("shares source between named starts and says which requested names missed", async () => {
    const root = await fixture();
    const client = await connect(root);
    const query = "missing";
    const also = ["value", "src/value.ts#function:value", "caller"];
    const result = JSON.parse(await tool(client, "semantic_trellis_trace", { query, also, maxSourceCharacters: 20 }));
    expect(result.trace).toMatchObject({
      found: true,
      ambiguous: false,
      queries: [
        { query, focus: [] },
        { query: "value", focus: [0] },
        { query: "src/value.ts#function:value", focus: [0] },
        { query: "caller", focus: [1] },
      ],
    });
    const [value, caller] = result.trace.symbols;
    expect(value.id).toBe("src/value.ts#function:value");
    expect(caller.id).toBe("src/caller.ts#function:caller");
    expect(value.source.lines).toEqual([1, 1]);
    expect(caller.source.lines).toEqual([3, 3]);
    expect(value.source.text.length + caller.source.text.length).toBe(20);
    const single = JSON.parse(await tool(client, "semantic_trellis_trace", { query: "caller" }));
    expect(single.trace).not.toHaveProperty("queries");
  });

  it("rejects invalid additional names before reading the index", async () => {
    const root = await fixture();
    for (const args of [
      ["trace", "entry", root, "--also", "caller"],
      ["trace", "entry", root, "--agent", "--also"],
      ["trace", "entry", root, "--also", "--agent"],
      ["trace", "entry", root, "--agent", "--also", "  "],
      ["trace", "entry", root, "--agent", ...Array(8).fill(["--also", "value"]).flat()],
    ]) {
      const run = await cli(args);
      expect(run.code).not.toBe(0);
      expect(run.error).toHaveLength(1);
    }
  });

  it("spends unused shares on a long focus before returning neighbor source", async () => {
    const root = await fixture();
    const client = await connect(root);
    const callerText = "export function caller(): number {\n  return value() + 1;\n}";
    const valueText = "export function value(): number {\n  return 1;\n}";
    const text = await tool(client, "semantic_trellis_trace", {
      query: "caller", also: ["value"], maxSourceCharacters: callerText.length + valueText.length,
    });
    const [caller, value] = JSON.parse(text).trace.symbols;
    expect(caller.source).toEqual({ text: callerText });
    expect(value.source).toEqual({ text: valueText });
  });

  it("refreshes an additional name and respects the shared no-body switch", async () => {
    const root = await fixture();
    const client = await connect(root);
    await writeFile(join(root, "src", "value.ts"), "export function replaced() { return 2; }\n");
    const result = JSON.parse(await tool(client, "semantic_trellis_trace", {
      query: "caller", also: ["value", "replaced"], includeBody: false, depth: 0,
    }));
    expect(result.trace.queries).toEqual([
      { query: "caller", focus: [0] },
      { query: "value", focus: [] },
      { query: "replaced", focus: [1] },
    ]);
    expect(result.trace.symbols).toHaveLength(2);
    expect(result.trace.symbols[0]).not.toHaveProperty("source");
    expect(result.trace.symbols[1]).not.toHaveProperty("source");
    expect(result.trace.symbols[1].id).toBe("src/value.ts#function:replaced");
  });

  it("leaves a text that names no symbol a miss", async () => {
    const root = await fixture();
    const client = await connect(root);
    const run = await cli(["trace", "adds one", root, "--agent"]);
    expect(run.out.map(untimed)).toEqual([untimed(await tool(client, "semantic_trellis_trace", { query: "adds one" }))]);
    expect(JSON.parse(run.out[0] ?? "{}")).toMatchObject({ trace: { found: false, symbols: [] } });
    // The plain trace starts from the symbols whose source holds the text.
    const plain = await cli(["trace", "adds one", root]);
    expect(plain.out.join("\n")).toContain("No symbol carries that name.");
  });

  // Root writes a read-only folder, so the test needs another user there.
  it.skipIf(process.getuid?.() === 0)("reads an index it cannot write as stored, and says so", async () => {
    const root = await fixture();
    const local = join(root, ".semantic-trellis", "local");
    // In the read-only sandbox of an agent host, SQLite cannot create the
    // files of the write-ahead log beside the index, and every ordinary open
    // fails. Windows refuses a directory in the place of the shared-memory
    // file; Linux opens that read-only and reads on, so there the folder is
    // made read-only, as the sandbox makes it.
    const windows = process.platform === "win32";
    if (windows) await mkdir(join(local, "structural-index.sqlite-shm"));
    else await chmod(local, 0o555);
    try {
      await readUnwritableIndex(root);
    } finally {
      if (!windows) await chmod(local, 0o755);
    }
  });

  async function readUnwritableIndex(root: string): Promise<void> {
    const trace = await cli(["trace", "caller", root, "--agent"]);
    expect(trace.error).toEqual([]);
    expect(trace.code).toBe(0);
    const traced = JSON.parse(trace.out[0] ?? "{}") as {
      trace: { found: boolean; symbols: Array<{ id: string }> };
      readOnlyIndex?: true;
    };
    expect(traced.readOnlyIndex).toBe(true);
    expect(traced.trace.found).toBe(true);
    expect(traced.trace.symbols.map((symbol) => symbol.id)).toContain("src/entry.ts#function:entry");

    const grep = await cli(["grep", "value()", root, "--agent"]);
    expect(grep.code).toBe(0);
    expect(JSON.parse(grep.out[0] ?? "{}")).toMatchObject({ readOnlyIndex: true, totalHits: 2 });

    // A file added since the build is not read into an index that cannot be
    // written; the read answers from the index as it is stored.
    await writeFile(join(root, "src", "later.ts"), 'import { value } from "./value.js";\nexport function later(): number {\n  return value();\n}\n', "utf8");
    const stale = await cli(["trace", "later", root, "--agent"]);
    expect(stale.code).toBe(0);
    expect(JSON.parse(stale.out[0] ?? "{}")).toMatchObject({ readOnlyIndex: true, trace: { found: false } });

    // A client that checks results against the schemas takes the mark too.
    const client = await connect(root, true, "full");
    await client.listTools();
    const reads: Array<[string, Record<string, unknown>]> = [
      ["trace", { query: "caller" }],
      ["grep", { pattern: "value()" }],
      ["file_symbols", { file: "src/caller.ts" }],
      ["symbol_search", { query: "caller value" }],
      ["ask", { query: "adds one" }],
      ["query_config", {}],
      ["bridges", {}],
      ["impact", { files: ["src/value.ts"] }],
    ];
    for (const [name, args] of reads) {
      const result = await client.callTool({ name: `semantic_trellis_${name}`, arguments: args });
      expect(result.structuredContent, name).toMatchObject({ readOnlyIndex: true });
    }

    // A build says why it cannot run.
    const build = await cli(["structure", root]);
    expect(build.code).not.toBe(0);
    expect(build.error.join("\n")).toContain("cannot be written");
  }

  it("says that a repository without a configuration needs init", async () => {
    const root = await mkdtemp(join(tmpdir(), "semantic-trellis-cli-agent-"));
    temporaryRoots.push(root);
    await writeFile(join(root, "value.ts"), "export function value(): number {\n  return 1;\n}\n", "utf8");
    for (const args of [["trace", "value", root, "--agent"], ["grep", "value", root, "--agent"]]) {
      const run = await cli(args);
      expect(run.code, args.join(" ")).not.toBe(0);
      expect(run.error.join("\n"), args.join(" ")).toContain("is not a SemanticTrellis project");
      expect(run.error.join("\n"), args.join(" ")).toContain("strellis init");
    }
  });
});
