import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import { initializeProject, traceProjectStructure } from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type FileContribution,
  type StructuralIndex,
} from "../src/domain/structural.js";
import { compactTrace } from "../src/application/agent-views.js";
import { structuralTraceOutputSchema } from "../src/mcp/schemas.js";
import { callPathMembers, ownerUse, traceStructuralGraph } from "../src/structural/queries.js";
import { resolveStructuralGraph } from "../src/structural/resolver.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

const REMARKS = 45;

/**
 * `Runner` holds a `Session`, whose `Player` holds a `Bag` in `Pack`. `Run`
 * clears the bag through those members, `Twice` adds to it on two lines, and
 * `Late` sells from it behind a call, which no reference follows. Nothing
 * drops from the bag or counts it. Forty-five remarks name `Drop` and `Sell`,
 * so neither word says anything alone.
 */
const FILES: Record<string, string[]> = {
  "src/Session.cs": [
    "namespace Game {",
    "  public class Session {",
    "    public Player Player;",
    "  }",
    "  public class Player {",
    "    public Bag Pack { get; set; }",
    "  }",
    "}",
  ],
  "src/Bag.cs": [
    "namespace Game {",
    "  public class Bag {",
    "    public void Clear() { }",
    "    public void Add() { }",
    "    public void Drop() { }",
    "    public void Sell() { }",
    "    public void Count() { }",
    "  }",
    "}",
  ],
  "src/Runner.cs": [
    "namespace Game {",
    "  public class Runner {",
    "    private Session session;",
    "    void Run() {",
    "      session.Player.Pack.Clear();",
    "    }",
    "    void Twice() {",
    "      session.Player.Pack.Add();",
    "      session.Player.Pack.Add();",
    "    }",
    "    void Late() {",
    "      Open().Player.Pack.Sell();",
    "    }",
    "    Session Open() { return session; }",
    "  }",
    "}",
  ],
  "src/Remarks.cs": [
    "namespace Game {",
    "  public class Remarks {",
    ...Array.from({ length: REMARKS }, (_, index) => `    // Remark ${index}: Drop or Sell.`),
    "  }",
    "}",
  ],
};

/** The 1-based line of a file that holds the text. */
function lineOf(path: string, text: string): number {
  const line = (FILES[path] ?? []).findIndex((value) => value.includes(text));
  if (line < 0) throw new Error(`${path} does not hold ${text}`);
  return line + 1;
}

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-trace-evidence-"));
  temporaryRoots.push(root);
  for (const [path, lines] of Object.entries(FILES)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, `${lines.join("\n")}\n`, "utf8");
  }
  await initializeProject(root);
  return root;
}

const trace = (root: string, query: string) =>
  traceProjectStructure(root, query, "incoming", 1, false, { includeBody: true, repairStale: true });

const BAG = "src/Bag.cs#method:Game.Bag";
const PLAYER_FIELD = "src/Session.cs#field:Game.Session.Player";
const PACK = "src/Session.cs#property:Game.Player.Pack";

describe("a trace of a call made through members", () => {
  it("says the line of each reference and the members the call goes through", async () => {
    const root = await repository();
    const cleared = await trace(root, "Bag.Clear");

    expect(cleared.owner).toBeNull();
    expect(cleared.mentions).toBeNull();
    // In the order the call writes them. The receiver, `session`, is declared
    // in the file of the call and is not one of them.
    expect(cleared.through).toHaveLength(1);
    expect(cleared.through[0]).toMatchObject({ symbolId: `${BAG}.Clear`, omitted: 0 });
    expect(cleared.through[0]?.members.map((member) => member.id)).toEqual([PLAYER_FIELD, PACK]);

    const compact = compactTrace(cleared);
    expect(structuralTraceOutputSchema.parse(compact)).toEqual(compact);
    const run = lineOf("src/Runner.cs", "Pack.Clear()");
    expect(compact.trace.symbols[0]).toMatchObject({
      id: `${BAG}.Clear`,
      focus: true,
      referencedBy: { call: [`Game.Runner.Run:${run}`] },
      through: [
        { id: PLAYER_FIELD, lines: [3, 3], signature: "public Player Player;" },
        { id: PACK, lines: [6, 6], signature: expect.stringContaining("public Bag Pack") },
      ],
    });
    expect(compact.trace.symbols[0]).not.toHaveProperty("omittedThrough");
    expect(compact.trace).not.toHaveProperty("owner");
    // The caller is not reached through anything.
    expect(compact.trace.symbols[1]).not.toHaveProperty("through");

    // Two call sites in one symbol are one entry with both lines.
    const added = compactTrace(await trace(root, "Bag.Add"));
    const first = lineOf("src/Runner.cs", "Pack.Add()");
    expect(added.trace.symbols[0]?.referencedBy).toEqual({
      call: [`Game.Runner.Twice:${first},${first + 1}`],
    });
  });

  it("prints the line and the members", async () => {
    const root = await repository();
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };

    expect(await runCli(["trace", "Bag.Clear", root], io)).toBe(0);
    expect(lines).toContain(
      `src/Runner.cs#method:Game.Runner.Run -call-> ${BAG}.Clear · L${lineOf("src/Runner.cs", "Pack.Clear()")}`,
    );
    expect(lines).toContain(`Calls of ${BAG}.Clear are made through:`);
    expect(lines).toContain("  field Game.Session.Player · src/Session.cs:L3 · public Player Player;");
  });
});

