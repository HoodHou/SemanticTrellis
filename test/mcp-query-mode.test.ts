import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrapProject, initializeProject } from "../src/application/index.js";
import {
  createSemanticTrellisMcpServer,
  QUERY_TOOLS,
  type McpServerOptions,
} from "../src/mcp/server.js";
import { parseStdioArguments } from "../src/mcp/stdio.js";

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
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-query-mode-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "index.ts"), "export function value(): number { return 1; }\n", "utf8");
  await writeFile(
    join(root, "src", "caller.ts"),
    'import { value } from "./index.js";\nexport function caller(): number { return value(); }\n',
    "utf8",
  );
  await initializeProject(root);
  await bootstrapProject(root);
  return root;
}

async function connect(root: string, options?: McpServerOptions): Promise<Client> {
  const server = createSemanticTrellisMcpServer(root, options);
  const client = new Client({ name: "semantic-trellis-query-mode-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  return first?.type === "text" ? first.text ?? "" : "";
}

describe("MCP query mode", () => {
  it("registers only the read tools and declares no output schema", async () => {
    const root = await fixture();
    const full = await connect(root);
    const query = await connect(root, { mode: "query" });

    const fullTools = (await full.listTools()).tools;
    const queryTools = (await query.listTools()).tools;

    expect(queryTools.map((tool) => tool.name).sort()).toEqual([...QUERY_TOOLS].sort());
    expect(queryTools.every((tool) => tool.outputSchema === undefined)).toBe(true);
    // The declared inputs and descriptions are those of the full server.
    for (const tool of queryTools) {
      const original = fullTools.find((candidate) => candidate.name === tool.name);
      expect(original?.outputSchema).toBeDefined();
      expect(tool.inputSchema).toEqual(original?.inputSchema);
      expect(tool.description).toBe(original?.description);
    }

    // The full server is unchanged: every tool, each with its schema.
    expect(fullTools.length).toBeGreaterThan(QUERY_TOOLS.length);
    expect(fullTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "semantic_trellis_apply_patch",
      "semantic_trellis_sync",
      "semantic_trellis_bootstrap_start",
    ]));
    // What an agent is sent for the tool list shrinks by more than ten times.
    expect(JSON.stringify(queryTools).length * 10).toBeLessThan(JSON.stringify(fullTools).length);

    expect(query.getInstructions()).toContain("read-only");
    expect(query.getInstructions()).not.toContain("patch");
    expect(full.getInstructions()).toContain("Never apply a patch without validation");
  });

  it("explains literal search and accepts an explicit regular expression for alternatives", async () => {
    const root = await fixture();
    const query = await connect(root, { mode: "query" });
    const name = "semantic_trellis_grep";
    const tool = (await query.listTools()).tools.find((item) => item.name === name);
    expect(tool?.description).toContain("fixed: false");
    expect(tool?.inputSchema.properties).toMatchObject({
      maxHitsPerGroup: { default: 6 },
      maxHitCharacters: { default: 6_000 },
      maxSourceCharacters: { default: 8_000 },
    });
    const pattern = "value|caller";
    const literal = await query.callTool({ name, arguments: { pattern } });
    const alternatives = await query.callTool({ name, arguments: { pattern, fixed: false } });
    expect(JSON.parse(textOf(literal)).totalHits).toBe(0);
    expect(JSON.parse(textOf(alternatives)).totalHits).toBeGreaterThan(0);
  });

  it("returns each result once, as text, with the data of the full server", async () => {
    const root = await fixture();
    const full = await connect(root);
    const query = await connect(root, { mode: "query" });
    const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "semantic_trellis_file_symbols", arguments: { file: "src/index.ts" } },
      { name: "semantic_trellis_trace", arguments: { query: "value" } },
      { name: "semantic_trellis_symbol_search", arguments: { query: "caller" } },
      { name: "semantic_trellis_graph", arguments: {} },
    ];

    // The first read builds the index and says so; the comparison starts after it.
    await full.callTool(calls[0]!);
    for (const call of calls) {
      const once = await query.callTool(call);
      const twice = await full.callTool(call);
      expect(once.isError, call.name).not.toBe(true);
      expect(once.structuredContent, call.name).toBeUndefined();
      expect(once.content, call.name).toHaveLength(1);
      // The text is the same one-line JSON the full server sends beside its structured copy.
      expect(twice.structuredContent, call.name).toBeDefined();
      expect(JSON.parse(textOf(once)), call.name).toEqual(twice.structuredContent);
    }

    // Timings differ between two calls, so these two are compared by shape.
    const grep = await query.callTool({ name: "semantic_trellis_grep", arguments: { pattern: "value()" } });
    expect(grep.structuredContent).toBeUndefined();
    expect(JSON.parse(textOf(grep))).toMatchObject({ totalHits: 2 });
    const ask = await query.callTool({ name: "semantic_trellis_ask", arguments: { query: "caller value" } });
    expect(ask.structuredContent).toBeUndefined();
    expect(JSON.parse(textOf(ask)).hits[0]).toMatchObject({ id: expect.stringContaining("src/") });
  });

  it("keeps an error an error and offers no tool that writes", async () => {
    const root = await fixture();
    const query = await connect(root, { mode: "query" });

    const missing = await query.callTool({
      name: "semantic_trellis_file_symbols",
      arguments: { file: "src/no-such-file.ts" },
    });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toBeUndefined();
    expect(textOf(missing)).toContain("No indexed file matches");

    for (const name of ["semantic_trellis_sync", "semantic_trellis_apply_patch", "semantic_trellis_structure"]) {
      const refused = await query
        .callTool({ name, arguments: {} })
        .then((result) => result.isError === true, () => true);
      expect(refused, name).toBe(true);
    }
  });
});

describe("MCP server arguments", () => {
  it("reads the repository and the mode in either order", () => {
    expect(parseStdioArguments([], {})).toEqual({ repository: undefined, mode: "full" });
    expect(parseStdioArguments(["repo"], {})).toEqual({ repository: "repo", mode: "full" });
    expect(parseStdioArguments(["repo", "--mode", "query"], {})).toEqual({ repository: "repo", mode: "query" });
    expect(parseStdioArguments(["--mode=query", "repo"], {})).toEqual({ repository: "repo", mode: "query" });
    expect(parseStdioArguments(["--mode", "full"], {})).toEqual({ repository: undefined, mode: "full" });
  });

  it("takes the mode from the environment unless the option is given", () => {
    const environment = { SEMANTIC_TRELLIS_MCP_MODE: "query" };
    expect(parseStdioArguments(["repo"], environment).mode).toBe("query");
    expect(parseStdioArguments(["repo", "--mode", "full"], environment).mode).toBe("full");
    expect(parseStdioArguments(["repo"], { SEMANTIC_TRELLIS_MCP_MODE: "" }).mode).toBe("full");
  });

  it("rejects what it does not understand instead of guessing", () => {
    expect(() => parseStdioArguments(["--mode", "fast"], {})).toThrow(/Unknown MCP mode: fast/);
    expect(() => parseStdioArguments(["repo", "--mode"], {})).toThrow(/Unknown MCP mode: \(missing\)/);
    expect(() => parseStdioArguments(["--text-only"], {})).toThrow(/Unknown option: --text-only/);
    expect(() => parseStdioArguments(["one", "two"], {})).toThrow(/Unexpected argument: two/);
    expect(() => parseStdioArguments([], { SEMANTIC_TRELLIS_MCP_MODE: "everything" })).toThrow(
      /Unknown MCP mode: everything/,
    );
  });
});
