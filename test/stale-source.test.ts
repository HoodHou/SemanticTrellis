import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentGrep, agentTrace } from "../src/application/agent-read.js";
import {
  askProject,
  buildStructuralIndex,
  getFileSymbols,
  getSymbolSourceContexts,
  grepStructure,
  initializeProject,
  searchProjectSymbols,
  symbolSourceHashes,
  traceProjectStructure,
  withStructuralIndex,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { clearSourceCache } from "../src/infrastructure/source-cache.js";
import { structuralGrepOutputSchema, structuralTraceOutputSchema } from "../src/mcp/schemas.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

// "Backpack" in Chinese, which only comments say.
const BACKPACK = "\u80cc\u5305";

/**
 * `caller` calls `value`. No reference leads to `lonely`, which two tables
 * name in a string.
 */
const FILES: Record<string, string> = {
  "src/value.ts": `// ${BACKPACK} holds one.\nexport function value(): number {\n  return 1;\n}\n`,
  "src/caller.ts":
    `import { value } from "./value.js";\n// ${BACKPACK} adds one.\n` +
    "export function caller(): number {\n  return value() + 1;\n}\n",
  "src/lonely.ts": "export function lonely(): number {\n  return 3;\n}\n",
  "src/first.ts": 'export const first = ["lonely"];\n',
  "src/second.ts": 'export const second = ["lonely"];\n',
};

const VALUE = "src/value.ts#function:value";
const CALLER = "src/caller.ts#function:caller";
const CHANGES = ["edited", "deleted", "replaced by a directory", "below a file"] as const;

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

/** A repository whose index was built, so that a file changed afterwards is newer than it. */
async function fixture(more: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-stale-source-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  for (const [path, text] of Object.entries({ ...FILES, ...more })) {
    await writeFile(join(root, path), text, "utf8");
  }
  await initializeProject(root);
  await buildStructuralIndex(root);
  return root;
}

async function change(root: string, path: string, how: (typeof CHANGES)[number] = "edited"): Promise<void> {
  const absolute = join(root, path);
  if (how === "edited") {
    await writeFile(absolute, `// A line above the others.\n${FILES[path] ?? 'export const more = ["lonely"];\n'}`, "utf8");
    return;
  }
  await rm(absolute);
  if (how === "replaced by a directory") await mkdir(absolute);
  if (how === "below a file") {
    await rm(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src"), "A file where the directory was.\n", "utf8");
  }
}

async function cli(...args: string[]): Promise<{ code: number; out: string[]; error: string[] }> {
  const out: string[] = [];
  const error: string[] = [];
  const code = await runCli(args, { out: (message) => out.push(message), error: (message) => error.push(message) });
  return { code, out, error };
}

async function connect(root: string, mode: "full" | "query"): Promise<Client> {
  const server = createSemanticTrellisMcpServer(root, { mode, repairStale: false });
  const client = new Client({ name: "semantic-trellis-stale-source-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  // The client checks a result against the schema of its tool once it knows it.
  await client.listTools();
  return client;
}

function untimed(text: string): string {
  return text.replace(/"(queryDurationMs|durationMs)":[0-9.]+/g, '"$1":0');
}

describe("a read that does not refresh, of a file that changed since the index was built", () => {
  it.each(CHANGES)("answers without the source of a file that is %s", async (how) => {
    const root = await fixture();
    await change(root, "src/value.ts", how);
    // Where the whole directory went away, the source of `caller` did too.
    const read = how === "below a file" ? [] : [CALLER];
    const stale = how === "below a file" ? ["src/caller.ts", "src/value.ts"] : ["src/value.ts"];

    const traced = await traceProjectStructure(root, "caller", "both", 1, false, {
      includeBody: true,
      repairStale: false,
    });
    expect(traced.trace.symbols.map((symbol) => symbol.id)).toEqual(expect.arrayContaining([CALLER, VALUE]));
    expect(traced.trace.edges).toContainEqual(expect.objectContaining({ from: CALLER, to: VALUE, kind: "call" }));
    expect(traced.sourceContexts.map((source) => source.symbolId)).toEqual(read);
    expect(traced.staleFiles).toEqual(stale);

    const asked = await askProject(root, "caller value", { limit: 2, repairStale: false });
    expect(asked.hits.map((hit) => hit.symbol.id).sort()).toEqual([CALLER, VALUE]);
    expect(asked.sourceContexts.map((source) => source.symbolId)).toEqual(read);
    expect(asked.staleFiles).toEqual(stale);

    const outline = await getFileSymbols(root, "src/value.ts", false, { includeBody: true, repairStale: false });
    expect(outline.symbols.map((symbol) => symbol.id)).toContain(VALUE);
    expect(outline.sourceContexts).toEqual([]);
    expect(outline.staleFiles).toEqual(["src/value.ts"]);
  });

  it("says nothing of a changed file whose text it does not need", async () => {
    const root = await fixture();
    await change(root, "src/value.ts");
    const withoutSource = { includeBody: false, repairStale: false };
    expect(await getFileSymbols(root, "src/value.ts", false, withoutSource)).not.toHaveProperty("staleFiles");
    expect(await getFileSymbols(root, "src/caller.ts", false, { includeBody: true, repairStale: false }))
      .not.toHaveProperty("staleFiles");
    expect(await askProject(root, "caller value", withoutSource)).not.toHaveProperty("staleFiles");
    expect(await searchProjectSymbols(root, "caller value", 20, false, false)).not.toHaveProperty("staleFiles");
  });

  it("still lists the lines of the other files that name a symbol nothing references", async () => {
    const root = await fixture();
    await change(root, "src/first.ts");
    const traced = await traceProjectStructure(root, "lonely", "incoming", 1, false, { repairStale: false });
    expect(traced.mentions?.total).toBe(1);
    expect(traced.mentions?.groups.map((group) => group.path)).toEqual(["src/second.ts"]);
    expect(traced.staleFiles).toEqual(["src/first.ts"]);
  });

  it("starts from a text in the files that are as they were indexed", async () => {
    const root = await fixture();
    await change(root, "src/first.ts");
    const traced = await traceProjectStructure(root, '["lonely"]', "both", 1, false, { repairStale: false });
    expect(traced.trace.found).toBe(true);
    expect(traced.trace.focus.map((symbol) => symbol.path)).toEqual(["src/second.ts"]);
    expect(traced.staleFiles).toEqual(["src/first.ts"]);
  });

  it("names the files it could not search for the words of a question", async () => {
    const root = await fixture();
    await change(root, "src/value.ts");
    const searched = await searchProjectSymbols(root, BACKPACK, 20, false, false);
    expect(searched.hits.filter((hit) => hit.matchedFields.includes("source")).map((hit) => hit.symbol.id))
      .toEqual([CALLER]);
    expect(searched.staleFiles).toEqual(["src/value.ts"]);
    const asked = await askProject(root, BACKPACK, { includeBody: false, repairStale: false });
    expect(asked.staleFiles).toEqual(["src/value.ts"]);
  });

  it("answers alike through the command line and through both modes of the server", async () => {
    const root = await fixture();
    const query = await connect(root, "query");
    const full = await connect(root, "full");
    await change(root, "src/value.ts", "edited");
    await change(root, "src/first.ts", "deleted");
    const cases: Array<[string[], string, Record<string, unknown>, string[]]> = [
      [["trace", "caller"], "trace", { query: "caller" }, ["src/value.ts"]],
      [["trace", "lonely", "--no-body"], "trace", { query: "lonely", includeBody: false }, ["src/first.ts"]],
      [["ask", "caller value"], "ask", { query: "caller value" }, ["src/value.ts"]],
      [["search-symbols", BACKPACK], "symbol_search", { query: BACKPACK }, ["src/value.ts"]],
      [
        ["symbols", "src/value.ts", "--include-body"],
        "file_symbols",
        { file: "src/value.ts", includeBody: true },
        ["src/value.ts"],
      ],
      [["grep", "value()"], "grep", { pattern: "value()" }, ["src/value.ts"]],
    ];
    for (const [args, name, input, stale] of cases) {
      const request = { name: `semantic_trellis_${name}`, arguments: input };
      const [content] = (await query.callTool(request)).content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content?.text ?? "{}").staleFiles, name).toEqual(stale);
      const run = await cli(...args, root, "--agent", "--no-refresh");
      expect(run.error, name).toEqual([]);
      expect(untimed(run.out[0] ?? ""), name).toBe(untimed(content?.text ?? ""));
      expect((await full.callTool(request)).structuredContent, name).toMatchObject({ staleFiles: stale });
    }
  });

  it("tells a person which files it did not read", async () => {
    const root = await fixture();
    await change(root, "src/value.ts");
    const notice = "because changed or deleted since the index was built: src/value.ts.";
    for (const args of [
      ["trace", "caller", "--direction", "both", "--include-body"],
      ["ask", "caller value"],
      ["search-symbols", BACKPACK],
      ["symbols", "src/value.ts", "--include-body"],
    ]) {
      const run = await cli(...args, root, "--no-refresh");
      expect(run.error, args[0]).toEqual([]);
      expect(run.out, args[0]).toContain(`Not read, ${notice}`);
    }
    expect((await cli("grep", "value()", root, "--no-refresh")).out).toContain(`Searched as on disk, ${notice}`);
    // A read that refreshes finds the file as it is and has nothing to say.
    const refreshed = await cli("trace", "caller", root, "--direction", "both", "--include-body");
    expect(refreshed.out.join("\n")).toContain("return 1;");
    expect(refreshed.out.join("\n")).not.toContain("because changed or deleted");
  });

  it("names a few of many changed files, those it shows something of first", async () => {
    const tables = Array.from({ length: 25 }, (_, index) => `src/a${String(index).padStart(2, "0")}.ts`);
    const root = await fixture(Object.fromEntries(tables.map((path) => [path, 'export const more = ["lonely"];\n'])));
    for (const path of [...tables, "src/lonely.ts"]) await change(root, path);

    const traced = await agentTrace(root, "lonely", { repairStale: false });
    expect(traced.staleFiles).toEqual(["src/lonely.ts", ...tables.slice(0, 19)]);
    expect(traced.omittedStaleFiles).toBe(6);
    expect(structuralTraceOutputSchema.parse(traced)).toEqual(traced);
    // A search lists the group of the declaration and those of the tables.
    const searched = await agentGrep(root, "lonely", { limit: 1, repairStale: false });
    const shown = searched.groups[0]?.symbol.split("#")[0];
    expect(searched.staleFiles).toHaveLength(20);
    expect(searched.staleFiles?.[0]).toBe(shown);
    expect(searched.omittedStaleFiles).toBe(6);
    expect(structuralGrepOutputSchema.parse(searched)).toEqual(searched);

    // The complete result names all of them, and a line for a person ten.
    const complete = await traceProjectStructure(root, "lonely", "incoming", 1, false, { repairStale: false });
    expect(complete.staleFiles).toEqual(["src/lonely.ts", ...tables]);
    expect((await cli("trace", "lonely", root, "--no-refresh")).out.join("\n")).toContain("src/a08.ts and 16 more.");
  });

  it("answers a trace without the curated graph, which a search of the text needs", async () => {
    const root = await fixture();
    await rm(join(root, ".semantic-trellis", "graph.json"));
    const options = { includeBody: true, repairStale: false };
    const traced = await traceProjectStructure(root, "lonely", "incoming", 1, false, options);
    expect(traced.sourceContexts.map((source) => source.symbolId)).toEqual(["src/lonely.ts#function:lonely"]);
    expect(traced.mentions).toBeNull();
    expect(traced).not.toHaveProperty("staleFiles");
    const missed = await traceProjectStructure(root, '["lonely"]', "both", 1, false, options);
    expect(missed.trace.found).toBe(false);
  });

  it("fails the reading of source by itself unless the caller collects such files", async () => {
    const root = await fixture();
    await change(root, "src/value.ts");
    await withStructuralIndex(root, { repairStale: false }, async (index) => {
      const symbols = index.symbolsInFile("src/value.ts");
      const hashes = symbolSourceHashes(index, symbols);
      await expect(getSymbolSourceContexts(root, symbols, { includeBody: true }, hashes))
        .rejects.toThrow("Structural index is stale for src/value.ts.");
      const stale = new Set<string>();
      expect(await getSymbolSourceContexts(root, symbols, { includeBody: true }, hashes, stale)).toEqual([]);
      expect([...stale]).toEqual(["src/value.ts"]);
    });
  });
});

describe("a read that cannot bring the index up to date", () => {
  // Root writes a read-only folder, so the test needs another user there.
  it.skipIf(process.getuid?.() === 0)("answers when the index cannot be written", async () => {
    const root = await fixture();
    const local = join(root, ".semantic-trellis", "local");
    // As in the test of a read-only index in cli-agent-mode.test.ts.
    const windows = process.platform === "win32";
    if (windows) await mkdir(join(local, "structural-index.sqlite-shm"));
    else await chmod(local, 0o555);
    try {
      await change(root, "src/value.ts");
      for (const args of [
        ["trace", "caller"],
        ["ask", "caller value"],
        ["search-symbols", BACKPACK],
        ["symbols", "src/value.ts", "--include-body"],
        ["grep", "function value()"],
      ]) {
        const run = await cli(...args, root, "--agent");
        expect(run.error, args[0]).toEqual([]);
        expect(JSON.parse(run.out[0] ?? "{}"), args[0])
          .toMatchObject({ readOnlyIndex: true, staleFiles: ["src/value.ts"] });
      }
      // The search read the file as it is: the function is a line further down.
      const searched = await agentGrep(root, "function value()");
      expect(searched.groups).toMatchObject([{ hits: [{ line: 3, text: "export function value(): number {" }] }]);
    } finally {
      if (!windows) await chmod(local, 0o755);
    }
  });

  it("answers when nothing shows that the file changed", async () => {
    const root = await fixture();
    const path = join(root, "src", "value.ts");
    const time = new Date(1_700_000_000_000);
    await utimes(path, time, time);
    await buildStructuralIndex(root);
    // The same size and time, so a check and a rebuild take it for unchanged.
    await writeFile(path, (FILES["src/value.ts"] ?? "").replace("return 1;", "return 2;"), "utf8");
    await utimes(path, time, time);
    clearSourceCache();

    const traced = await traceProjectStructure(root, "caller", "both", 1, false, { includeBody: true });
    expect(traced.sourceContexts.map((source) => source.symbolId)).toEqual([CALLER]);
    expect(traced.staleFiles).toEqual(["src/value.ts"]);
    const searched = await grepStructure(root, "return 2;");
    expect(searched.groups.map((group) => group.symbolId)).toEqual([VALUE]);
    expect(searched.staleFiles).toEqual(["src/value.ts"]);
  });
});