describe("a trace of a method without resolved callers", () => {
  it("says how the type that declares it is held and which of its other methods are called", async () => {
    const root = await repository();
    const dropped = await trace(root, "Bag.Drop");

    expect(dropped.trace.edges).toEqual([]);
    // The word alone is in every remark. No line writes it behind the type
    // or behind the member that holds one, and the result says so.
    expect(dropped.mentions).toEqual({
      pattern: "\\bDrop\\b",
      total: REMARKS,
      groups: [],
      narrower: { pattern: "\\b(?:Bag|Pack)\\??[.:]Drop\\b", total: 0 },
    });
    const owner = dropped.owner;
    expect(owner?.of).toBe("Game.Bag");
    // One line names the type outside its declaration: the member that holds it.
    expect(owner?.mentions).toMatchObject({ pattern: "\\bBag\\b", total: 1 });
    expect(owner?.mentions?.groups).toEqual([{
      symbolId: PACK,
      path: "src/Session.cs",
      totalHits: 1,
      hits: [{ line: 6, text: "public Bag Pack { get; set; }" }],
    }]);
    // The most referenced first, each with one place and its line of text.
    expect(owner?.referenced.map((use) => [use.member.name, use.total, use.symbolId, use.line, use.text])).toEqual([
      ["Add", 2, "src/Runner.cs#method:Game.Runner.Twice", lineOf("src/Runner.cs", "Pack.Add()"), "session.Player.Pack.Add();"],
      ["Clear", 1, "src/Runner.cs#method:Game.Runner.Run", lineOf("src/Runner.cs", "Pack.Clear()"), "session.Player.Pack.Clear();"],
    ]);
    expect(owner?.omittedReferenced).toBe(0);
    // The focus is not one of its own siblings.
    expect(owner?.unreferenced.map((member) => member.name)).toEqual(["Sell", "Count"]);
    expect(owner?.omittedUnreferenced).toBe(0);

    const compact = compactTrace(dropped);
    expect(structuralTraceOutputSchema.parse(compact)).toEqual(compact);
    expect(compact.trace.mentions?.narrower).toEqual({ pattern: "\\b(?:Bag|Pack)\\??[.:]Drop\\b", total: 0 });
    expect(compact.trace.owner).toEqual({
      of: "Game.Bag",
      mentions: {
        pattern: "\\bBag\\b",
        total: 1,
        groups: [{ symbol: PACK, hits: [{ line: 6, text: "public Bag Pack { get; set; }" }] }],
      },
      referenced: [
        {
          member: "Add",
          references: 2,
          by: "src/Runner.cs#method:Game.Runner.Twice",
          line: lineOf("src/Runner.cs", "Pack.Add()"),
          text: "session.Player.Pack.Add();",
        },
        {
          member: "Clear",
          by: "src/Runner.cs#method:Game.Runner.Run",
          line: lineOf("src/Runner.cs", "Pack.Clear()"),
          text: "session.Player.Pack.Clear();",
        },
      ],
      unreferenced: ["Sell", "Count"],
    });
  });

  it("keeps the uses of the owner in a file that changed, without their text", async () => {
    const root = await repository();
    await trace(root, "Bag.Drop");
    const moved = `// A line above the others.\n${(FILES["src/Runner.cs"] ?? []).join("\n")}\n`;
    await writeFile(join(root, "src", "Runner.cs"), moved, "utf8");
    const dropped = await traceProjectStructure(root, "Bag.Drop", "incoming", 1, false, {
      includeBody: true,
      repairStale: false,
    });

    // The lines are those of the index. What is on them now says nothing.
    expect(dropped.owner?.referenced.map((use) => [use.member.name, use.total, use.line, use.text])).toEqual([
      ["Add", 2, lineOf("src/Runner.cs", "Pack.Add()"), null],
      ["Clear", 1, lineOf("src/Runner.cs", "Pack.Clear()"), null],
    ]);
    expect(dropped.owner?.mentions?.groups.map((group) => group.path)).toEqual(["src/Session.cs"]);
    expect(dropped.staleFiles).toEqual(["src/Runner.cs"]);
    const compact = compactTrace(dropped);
    expect(structuralTraceOutputSchema.parse(compact)).toEqual(compact);
  });

  it("lists a line that writes the name behind a member that holds the type", async () => {
    const root = await repository();
    const sold = await trace(root, "Bag.Sell");

    // The call starts at what another call returns, so no reference follows
    // it. Its text is still the method behind the member.
    expect(sold.trace.edges).toEqual([]);
    expect(sold.mentions).toMatchObject({
      pattern: "\\b(?:Bag|Pack)\\??[.:]Sell\\b",
      total: 1,
      broader: { pattern: "\\bSell\\b", total: REMARKS + 1 },
    });
    expect(sold.mentions).not.toHaveProperty("narrower");
    expect(sold.mentions?.groups).toEqual([{
      symbolId: "src/Runner.cs#method:Game.Runner.Late",
      path: "src/Runner.cs",
      totalHits: 1,
      hits: [{ line: lineOf("src/Runner.cs", "Pack.Sell()"), text: "Open().Player.Pack.Sell();" }],
    }]);
    // The line is the answer; the owner is not asked.
    expect(sold.owner).toBeNull();
  });

  it("answers a rare name with the lines that name it alone", async () => {
    const root = await repository();
    // Nothing but its declaration names `Count`: no line is left to doubt.
    const counted = await trace(root, "Bag.Count");
    expect(counted.trace.edges).toEqual([]);
    expect(counted.mentions).toEqual({ pattern: "\\bCount\\b", total: 0, groups: [] });
    expect(counted.owner).toBeNull();
  });

  it("prints what was searched and how the owner is used", async () => {
    const root = await repository();
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };

    expect(await runCli(["trace", "Bag.Drop", root], io)).toBe(0);
    expect(lines).toContain("No line matches \\b(?:Bag|Pack)\\??[.:]Drop\\b.");
    expect(lines).toContain("Lines that name Game.Bag: 1.");
    expect(lines).toContain("  src/Session.cs:L6 · public Bag Pack { get; set; }");
    expect(lines).toContain(
      "Other functions and methods of Game.Bag: 2 with a resolved reference, 2 without.",
    );
    expect(lines).toContain(
      `  Add · 2 · src/Runner.cs:L${lineOf("src/Runner.cs", "Pack.Add()")} · session.Player.Pack.Add();`,
    );
    expect(lines).toContain("  Count · 0");
  });

  it("leaves a method with callers, and anything that is not a function or method, without it", async () => {
    const root = await repository();
    // A class is answered by its members and the lines that name it.
    const bag = await trace(root, "Game.Bag");
    expect(bag.owner).toBeNull();
    expect(bag.mentions?.total).toBe(1);
    // A caller was not asked for: nothing says that none exists.
    const down = await traceProjectStructure(root, "Bag.Drop", "outgoing", 1, false, { repairStale: true });
    expect(down.owner).toBeNull();
  });
});

