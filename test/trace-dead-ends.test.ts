import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
  withStructuralIndex,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";
import { createMemoryIndexReader } from "../src/structural/memory-index.js";
import { declaredMembers, resolveSymbolQuery } from "../src/structural/queries.js";

const STEPS = 45;

/**
 * A Lua view that only a table of class names mentions, a Lua method that is
 * handed over by its name in a string, a C# class whose properties are only
 * read, a field with a common name, and a partial class in two files.
 */
const FILES: Record<string, string[]> = {
  "lua/view/HintView.lua": [
    "HintView = {}",
    "HintView.DELAY = 2",
    "",
    "function HintView:Start()",
    "  self:Stop()",
    "end",
    "",
    "function HintView:Stop()",
    "  self.delay = HintView.DELAY",
    "end",
    "",
    "return HintView",
  ],
  "lua/view/Panel.lua": [
    "Panel = {}",
    "Panel.Views = {",
    '  { name = "HintView", file = "view/HintView" },',
    "}",
    "",
    "function Panel:Open()",
    "  -- HintView is created from the table above.",
    "  return Panel.Views",
    "end",
  ],
  // A table that a call creates, as a class library does, is a variable.
  "lua/view/TipView.lua": [
    'TipView = Class("TipView")',
    "function TipView:Show() end",
  ],
  "lua/net/Proxy.lua": [
    "Proxy = {}",
    "function Proxy:Bind(network, id)",
    '  network:Listen(id, self:Callback("_Receive"))',
    "end",
    "function Proxy:_Receive(id) end",
  ],
  "Assets/Scripts/Recorder.cs": [
    "namespace Game.Media {",
    "  public static class Recorder {",
    "    public static bool IsReady { get { return true; } }",
    "    public static int State { get; private set; }",
    "  }",
    "}",
  ],
  "Assets/Scripts/Api.cs": [
    "namespace Game.Host {",
    "  public class Api {",
    "    public int Handle() {",
    "      // Recorder and Recorder again are one line.",
    "      // Recorder answers with a number.",
    "      if (!Game.Media.Recorder.IsReady) return 0;",
    "      return 10 + Game.Media.Recorder.State;",
    "    }",
    "  }",
    "}",
  ],
  "Assets/Scripts/Machine.cs": [
    "namespace Game.Host {",
    "  public class Machine {",
    "    public int State;",
    ...Array.from({ length: STEPS }, (_, index) => `    public int Step${index}() { return State + ${index}; }`),
    "  }",
    "}",
  ],
  // `Zebra` sorts before `apple` as plain text and after it by locale.
  "Assets/Scripts/Zebra.cs": [
    "namespace Game.Host {",
    "  public partial class Wallet {",
    "    public int Coins;",
    "    public void Spend() {}",
    "  }",
    "}",
  ],
  "Assets/Scripts/apple.cs": [
    "namespace Game.Host {",
    "  public partial class Wallet {",
    "    public int Gems;",
    "    public void Earn() {}",
    "  }",
    "}",
  ],
};

const HINT_VIEW = "lua/view/HintView.lua";
const PANEL = "lua/view/Panel.lua";
const HANDLE = "Assets/Scripts/Api.cs#method:Game.Host.Api.Handle";
const MACHINE = "Assets/Scripts/Machine.cs";

