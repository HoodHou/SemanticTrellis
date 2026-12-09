import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  grepStructure,
  initializeProject,
  traceProjectStructure,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { createSemanticTrellisMcpServer, type McpServerOptions } from "../src/mcp/server.js";

const NOTES = 4;
const REMARKS = 13;
const LONG = 60;

/**
 * A message that is dispatched by its number. The Lua proxy binds the number
 * to a handler that is named after it, and the C# host waits for the same
 * number; no reference connects the two. A table of data holds longer numbers
 * that contain the digits, and a file of notes names the number in more
 * functions than a trace starts from. A file of remarks repeats two words in
 * more functions than hold a text that says where something is.
 */
const FILES: Record<string, string[]> = {
  "lua/net/Proxy.lua": [
    "Proxy = {}",
    "function Proxy:Init(network)",
    "  self:Bind(network, 4711) -- resume is done",
    "end",
    "function Proxy:Bind(network, id)",
    '  network:Listen(id, self["Recv_" .. id])',
    "end",
    "function Proxy:Recv_4711(data)",
    "  Bridge.Resume(data)",
    "end",
    "function Proxy:Send_4711(frame)",
    "  Network.Send(4711, frame)",
    "end",
  ],
  "lua/net/Bridge.lua": [
    "Bridge = {}",
    "function Bridge.Resume(data)",
    "  return data",
    "end",
  ],
  "lua/data/Table.lua": [
    "Table = {",
    '  [14711] = "a longer number",',
    '  [47112] = "another one",',
    '  note = "147110",',
    "}",
  ],
  "lua/misc/Notes.lua": [
    "Notes = {}",
    ...Array.from({ length: NOTES }, (_, index) => [
      `function Notes.Step${index}()`,
      `  return ${index} -- see 4711`,
      "end",
    ]).flat(),
  ],
  "lua/misc/Remarks.lua": [
    "Remarks = {}",
    ...Array.from({ length: REMARKS }, (_, index) => [
      `function Remarks.Part${index}()`,
      `  return ${index} -- common remark`,
      "end",
    ]).flat(),
  ],
  "lua/view/Swap.lua": [
    "Swap = {}",
    "function Swap:OnClick()",
    '  Toast("Swapped sides")',
    "  self:Lock()",
    "end",
    "function Swap:Lock() end",
    "function Swap:Long()",
    ...Array.from({ length: LONG }, (_, index) =>
      index === LONG - 10 ? '  Log("Rare label")' : `  local step${index} = ${index}`),
    "end",
  ],
  "Assets/Scripts/Host.cs": [
    "namespace Game.Net {",
    "  public class Host {",
    "    public bool IsRunning() {",
    "      // Waits for the 4711x receipt before it says that it runs.",
    "      return Ready();",
    "    }",
    "    public bool Ready() { return true; }",
    "    public void OnResumed() {",
    "      // The 4711 receipt is here.",
    "      Ready();",
    "    }",
    "    public void Tick() { if (IsRunning()) OnResumed(); }",
    "  }",
    "}",
  ],
};

const RECV = "lua/net/Proxy.lua#method:Proxy.Recv_4711";
const SEND = "lua/net/Proxy.lua#method:Proxy.Send_4711";
const RESUME = "lua/net/Bridge.lua#method:Bridge.Resume";
const ON_RESUMED = "Assets/Scripts/Host.cs#method:Game.Net.Host.OnResumed";
const NUMBER = "(?<![0-9])4711(?![0-9])";

