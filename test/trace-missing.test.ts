import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentTrace,
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
  type TraceMentions,
  type TraceSourceOptions,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { structuralTraceOutputSchema } from "../src/mcp/schemas.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

/** `LampKeeper` and `lanterns` are used and declared nowhere: their files are gone. */
const FILES: Record<string, string> = {
  "lua/hall.lua": [
    "HallView = {}",
    "function HallView:Build()",
    "  -- The LampKeeper is made here.",
    "  self.keeper = LampKeeper.Create(self)",
    "  self.keeper:Open()",
    "  self.keeper:DimSlowly(3)",
    "end",
    "function HallView:Open() end",
  ].join("\n"),
  "lua/notes.lua": "-- LampKeeper: see the hall.\nlocal text = \"LampKeeper\"\n",
  "lua/porch.lua": "PorchView = {}\nfunction PorchView:Open()\n  self:Open() -- as LampKeeper does\nend\n",
  "cs/Porch.cs": "public class Porch\n{\n    private LampKeeper keeper;\n}\n",
  "docs/lamps.md": "# Lamps\n\nLampKeeper lights them.\n",
  "src/porch.ts": "import { light } from \"./lanterns.js\";\nexport const lanterns = 1;\nexport function porch(): void { light(lanterns); }\n",
  "src/room.erl": "-module(room).\n-export([enter/1]).\nenter(Id) -> lamp_srv:light(Id, 1).\n",
  // `Tick` is declared once and named on more lines than tell anything.
  "lua/clock.lua": `Clock = {}\nfunction Clock:Tick() end\n${"Clock:Tick()\n".repeat(41)}`,
};

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-trace-missing-"));
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
  await initializeProject(root);
  await buildStructuralIndex(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const miss = async (
  query: string,
  options: TraceSourceOptions = {},
  direction: "incoming" | "outgoing" | "both" = "both",
  depth = 1,
) => traceProjectStructure(root, query, direction, depth, false, { maxAnchors: 0, ...options });

const mentionsOf = async (query: string, options: TraceSourceOptions = {}): Promise<TraceMentions | undefined> => {
  const result = await miss(query, options);
  expect(result.trace).toMatchObject({ found: false, focus: [], symbols: [], edges: [] });
  expect(result.missing?.map((name) => name.query) ?? [query]).toEqual([query]);
  return result.missing?.[0]?.mentions;
};

const linesIn = (mentions: TraceMentions | undefined): string[] =>
  mentions?.groups.flatMap((group) => group.hits.map((hit) => `${group.path}:${hit.line}`)) ?? [];

describe("a trace of a name that no symbol carries", () => {
  it("lists the lines that still write it, code before comments and documents", async () => {
    const mentions = await mentionsOf("LampKeeper");
    expect(mentions).toMatchObject({ pattern: "\\bLampKeeper\\b", total: 7 });
    expect(mentions).not.toHaveProperty("narrower");
    expect(linesIn(mentions).slice(0, 4).sort()).toEqual([
      "cs/Porch.cs:3", "lua/hall.lua:3", "lua/hall.lua:4", "lua/notes.lua:2",
    ]);
    const build = mentions?.groups.find((group) => group.symbolId === "lua/hall.lua#method:HallView.Build");
    expect(build?.hits[0]).toEqual({ line: 4, text: "self.keeper = LampKeeper.Create(self)" });
    expect(linesIn(mentions).slice(4).sort()).toEqual(["docs/lamps.md:3", "lua/notes.lua:1", "lua/porch.lua:3"]);

    // With less room the comments are what is left out, and the total says so.
    const fewer = await mentionsOf("LampKeeper", { maxMentions: 2 });
    expect(fewer?.total).toBe(7);
    expect(fewer?.groups.map((group) => group.hits[0]?.text).join("\n")).not.toContain("--");
  });

  it("asks for a member behind its owner first, and then for what nothing declares", async () => {
    expect(await mentionsOf("LampKeeper:Create")).toEqual({
      pattern: "\\bLampKeeper[.:]Create\\b",
      total: 1,
      groups: [{
        symbolId: "lua/hall.lua#method:HallView.Build",
        path: "lua/hall.lua",
        totalHits: 1,
        hits: [{ line: 4, text: "self.keeper = LampKeeper.Create(self)" }],
      }],
    });
    // It is called through a value; no other class declares it.
    const slowly = await mentionsOf("LampKeeper.DimSlowly");
    expect(slowly).toMatchObject({
      pattern: "\\bDimSlowly\\b", narrower: { pattern: "\\bLampKeeper[.:]DimSlowly\\b", total: 0 },
    });
    expect(linesIn(slowly)).toEqual(["lua/hall.lua:6"]);
    // Every view has an `Open`; the class is what is gone.
    const open = await mentionsOf("LampKeeper.Open");
    expect(open).toMatchObject({ pattern: "\\bLampKeeper\\b", total: 7, narrower: { total: 0 } });
    // Both are declared, only not together. A common name is counted and not listed.
    expect(await mentionsOf("PorchView.Build")).toMatchObject({ pattern: "\\bBuild\\b", total: 1 });
    expect(await mentionsOf("PorchView.Tick")).toEqual({
      pattern: "\\bPorchView[.:]Tick\\b", total: 0, groups: [], broader: { pattern: "\\bTick\\b", total: 42 },
    });
    // No line writes any of it: a search would find nothing either.
    expect(await mentionsOf("NoLamp.NoLight")).toEqual({ pattern: "\\bNoLamp[.:]NoLight\\b", total: 0, groups: [] });
  });

  it("takes an id, a path, and an Erlang name for what they name", async () => {
    for (const query of [
      "lua/lamp_keeper/LampKeeper.lua",
      "lua\\lamp_keeper\\LampKeeper.lua",
      "lua/lamp_keeper/LampKeeper.lua#file",
      "lua/lamp_keeper/LampKeeper.lua#class:LampKeeper",
    ]) expect((await mentionsOf(query))?.total, query).toBe(7);
    expect((await mentionsOf("lua/LampKeeper.lua#method:LampKeeper.Create~2"))?.total).toBe(1);
    expect(linesIn(await mentionsOf("lamp_srv:light/2"))).toEqual(["src/room.erl:3"]);
    // A plain word is a variable as often as a file, so the import is asked for.
    const imported = await mentionsOf("src/lanterns.ts");
    expect(imported?.total).toBe(1);
    expect(linesIn(imported)).toEqual(["src/porch.ts:1"]);
  });

  it("does not search for a text or a number, nor where no callers were asked for", async () => {
    for (const query of ["lights them", "4711", "[LampKeeper]", "LampKeeper.Create(self)"]) {
      expect(await mentionsOf(query), query).toBeUndefined();
    }
    expect((await miss("LampKeeper", {}, "outgoing")).missing).toBeUndefined();
    expect((await miss("LampKeeper", {}, "both", 0)).missing).toBeUndefined();
    expect((await miss("LampKeeper", { maxMentionFiles: 2 })).missing).toBeUndefined();
    // Where a trace may start from a text, it starts from the lines instead of listing them.
    const started = await miss("LampKeeper", { maxAnchors: 6 });
    expect(started.trace.found).toBe(true);
    expect(started.missing).toBeUndefined();
    // A symbol that exists is no missing name.
    expect((await miss("HallView")).missing).toBeUndefined();
  });

  it("answers for each missing name of a group", async () => {
    const result = await miss("Clock.Tick", { also: ["LampKeeper", "NoLamp", "adds one"] });
    expect(result.trace.found).toBe(true);
    expect(result.missing?.map(({ query, mentions }) => [query, mentions.total])).toEqual([["LampKeeper", 7], ["NoLamp", 0]]);
    const compact = await agentTrace(root, "Clock.Tick", { also: ["LampKeeper"] });
    expect(compact.trace).not.toHaveProperty("mentions");
    expect(compact.trace.queries).toEqual([
      { query: "Clock.Tick", focus: [0] },
      { query: "LampKeeper", focus: [], mentions: expect.objectContaining({ total: 7 }) },
    ]);
    expect(structuralTraceOutputSchema.parse(compact)).toEqual(compact);
  });

  it("gives agents the lines as mentions, and people as text", async () => {
    const run = async (...args: string[]): Promise<string> => {
      const out: string[] = [];
      expect(await runCli(args, { out: (line) => out.push(line), error: (line) => out.push(line) })).toBe(0);
      return out.join("\n");
    };
    const agent = JSON.parse(await run("trace", "LampKeeper", root, "--agent"));
    expect(agent.trace).toMatchObject({
      found: false, symbols: [], mentions: { pattern: "\\bLampKeeper\\b", total: 7 },
    });
    expect(agent.trace.mentions.groups).toContainEqual({
      symbol: "cs/Porch.cs#field:Porch.keeper",
      hits: [{ line: 3, text: "private LampKeeper keeper;" }],
    });
    expect(structuralTraceOutputSchema.parse(agent)).toEqual(agent);

    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-trace-missing-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: "semantic_trellis_trace", arguments: { query: "LampKeeper" } });
      expect(result.structuredContent).toMatchObject({ trace: agent.trace });
    } finally {
      await client.close();
    }

    // An id is no text to start from, so people get the lines too.
    const text = await run("trace", "lua/LampKeeper.lua#method:LampKeeper.Create", root);
    expect(text).toContain("No symbol carries that name. Lines that match \\bLampKeeper[.:]Create\\b: 1.");
    expect(text).toContain("  lua/hall.lua:L4 · self.keeper = LampKeeper.Create(self)");
  });

  it("leaves out a file that changed since it was indexed, and names it", async () => {
    await writeFile(join(root, "lua/notes.lua"), "-- Nothing is left here.\n", "utf8");
    try {
      const result = await miss("LampKeeper", { repairStale: false });
      expect(result.missing?.[0]?.mentions.total).toBe(5);
      expect(result.staleFiles).toEqual(["lua/notes.lua"]);
      expect((await miss("LampKeeper")).missing?.[0]?.mentions.total).toBe(5);
    } finally {
      await writeFile(join(root, "lua/notes.lua"), FILES["lua/notes.lua"] ?? "", "utf8");
    }
  });
});