const csharp = new CSharpLanguageAdapter();
const lua = new LuaLanguageAdapter();

function indexOf(contributions: FileContribution[]): StructuralIndex {
  const byPath = Object.fromEntries(contributions.map((contribution) => [contribution.path, contribution]));
  const resolved = resolveStructuralGraph(byPath);
  return {
    schemaVersion: STRUCTURAL_SCHEMA_VERSION,
    discoveryMode: "git",
    repositoryRevision: "test",
    untrackedPaths: [],
    contributions: byPath,
    edges: resolved.edges,
    resolution: resolved.metrics,
  };
}

describe("the members on the path of a call, read from an index in memory", () => {
  it("are those on a way that ends at the method, where a name means two types", () => {
    // Two types are named `Slot`. Both have an `Item`, and only the type of
    // one of them declares `Clear`.
    const index = indexOf([
      csharp.extract({
        path: "src/Slots.cs",
        hash: "slots",
        source: [
          "namespace Left { public class Slot { public Crate Item; } }",
          "namespace Right { public class Slot { public Box Item; } }",
          "public class Crate { public void Clear() { } }",
          "public class Box { public void Open() { } }",
        ].join("\n"),
      }),
      // The file of the call does not declare `Spot`: another part of the
      // type does, so the call is written through it.
      csharp.extract({
        path: "src/Shelf.Fields.cs",
        hash: "fields",
        source: "public partial class Shelf { public Slot Spot; }\n",
      }),
      csharp.extract({
        path: "src/Shelf.cs",
        hash: "shelf",
        source: [
          "public partial class Shelf {",
          "  void Tidy() { Spot.Item.Clear(); }",
          "}",
        ].join("\n"),
      }),
    ]);
    const found = traceStructuralGraph(index, "Crate.Clear", "incoming", 1);
    expect(found.edges.map((edge) => [edge.from, edge.line])).toEqual([
      ["src/Shelf.cs#method:Shelf.Tidy", 2],
    ]);

    expect(callPathMembers(index, found, 6)).toEqual([{
      symbolId: "src/Slots.cs#method:Crate.Clear",
      members: [
        expect.objectContaining({ id: "src/Shelf.Fields.cs#field:Shelf.Spot" }),
        expect.objectContaining({ id: "src/Slots.cs#field:Left.Slot.Item" }),
      ],
      omitted: 0,
    }]);
    // Past the room, the rest is counted.
    expect(callPathMembers(index, found, 1)).toEqual([{
      symbolId: "src/Slots.cs#method:Crate.Clear",
      members: [expect.objectContaining({ id: "src/Shelf.Fields.cs#field:Shelf.Spot" })],
      omitted: 1,
    }]);
  });

  it("are none for a call that names its target directly", () => {
    const index = indexOf([
      csharp.extract({
        path: "src/Direct.cs",
        hash: "direct",
        source: [
          "public class Crate { public static void Reset() { } public void Clear() { } }",
          "public class User {",
          "  void Run(Crate crate) { Crate.Reset(); crate.Clear(); }",
          "}",
        ].join("\n"),
      }),
    ]);
    for (const query of ["Crate.Reset", "Crate.Clear"]) {
      const found = traceStructuralGraph(index, query, "incoming", 1);
      expect(found.edges).toHaveLength(1);
      expect(callPathMembers(index, found, 6)).toEqual([]);
    }
  });
});