let root: string;
const clients: Client[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-trace-dead-ends-"));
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

function lineOf(path: string, text: string): number {
  const line = (FILES[path] ?? []).findIndex((value) => value.includes(text));
  expect(line, text).toBeGreaterThanOrEqual(0);
  return line + 1;
}

describe("members of a traced class or table", () => {
  it("lists the members of a Lua table, which lie outside its declaration", async () => {
    const result = await trace("HintView", { includeBody: true });

    expect(result.trace.edges).toEqual([]);
    // The declaration is one line and its source is returned whole.
    expect(result.sourceContexts[0]?.context).toMatchObject({ startLine: 1, endLine: 1, truncated: false });
    expect(result.members).toHaveLength(1);
    const [group] = result.members;
    expect(group?.of).toBe("HintView");
    expect(group?.omitted).toBe(0);
    const names = group?.members.map((member) => `${member.kind} ${member.qualifiedName}`) ?? [];
    // Methods come before the rest, each part in file order.
    expect(names.slice(0, 2)).toEqual(["method HintView.Start", "method HintView.Stop"]);
    expect(names).toContain("field HintView.DELAY");
    expect(group?.members.every((member) => member.path === HINT_VIEW)).toBe(true);

    const created = await trace("TipView", { includeBody: true });
    // A table that a call makes and is given its own name is a class (ADR 0052).
    expect(created.trace.focus.map((symbol) => symbol.kind)).toEqual(["class"]);
    expect(created.members).toEqual([{
      of: "TipView",
      members: [expect.objectContaining({ id: "lua/view/TipView.lua#method:TipView.Show" })],
      omitted: 0,
    }]);
    // Its text was searched and only its own declarations name it.
    expect(created.mentions).toEqual({ pattern: "\\bTipView\\b", total: 0, groups: [] });
  });

  it("does not repeat the members that the returned source shows", async () => {
    // The class is six lines and all of it is returned.
    const shown = await trace("Recorder", { includeBody: true });
    expect(shown.sourceContexts[0]?.context.truncated).toBe(false);
    expect(shown.members).toEqual([]);

    const cut = await trace("Recorder", { includeBody: true, focusLines: 2 });
    expect(cut.sourceContexts[0]?.context.truncated).toBe(true);
    expect(cut.members[0]?.members.map((member) => member.qualifiedName)).toEqual([
      "Game.Media.Recorder.IsReady",
      "Game.Media.Recorder.State",
    ]);

    const withoutSource = await trace("Recorder");
    expect(withoutSource.members[0]?.members).toHaveLength(2);
  });

  it("lists up to the limit and says how many it left out", async () => {
    const result = await trace("Machine", { maxMembers: 5 });
    const [group] = result.members;
    expect(group?.members).toHaveLength(5);
    expect(group?.omitted).toBe(STEPS + 1 - 5);
    // The field is declared first and listed after the methods.
    expect(group?.members.every((member) => member.kind === "method")).toBe(true);

    const none = await trace("Proxy:Bind");
    expect(none.members).toEqual([]);
  });

  it("reads the parts of a partial class as one, the same from memory and from the database", async () => {
    const index = (await buildStructuralIndex(root)).index;
    const memory = createMemoryIndexReader(index);
    const parts = resolveSymbolQuery(memory, "Wallet");
    expect(parts.map((symbol) => symbol.path).sort()).toEqual([
      "Assets/Scripts/Zebra.cs",
      "Assets/Scripts/apple.cs",
    ]);
    await withStructuralIndex(root, { repairStale: false }, (reader) => {
      for (const first of [[], ["method"], ["field", "method"]] as const) {
        for (const limit of [0, 1, 2, 3, 50]) {
          expect(reader.membersOf(parts, first, limit), `${first.join()} | ${limit}`)
            .toEqual(memory.membersOf(parts, first, limit));
        }
      }
      expect(reader.membersOf([], [], 5)).toEqual({ symbols: [], total: 0 });
      expect(declaredMembers(reader, parts, 3)).toEqual(declaredMembers(memory, parts, 3));
    });

    const all = memory.membersOf(parts, ["method"], 50);
    expect(all.total).toBe(4);
    expect(all.symbols.map((symbol) => symbol.name)).toEqual(["Earn", "Spend", "Gems", "Coins"]);
    // One member of several is taken from the file that sorts first as text.
    expect(memory.membersOf(parts, [], 1).symbols.map((symbol) => symbol.name)).toEqual(["Coins"]);
    // A method is not a member of the namespace, and a class is not one of itself.
    expect(declaredMembers(memory, resolveSymbolQuery(memory, "Wallet.Spend"), 5)).toEqual([]);
  });
});

describe("mentions of a traced symbol that nothing resolved calls", () => {
  it("lists the lines that name a class outside its own declarations, other files first", async () => {
    const result = await trace("HintView");
    const mentions = result.mentions;

    expect(mentions?.pattern).toBe("\\bHintView\\b");
    // The class name in a table, the comment, and the last line of its own file.
    // Its declaration and the bodies of its methods name it too and are left out.
    expect(mentions?.total).toBe(3);
    expect(mentions?.broader).toBeUndefined();
    const lines = mentions?.groups.flatMap((group) => group.hits.map((hit) => `${group.path}:${hit.line}`));
    expect(lines).toEqual([
      expect.stringMatching(new RegExp(`^${PANEL}:`)),
      expect.stringMatching(new RegExp(`^${PANEL}:`)),
      `${HINT_VIEW}:${lineOf(HINT_VIEW, "return HintView")}`,
    ]);
    expect(lines).toEqual(expect.arrayContaining([
      `${PANEL}:${lineOf(PANEL, 'name = "HintView"')}`,
      `${PANEL}:${lineOf(PANEL, "-- HintView is created")}`,
    ]));
    expect(mentions?.groups.flatMap((group) => group.hits).map((hit) => hit.text))
      .toContain('{ name = "HintView", file = "view/HintView" },');
  });

  it("finds a method that is handed over by its name in a string", async () => {
    const result = await trace("Proxy:_Receive");

    expect(result.trace.found).toBe(true);
    expect(result.trace.edges).toEqual([]);
    expect(result.mentions).toEqual({
      pattern: "\\b_Receive\\b",
      total: 1,
      groups: [{
        symbolId: "lua/net/Proxy.lua#method:Proxy.Bind",
        path: "lua/net/Proxy.lua",
        totalHits: 1,
        hits: [{ line: 3, text: 'network:Listen(id, self:Callback("_Receive"))' }],
      }],
    });
  });

  it("finds the reads of a property and counts a line once", async () => {
    const property = await trace("Recorder.IsReady");
    expect(property.mentions).toMatchObject({
      pattern: "\\bIsReady\\b",
      total: 1,
      groups: [{ symbolId: HANDLE, hits: [{ line: 6 }] }],
    });

    // Four lines of one method name the class; one of them names it twice.
    const type = await trace("Recorder");
    expect(type.mentions?.total).toBe(4);
    expect(type.mentions?.groups).toHaveLength(1);
    expect(type.mentions?.groups[0]).toMatchObject({ symbolId: HANDLE, totalHits: 4 });
    // One symbol does not use up the list.
    expect(type.mentions?.groups[0]?.hits.map((hit) => hit.line)).toEqual([4, 5, 6]);
  });

  it("asks for a common name behind its class and says how common the name is", async () => {
    const result = await trace("Recorder.State");

    expect(result.mentions).toMatchObject({
      pattern: "\\bRecorder[.:]State\\b",
      total: 1,
      groups: [{ symbolId: HANDLE, hits: [{ line: 7, text: "return 10 + Game.Media.Recorder.State;" }] }],
      // The field, the methods that read it, and the line listed above.
      broader: { pattern: "\\bState\\b", total: STEPS + 2 },
    });
  });

  it("lists a common name only in its own file when no line writes it behind its class", async () => {
    const result = await trace("Machine.State");
    const mentions = result.mentions;

    // The methods that read it, the property of the same name, and the line in `Handle`.
    expect(mentions?.pattern).toBe("\\bState\\b");
    expect(mentions?.total).toBe(STEPS + 2);
    expect(mentions?.broader).toBeUndefined();
    const listed = mentions?.groups.flatMap((group) => group.hits) ?? [];
    expect(listed).toHaveLength(12);
    expect(mentions?.groups.every((group) => group.path === MACHINE)).toBe(true);
    // Its own declaration is not a mention of it.
    expect(listed.map((hit) => hit.line)).not.toContain(lineOf(MACHINE, "public int State;"));

    // The two lines of other files mean another `State` and stay out of the
    // list however long it may be; the total counts them.
    const all = await trace("Machine.State", { maxMentions: 200 });
    expect(all.mentions?.groups.flatMap((group) => group.hits)).toHaveLength(STEPS);
    expect(all.mentions?.groups.every((group) => group.path === MACHINE)).toBe(true);
    expect(all.mentions?.total).toBe(STEPS + 2);

    const fewer = await trace("Machine.State", { maxMentions: 2 });
    expect(fewer.mentions?.groups.flatMap((group) => group.hits)).toHaveLength(2);
    expect(fewer.mentions?.total).toBe(STEPS + 2);
  });

  it("lists a name that is on few lines wherever it is written", async () => {
    // `IsReady` is on one line, in another file than its declaration.
    const result = await trace("Recorder.IsReady");
    expect(result.mentions?.groups.map((group) => group.path)).toEqual(["Assets/Scripts/Api.cs"]);
  });

  it("searches only when callers were asked for and none was found", async () => {
    // `Start` calls `Stop`.
    const called = await trace("HintView:Stop");
    expect(called.trace.edges.length).toBeGreaterThan(0);
    expect(called.mentions).toBeNull();
    // The callers are there even when the answer lists the focus alone.
    expect((await trace("HintView:Stop", { maxSymbols: 1 })).mentions).toBeNull();

    const callees = await traceProjectStructure(root, "Proxy:_Receive", "outgoing", 1, false, { repairStale: true });
    expect(callees.mentions).toBeNull();
    const alone = await traceProjectStructure(root, "Proxy:_Receive", "both", 0, false, { repairStale: true });
    expect(alone.mentions).toBeNull();
    const missing = await trace("Proxy:Missing");
    expect(missing.trace.found).toBe(false);
    expect(missing.mentions).toBeNull();
    expect(missing.members).toEqual([]);

    // A repository with more files than the limit is not searched.
    expect((await trace("Proxy:_Receive", { maxMentionFiles: 2 })).mentions).toBeNull();
    expect((await trace("Proxy:_Receive", { maxMentionFiles: Object.keys(FILES).length })).mentions)
      .not.toBeNull();
  });
});

describe("MCP and CLI output of a trace without callers", () => {
  async function connect(): Promise<Client> {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-trace-dead-ends-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  interface Answer {
    trace: {
      members?: Array<{ path: string; symbols: Array<{ kind: string; name: string; lines: number[]; signature?: string; id?: string }> }>;
      omittedMembers?: number;
      mentions?: {
        pattern: string;
        total: number;
        groups: Array<{ symbol: string; totalHits?: number; hits: Array<{ line: number; text: string }> }>;
        broader?: { pattern: string; total: number };
      };
    };
  }

  it("sends the members under the path of their file and the mentions under their symbol", async () => {
    const client = await connect();
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "semantic_trellis_trace");
    expect(tool?.description).toContain("`members`");
    expect(tool?.description).toContain("mention");

    const answer = await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "HintView" } });
    expect(answer.isError).not.toBe(true);
    const { trace: view } = answer.structuredContent as Answer;
    expect(view.members).toHaveLength(1);
    expect(view.members?.[0]?.path).toBe(HINT_VIEW);
    expect(view.members?.[0]?.symbols[0]).toEqual({
      kind: "method",
      name: "HintView.Start",
      lines: [4, 6],
      signature: expect.stringContaining("HintView:Start"),
    });
    expect(view.omittedMembers).toBeUndefined();
    expect(view.mentions?.total).toBe(3);
    expect(view.mentions?.groups[0]).toEqual({
      symbol: expect.stringMatching(new RegExp(`^${PANEL}#`)),
      hits: [expect.objectContaining({ line: expect.any(Number), text: expect.stringContaining("HintView") })],
    });

    // A symbol has more matching lines than are listed; a class has more members.
    const type = (await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "Recorder", includeBody: false } }))
      .structuredContent as Answer;
    expect(type.trace.mentions?.groups[0]).toMatchObject({ symbol: HANDLE, totalHits: 4 });
    const machine = (await client.callTool({
      name: "semantic_trellis_trace",
      arguments: { query: "Machine", includeBody: false },
    })).structuredContent as Answer;
    expect(machine.trace.members?.[0]?.symbols).toHaveLength(40);
    expect(machine.trace.omittedMembers).toBe(STEPS + 1 - 40);
    // With its source the whole class is returned, and its members are in it.
    const shown = (await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "Machine" } }))
      .structuredContent as Answer;
    expect(shown.trace).not.toHaveProperty("members");
    const common = (await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "Recorder.State" } }))
      .structuredContent as Answer;
    expect(common.trace.mentions?.broader).toEqual({ pattern: "\\bState\\b", total: STEPS + 2 });

    // A trace with callers carries neither.
    const called = (await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "HintView:Stop" } }))
      .structuredContent as Answer;
    expect(called.trace).not.toHaveProperty("members");
    expect(called.trace).not.toHaveProperty("mentions");
  });

  it("prints the members and the mentions", async () => {
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };

    expect(await runCli(["trace", "HintView", root, "--direction", "both"], io)).toBe(0);
    expect(lines).toContain("Members of HintView: 3.");
    expect(lines).toContain(`  method HintView.Start · ${HINT_VIEW}:L4-L6`);
    expect(lines).toContain("No resolved reference leads to it. Lines that match \\bHintView\\b: 3.");
    expect(lines).toContain(`  ${PANEL}:L3 · { name = "HintView", file = "view/HintView" },`);

    lines.length = 0;
    expect(await runCli(["trace", "Recorder.State", root], io)).toBe(0);
    expect(lines).toContain(
      "No resolved reference leads to it. Lines that match \\bRecorder[.:]State\\b: 1; " +
        `lines that match \\bState\\b: ${STEPS + 2}.`,
    );

    lines.length = 0;
    expect(await runCli(["trace", "Machine", root, "--json"], io)).toBe(0);
    const json = JSON.parse(lines.join("\n")) as { members: Array<{ of: string; omitted: number }>; mentions: unknown };
    expect(json.members[0]).toMatchObject({ of: "Game.Host.Machine", omitted: STEPS + 1 - 40 });
  });
});