let root: string;
const clients: Client[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-trace-from-text-"));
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

function trace(query: string, options: Parameters<typeof traceProjectStructure>[5] = {}) {
  return traceProjectStructure(root, query, "both", 1, false, { repairStale: true, ...options });
}

/** Lines of the fixture that hold the number and not a longer one. */
function linesWithNumber(): number {
  return Object.values(FILES).flat().filter((line) => /(?<![0-9])4711(?![0-9])/.test(line)).length;
}

describe("a trace whose query names no symbol", () => {
  it("starts from the symbols that hold the text, a symbol named after it first", async () => {
    const result = await trace("4711");

    expect(result.trace.found).toBe(true);
    // The focus was never one name that several symbols carry.
    expect(result.trace.ambiguous).toBe(false);
    expect(result.trace.suggestions).toEqual([]);
    expect(result.trace.focus).toHaveLength(6);
    // The handler and the sender are named after the number. The sender
    // holds it on two lines.
    expect(result.trace.focus.slice(0, 2).map((symbol) => symbol.id)).toEqual([SEND, RECV]);
    // Then what is called, and of that what more symbols reference: `Tick`
    // calls both methods of the host.
    expect(result.trace.focus.slice(2, 4).map((symbol) => symbol.id).sort()).toEqual([
      "Assets/Scripts/Host.cs#method:Game.Net.Host.IsRunning",
      ON_RESUMED,
    ]);
    expect(result.trace.focus.every((symbol) => symbol.kind === "method")).toBe(true);

    expect(result.anchor).toMatchObject({ pattern: NUMBER, total: linesWithNumber() });
    // Send, Recv, Init, the two methods of the host, and the notes.
    expect(result.anchor?.symbols).toBe(5 + NOTES);
    // The symbols that come next are listed with their first line, one each.
    expect(result.anchor?.groups).toHaveLength(5 + NOTES - 6);
    for (const group of result.anchor?.groups ?? []) {
      expect(group.hits).toHaveLength(1);
      expect(group.hits[0]?.text).toContain("4711");
      expect(result.trace.focus.map((symbol) => symbol.id)).not.toContain(group.symbolId);
    }
    // What a class or a table declares and who names the focus were not asked.
    expect(result.members).toEqual([]);
    expect(result.mentions).toBeNull();
  });

  it("does not take a number inside a longer number for it", async () => {
    const result = await trace("4711");
    const held = [
      ...result.trace.focus.map((symbol) => symbol.path),
      ...(result.anchor?.groups ?? []).map((group) => group.path),
    ];
    expect(held).not.toContain("lua/data/Table.lua");
    // A letter does not make a number longer: `4711x` holds it.
    expect(result.trace.focus.map((symbol) => symbol.qualifiedName)).toContain("Game.Net.Host.IsRunning");
    expect((await trace("147110")).anchor).toMatchObject({ pattern: "(?<![0-9])147110(?![0-9])", total: 1 });
    // A part of the longer number is in no line by itself.
    expect((await trace("1471")).trace.found).toBe(false);
  });

  it("follows the references of the symbols it starts from", async () => {
    const result = await trace("4711", { includeBody: true, maxSourceCharacters: 20_000 });
    const ids = result.trace.symbols.map((symbol) => symbol.id);
    // What the handler calls, and what calls the method of the host.
    expect(ids).toContain(RESUME);
    expect(ids).toContain("Assets/Scripts/Host.cs#method:Game.Net.Host.Tick");
    expect(result.trace.edges).toContainEqual(expect.objectContaining({ from: RECV, to: RESUME, kind: "invoke" }));
    const sources = new Map(result.sourceContexts.map((source) => [source.symbolId, source.context.text]));
    expect(sources.get(RECV)).toContain("Bridge.Resume(data)");
    expect(sources.get(RESUME)).toContain("return data");
  });

  it("lists as many symbols as it is told and says how many hold the text", async () => {
    const two = await trace("4711", { maxAnchors: 2, maxAnchorLines: 3 });
    expect(two.trace.focus.map((symbol) => symbol.id)).toEqual([SEND, RECV]);
    expect(two.anchor?.groups).toHaveLength(3);
    expect(two.anchor?.symbols).toBe(5 + NOTES);
    expect(two.anchor?.total).toBe(linesWithNumber());
  });

  it("starts a text that many symbols hold only from the symbols named after it", async () => {
    // Nine symbols hold the number. Told that this is many, the trace starts
    // from the two that are named after it and lists the others.
    const named = await trace("4711", { maxAnchorHolders: 5 + NOTES - 1 });
    expect(named.trace.found).toBe(true);
    expect(named.trace.focus.map((symbol) => symbol.id)).toEqual([SEND, RECV]);
    expect(named.anchor).toMatchObject({ pattern: NUMBER, symbols: 5 + NOTES, total: linesWithNumber() });
    expect(named.anchor?.groups).toHaveLength(5 + NOTES - 2);
    expect(named.trace.symbols.map((symbol) => symbol.id)).toContain(RESUME);
    // One more is not many.
    expect((await trace("4711", { maxAnchorHolders: 5 + NOTES })).trace.focus).toHaveLength(6);

    // No symbol is named after the two words that thirteen functions hold:
    // nothing says where to start, and the trace is a miss that lists lines.
    const common = await trace("common remark", { includeBody: true });
    expect(common.trace.found).toBe(false);
    expect(common.trace.focus).toEqual([]);
    expect(common.trace.symbols).toEqual([]);
    expect(common.trace.edges).toEqual([]);
    expect(common.sourceContexts).toEqual([]);
    expect(common.anchor).toMatchObject({ pattern: "common remark", total: REMARKS, symbols: REMARKS });
    // Twelve lines are listed by default, one for a symbol.
    expect(common.anchor?.groups).toHaveLength(12);
    expect(new Set(common.anchor?.groups.map((group) => group.symbolId)).size).toBe(12);
    expect(common.anchor?.groups[0]?.hits).toEqual([{ line: 3, text: "return 0 -- common remark" }]);

    // Told that thirteen are not many, it starts from the first six.
    const few = await trace("common remark", { maxAnchorHolders: REMARKS });
    expect(few.trace.found).toBe(true);
    expect(few.trace.focus).toHaveLength(6);
    expect(few.anchor?.groups).toHaveLength(REMARKS - 6);
  });

  it("shows a symbol around the line that holds the text", async () => {
    const result = await trace("Rare label", {
      includeBody: true,
      focusLines: 40,
      neighborLines: 12,
      maxSourceCharacters: 20_000,
    });
    expect(result.anchor).toMatchObject({ pattern: "Rare label", total: 1, symbols: 1, groups: [] });
    expect(result.trace.focus.map((symbol) => symbol.qualifiedName)).toEqual(["Swap.Long"]);
    const context = result.sourceContexts[0]?.context;
    // The function is longer than a neighbor may be: its line is in the middle.
    expect(context?.text).toContain('Log("Rare label")');
    expect((context?.endLine ?? 0) - (context?.startLine ?? 0) + 1).toBe(12);
    expect(context?.truncated).toBe(true);

    // A symbol that is named after the text is shown as a focus is: whole.
    const named = await trace("4711", { includeBody: true, focusLines: 40, neighborLines: 1, maxSourceCharacters: 20_000 });
    const sender = named.sourceContexts.find((source) => source.symbolId === SEND)?.context;
    expect(sender).toMatchObject({ startLine: 11, endLine: 13, truncated: false });
    // Another one gets the room of a neighbor.
    const waiting = named.sourceContexts.find((source) => source.symbolId === ON_RESUMED)?.context;
    expect(waiting).toMatchObject({ startLine: 9, endLine: 9, truncated: true });
  });

  it("escapes the text in the pattern it reports and finds text with a space", async () => {
    const result = await trace("Swapped sides");
    expect(result.anchor?.pattern).toBe("Swapped sides");
    expect(result.trace.focus.map((symbol) => symbol.qualifiedName)).toEqual(["Swap.OnClick"]);
    // The callee of the click handler is reached.
    expect(result.trace.symbols.map((symbol) => symbol.qualifiedName)).toContain("Swap.Lock");

    const listen = await trace('self["Recv_" .. id]');
    expect(listen.anchor?.pattern).toBe('self\\["Recv_" \\.\\. id\\]');
    expect(listen.trace.focus.map((symbol) => symbol.qualifiedName)).toEqual(["Proxy.Bind"]);
    // The pattern is one a search accepts and finds the same lines with.
    const again = await grepStructure(root, listen.anchor?.pattern ?? "", { fixed: false });
    expect(again.totalHits).toBe(1);
    expect((await grepStructure(root, NUMBER, { fixed: false })).totalHits).toBe(linesWithNumber());
  });

  it("answers a name as before and searches no text for it", async () => {
    const named = await trace("Proxy:Recv_4711");
    expect(named.anchor).toBeNull();
    expect(named.trace.focus.map((symbol) => symbol.id)).toEqual([RECV]);
  });

  it("is a miss with suggestions when no line holds the text", async () => {
    // The digits go on in every line that holds this, so it is another number.
    const result = await trace("Recv_471");
    expect(result.trace.found).toBe(false);
    expect(result.anchor).toBeNull();
    expect(result.trace.suggestions.map((item) => item.symbol.id)).toEqual([RECV]);
    expect(result.trace.symbols).toEqual([]);
  });

  it("does not search when it is told not to, in a large repository, or for an id", async () => {
    expect((await trace("4711", { maxAnchors: 0 })).trace.found).toBe(false);
    expect((await trace("4711", { maxMentionFiles: 2 })).trace.found).toBe(false);
    expect((await trace("4711", { maxMentionFiles: Object.keys(FILES).length })).trace.found).toBe(true);
    // An id that matches no symbol is a miss even where a line holds its text.
    const id = await trace("lua/net/Proxy.lua#method:Proxy.Missing");
    expect(id.trace.found).toBe(false);
    expect(id.anchor).toBeNull();
  });

  it("takes the levels it is given and is not followed past them", async () => {
    const result = await trace("4711", { followChain: true, maxAnchors: 2 });
    expect(result.trace.found).toBe(true);
    expect(result.trace.depth).toBe(1);
    expect(result.trace.symbols.map((symbol) => symbol.id)).toContain(RESUME);
  });
});

describe("the count of the symbols a search finds", () => {
  it("counts every symbol that holds a hit, returned or not", async () => {
    const all = await grepStructure(root, "4711");
    expect(all.totalGroups).toBe(all.groups.length);
    const few = await grepStructure(root, "4711", { limit: 3 });
    expect(few.groups.length).toBeLessThan(few.totalGroups);
    expect(few.totalGroups).toBe(all.totalGroups);
  });
});

describe("MCP and CLI output for a query that names no symbol", () => {
  async function connect(options: McpServerOptions = {}): Promise<Client> {
    const server = createSemanticTrellisMcpServer(root, options);
    const client = new Client({ name: "semantic-trellis-trace-from-text-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  interface Answer {
    trace: {
      found: boolean;
      symbols: unknown[];
      fromText?: unknown;
      anchor?: unknown;
      suggestions: Array<{ id: string }>;
    };
  }

  it("stays a miss over MCP, where a trace does not start from a text", async () => {
    for (const mode of ["full", "query"] as const) {
      const client = await connect({ mode });
      const result = await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "4711" } });
      expect(result.isError).not.toBe(true);
      const content = result.content as Array<{ type: string; text: string }>;
      const answer = JSON.parse(content[0]?.text ?? "{}") as Answer;
      expect(answer.trace).toMatchObject({ found: false, symbols: [] });
      expect(answer.trace.fromText).toBeUndefined();
      expect(answer.trace.anchor).toBeUndefined();
      // A miss still suggests the symbols that are named like the query.
      expect(answer.trace.suggestions.map((item) => item.id).sort()).toEqual([RECV, SEND].sort());

      const tool = (await client.listTools()).tools.find((item) => item.name === "semantic_trellis_trace");
      expect(tool?.description).not.toContain("text");
    }
  });

  it("prints where the trace started", async () => {
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };

    expect(await runCli(["trace", "4711", root, "--direction", "both"], io)).toBe(0);
    expect(lines).toContain(
      `No symbol carries that name. Started from 6 of the ${5 + NOTES} symbols whose source holds it: ` +
        `${linesWithNumber()} lines match ${NUMBER}.`,
    );
    expect(lines).toContain("  method Proxy.Send_4711 · lua/net/Proxy.lua:L11");
    expect(lines.some((line) => line.startsWith("  also lua/misc/Notes.lua#method:Notes.Step"))).toBe(true);
    expect(lines).toContain(`${RECV} -invoke-> ${RESUME} · L9`);

    lines.length = 0;
    expect(await runCli(["trace", "common remark", root], io)).toBe(0);
    expect(lines).toContain(
      `No symbol carries that name. ${REMARKS} symbols hold it in their source and none is named after it, ` +
        `too many to start from: ${REMARKS} lines match common remark.`,
    );
    expect(lines).toContain("  lua/misc/Remarks.lua#method:Remarks.Part0 L3: return 0 -- common remark");
    expect(lines.some((line) => line.startsWith("  also "))).toBe(false);

    lines.length = 0;
    expect(await runCli(["trace", "4711", root, "--json"], io)).toBe(0);
    const json = JSON.parse(lines.join("\n")) as { anchor: { pattern: string } | null };
    expect(json.anchor?.pattern).toBe(NUMBER);
  });
});