describe("how the owner of a function is used, read from an index in memory", () => {
  it("counts the references to the other functions of a Lua table", () => {
    const index = indexOf([
      lua.extract({
        path: "lua/Bag.lua",
        hash: "bag",
        source: [
          "Bag = {}",
          "function Bag.Add(item) end",
          "function Bag.Drop(item) end",
          "function Bag.Count() return 0 end",
        ].join("\n"),
      }),
      lua.extract({
        path: "lua/Main.lua",
        hash: "main",
        source: [
          "function Start()",
          "  Bag.Add(1)",
          "  Bag.Add(2)",
          "end",
        ].join("\n"),
      }),
    ]);
    const dropped = traceStructuralGraph(index, "Bag.Drop", "incoming", 1);
    expect(dropped.edges).toEqual([]);
    const use = ownerUse(index, dropped.focus, 6, 16);
    expect(use?.owners.map((owner) => owner.qualifiedName)).toEqual(["Bag"]);
    expect(use?.referenced.map((item) => [item.member.name, item.total, item.from.name, item.edge.line])).toEqual([
      ["Add", 2, "Start", 2],
    ]);
    expect(use?.unreferenced.map((member) => member.name)).toEqual(["Count"]);
    // No adapter but the C# one records what a member holds.
    expect(use?.holders).toEqual([]);
    // Past the room, the rest is counted.
    const narrow = ownerUse(index, dropped.focus, 0, 0);
    expect(narrow).toMatchObject({ referenced: [], omittedReferenced: 1, unreferenced: [], omittedUnreferenced: 1 });
  });

  it("is not read for a symbol that no class or table declares", () => {
    const index = indexOf([
      lua.extract({ path: "lua/Free.lua", hash: "free", source: "function Free() end\n" }),
    ]);
    const free = traceStructuralGraph(index, "Free", "incoming", 1);
    expect(free.focus).toHaveLength(1);
    expect(ownerUse(index, free.focus, 6, 16)).toBeNull();
  });
});
