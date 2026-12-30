import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeProjectImpact, buildStructuralIndex, initializeProject } from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { projectLayout } from "../src/infrastructure/layout.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

const roots: string[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "strellis-impact-"));
  roots.push(root);
  await initializeProject(root);
  await write(root, files);
  await buildStructuralIndex(root);
  return root;
}

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
}

const importers = Object.fromEntries(["a", "b", "c"].map((name) => [
  `src/${name}.ts`,
  `import { gone } from "./gone.js";\n\nexport function ${name}() { return gone(); }\n`,
]));

describe("impact gives no all-clear for what it did not examine", () => {
  it("asks to verify a path that is not on disk", async () => {
    const root = await project({ "src/alone.ts": "export const alone = 1;\n" });

    const mistyped = await analyzeProjectImpact(root, { files: ["src/alnoe.ts"] });
    expect(mistyped.reviewTier).toBe("verify");
    expect(mistyped.missingChangedFiles).toEqual(["src/alnoe.ts"]);
    expect(mistyped.indexedChangedFiles).toEqual([]);
    expect(mistyped.reasons).toEqual([
      "1 changed file(s) are not on disk (deleted, renamed, mistyped, or not checked out), " +
        "and no indexed reference names them: src/alnoe.ts. Code that uses them by another name is not found.",
    ]);

    const examined = await analyzeProjectImpact(root, { files: ["src/alone.ts"] });
    expect(examined.reviewTier).toBe("fast");
    expect(examined.missingChangedFiles).toEqual([]);
  });

  it("asks to verify a file that the index does not hold and says what keeps it out", async () => {
    const root = await project({
      "src/alone.ts": "export const alone = 1;\n",
      "config/settings.yaml": "port: 1\n",
      "src/battle.erl": "-module(battle).\n",
    });

    const unsupported = await analyzeProjectImpact(root, { files: ["src/alone.ts", "config/settings.yaml"] });
    expect(unsupported.reviewTier).toBe("verify");
    expect(unsupported.indexedChangedFiles).toEqual(["src/alone.ts"]);
    expect(unsupported.missingChangedFiles).toEqual([]);
    expect(unsupported.reasons).toEqual([
      "1 changed file(s) are not in the index, so what depends on them is not known: config/settings.yaml.",
    ]);

    const configFile = projectLayout(root).configFile;
    const config = JSON.parse(await readFile(configFile, "utf8")) as { source: { extensions: string[] } };
    config.source.extensions = config.source.extensions.filter((extension) => extension !== ".erl");
    await writeFile(configFile, JSON.stringify(config), "utf8");
    const unlisted = await analyzeProjectImpact(root, { files: ["src/battle.erl"] });
    expect(unlisted.reviewTier).toBe("verify");
    expect(unlisted.reasons.join(" ")).toContain("does not list .erl in source.extensions");
  });

  it("does not look at a path outside the repository", async () => {
    const root = await project({ "src/alone.ts": "export const alone = 1;\n" });
    const outside = `${root}-outside.txt`;
    roots.push(outside);
    await writeFile(outside, "present\n", "utf8");

    const result = await analyzeProjectImpact(root, { files: [`../${basename(outside)}`] });
    expect(result.reviewTier).toBe("verify");
    expect(result.missingChangedFiles).toEqual([`../${basename(outside)}`]);
  });

  it("asks to verify when the curated graph cannot be read", async () => {
    const root = await project({ "src/alone.ts": "export const alone = 1;\n" });
    await writeFile(projectLayout(root).graphFile, "{ not json", "utf8");

    const result = await analyzeProjectImpact(root, { files: ["src/alone.ts"] });
    expect(result.reviewTier).toBe("verify");
    expect(result.curatedContext).toBeNull();
    expect(result.reasons).toHaveLength(1);
    expect(result.reasons[0]).toMatch(/^The curated graph could not be read, so locked nodes and invariants were not checked: /);
  });

  it("asks to verify a file that the parser could not read whole", async () => {
    const root = await project({ "src/broken.ts": "export function broken( {\n  return 1;\n" });

    const result = await analyzeProjectImpact(root, { files: ["src/broken.ts"] });
    expect(result.reviewTier).toBe("verify");
    expect(result.reasons.join(" ")).toContain("syntax the parser could not read");
  });

  it("asks to verify a file that changed after the index was built", async () => {
    const root = await project({ "lua/panel.lua": "local M = {}\nfunction M.Open() end\nreturn M\n" });
    await write(root, {
      "lua/panel.lua": "local M = {}\nxlua.hotfix(CS.Game.Bag, 'Open', function(self) end)\nreturn M\n",
    });

    const stored = await analyzeProjectImpact(root, { files: ["lua/panel.lua"], repairStale: false });
    expect(stored.staleChangedFiles).toEqual(["lua/panel.lua"]);
    expect(stored.reviewTier).toBe("verify");
    expect(stored.reasons).toEqual([
      "The index is older than 1 changed file(s), so what they hold now was not examined: lua/panel.lua.",
    ]);

    const refreshed = await analyzeProjectImpact(root, { files: ["lua/panel.lua"] });
    expect(refreshed.staleChangedFiles).toEqual([]);
    expect(refreshed.reviewTier).toBe("must-review");
    expect(refreshed.hotfixRisks).toHaveLength(1);

    // Written again with the same content, it is what the index holds.
    const later = new Date(Date.now() + 60_000);
    await utimes(join(root, "lua/panel.lua"), later, later);
    const touched = await analyzeProjectImpact(root, { files: ["lua/panel.lua"], repairStale: false });
    expect(touched.staleChangedFiles).toEqual([]);
  });

  it.each([
    ["enumeration", "enum ErrorCode {\n  OK = 0;\n}\n", "ErrorCode"],
    ["service", "service Shop { rpc Buy (BuyReq) returns (BuyRsp); }\n", "Shop"],
    ["file of options", "option csharp_namespace = \"Game\";\n", "codes"],
  ])("takes a protocol %s for a part of the protocol", async (_what, definition, protocol) => {
    const root = await project({ "proto/codes.proto": `syntax = "proto3";\npackage game;\n${definition}` });
    const result = await analyzeProjectImpact(root, { files: ["proto/codes.proto"] });
    expect(result.reviewTier).toBe("must-review");
    expect(result.protocolTouches.map((touch) => [touch.kind, touch.protocol])).toEqual([["proto_definition", protocol]]);
  });

  it("takes a table that lost its header for the table it was", async () => {
    const root = await project({
      "data/Skill.csv": "",
      "lua/reader.lua": "local function read(id)\n  return Config.skill.get(id)\nend\n",
    });
    const result = await analyzeProjectImpact(root, { files: ["data/Skill.csv"] });
    expect(result.reviewTier).toBe("must-review");
    expect(result.configTouches).toEqual([
      { kind: "config_table_modified", path: "data/Skill.csv", tableName: "Skill", codeReaderCount: 1 },
    ]);
  });

  it("gives a reason whenever it asks for more than a fast review", async () => {
    const root = await project({
      "src/one.ts": "export const one = 1;\n",
      "src/two.ts": "export const two = 2;\n",
      "src/three.ts": "export const three = 3;\n",
      "data/skill.csv": "id,name\n1,Slash\n2,Heal\n",
    });

    const several = await analyzeProjectImpact(root, { files: ["src/one.ts", "src/two.ts", "src/three.ts"] });
    expect(several.reviewTier).toBe("verify");
    expect(several.reasons).toEqual(["Changes 3 files at once."]);

    const table = await analyzeProjectImpact(root, { files: ["data/skill.csv"] });
    expect(table.reviewTier).toBe("verify");
    expect(table.reasons).toEqual(["Touches configuration table(s): skill."]);
  });

  it("takes a path as people and programs write it", async () => {
    const root = await project({ "src/alone.ts": "export const alone = 1;\n" });
    const report = await analyzeProjectImpact(root, {
      files: ["src/alone.ts", " ./src/alone.ts ", ".\\src\\alone.ts"],
    });
    expect(report.changedFiles).toEqual(["src/alone.ts"]);
    expect(report.reviewTier).toBe("fast");
  });

  it("refuses a change without files", async () => {
    const root = await project({ "src/alone.ts": "export const alone = 1;\n" });
    await expect(analyzeProjectImpact(root, { files: [" ", "./"] })).rejects.toThrow("at least one changed file");
  });
});

describe("impact of a change to what other files name", () => {
  const six = (file: (user: string) => [string, string]): Record<string, string> =>
    Object.fromEntries(["u1", "u2", "u3", "u4", "u5", "u6"].map(file));

  it.each([
    ["Erlang", "src/util_srv.erl", "-module(util_srv).\n-export([gone/0]).\ngone() -> 1.\n", "-module(util_srv).\n",
      six((user) => [`src/${user}.erl`, `-module(${user}).\n-export([run/0]).\nrun() -> util_srv:gone().\n`]),
      "util_srv.gone"],
    ["Lua", "lua/PouchStore.lua", "PouchStore = {}\nfunction PouchStore:Gone() end\n", "PouchStore = {}\n",
      six((user) => [`lua/${user}.lua`, "local function run()\n  PouchStore:Gone()\nend\n"]),
      "PouchStore.Gone"],
    ["C#", "cs/Many.cs", "namespace N { public class First {} public class Bag { public void Gone() {} } }\n",
      "namespace N { public class First {} public class Bag {} }\n",
      six((user) => [`cs/${user}.cs`, `namespace N { public class ${user} { Bag bag; public void Run() { bag.Gone(); } } }\n`]),
      "Bag.Gone"],
    ["C# that Lua calls", "cs/Shop.cs", "namespace N { public class Shop { public static void Gone() {} } }\n",
      "namespace N { public class Shop {} }\n",
      six((user) => [`lua/${user}.lua`, "local function run()\n  CS.N.Shop.Gone()\nend\n"]),
      "N.Shop.Gone"],
  ] as const)("finds the callers of a %s function that the change removed", async (_language, path, before, after, users, name) => {
    const root = await project({ [path]: before, ...users });
    expect((await analyzeProjectImpact(root, { files: [path] })).totalUpstreamCallers).toBe(6);

    await write(root, { [path]: after });
    const result = await analyzeProjectImpact(root, { files: [path] });
    expect(result.reviewTier).toBe("must-review");
    expect(result.reasons).toEqual([
      "High fan-in: 6 external callers depend on changed symbols. 6 of them name what the index holds " +
        `no declaration for; check that the change did not remove it: ${name}.`,
    ]);
    expect(result.upstreamCallers.map((caller) => [caller.fromPath, caller.toSymbolId, caller.toName]))
      .toEqual(Object.keys(users).map((user) => [user, `${path}#file`, name]));
  });

  it("still sees a hotfix of a method that the change removed", async () => {
    const root = await project({
      "cs/Bag.cs": "namespace N { public class Bag { public void Open() {} } }\n",
      "lua/fix.lua": "xlua.hotfix(CS.N.Bag, 'Open', function(self) end)\n",
    });
    await write(root, { "cs/Bag.cs": "namespace N { public class Bag {} }\n" });
    const result = await analyzeProjectImpact(root, { files: ["cs/Bag.cs"] });
    expect(result.reviewTier).toBe("must-review");
    expect(result.hotfixRisks).toEqual([expect.objectContaining({
      direction: "csharp-target-hotfixed",
      luaPath: "lua/fix.lua",
      targetName: "N.Bag.Open",
    })]);
  });

  it("gives no all-clear while the text of other files names what the change declares", async () => {
    const root = await project({
      // A value of an enumeration is read without a reference in the index.
      "cs/Quality.cs": "namespace N { public enum Quality { Common, Rare } }\n",
      "cs/Shop.cs": "namespace N { public class Shop { public int Price(int kind) { return kind == (int)Quality.Rare ? 9 : 1; } } }\n",
      "lua/BagView.lua": "BagView = {}\nfunction BagView:Close() end\n",
      "lua/registry.lua": "return { \"BagView\" }\n",
      "lua/Lonely.lua": "Lonely = {}\nfunction Lonely:Close() end\n",
      "docs/notes.md": "# Notes\n\nLonely is not used yet.\n",
      "src/battle.erl": "-module(battle).\n-export([run/0]).\nrun() -> ok.\n",
      "src/other.erl": "-module(other).\n%% Has nothing to do with a battle.\n",
    });
    for (const [file, holder] of [["cs/Quality.cs", "cs/Shop.cs"], ["lua/BagView.lua", "lua/registry.lua"]] as const) {
      const result = await analyzeProjectImpact(root, { files: [file] });
      expect(result.reviewTier, file).toBe("verify");
      expect(result.totalUpstreamCallers).toBe(0);
      expect(result.reasons).toEqual([
        `1 changed file(s) have no recorded caller, but other files hold their names: ${holder}.`,
      ]);
    }
    // A document depends on nothing, and a plain word means many things.
    for (const file of ["lua/Lonely.lua", "src/battle.erl"]) {
      expect((await analyzeProjectImpact(root, { files: [file] })).reviewTier, file).toBe("fast");
    }
  });

  it("lists the files that name a changed type beside those that call it", async () => {
    const root = await project({
      "cs/Slot.cs": "namespace N {\n  public struct Slot { public static int Size() { return 1; } }\n  public class SlotNoteAttribute : System.Attribute { }\n}\n",
      "cs/Caller.cs": "namespace N { public class Caller { public int Run() { return Slot.Size(); } } }\n",
      "cs/Holder.cs": "namespace N {\n  // A Slot is held here.\n  public class Holder { private Slot[] slots; /* Slot */ }\n}\n",
      "cs/Marked.cs": "namespace N {\n  [SlotNote]\n  public class Marked { }\n}\n",
      "cs/Speaker.cs": "namespace N {\n  /// <summary>Like a Slot, but not one.</summary>\n  public class Speaker { }\n}\n",
      "lua/names.lua": "return { \"Slot\" }\n",
      "docs/slot.md": "# Slot\n",
    });
    const result = await analyzeProjectImpact(root, { files: ["cs/Slot.cs"] });
    expect(result.upstreamCallers.map((caller) => caller.fromPath)).toEqual(["cs/Caller.cs"]);
    expect(result.totalMentions).toBe(3);
    expect(result.mentions).toEqual([
      { path: "cs/Holder.cs", line: 3, name: "Slot", text: "public class Holder { private Slot[] slots; }" },
      { path: "cs/Marked.cs", line: 2, name: "SlotNote", text: "[SlotNote]" },
      { path: "lua/names.lua", line: 1, name: "Slot", text: "return { \"Slot\" }" },
    ]);
    expect(result.reviewTier).toBe("verify");
    expect(result.reasons).toEqual([
      "1 external caller(s) depend on changed symbols.",
      "3 other file(s) name what the change declares, where the index holds no reference: " +
        "cs/Holder.cs, cs/Marked.cs, lua/names.lua.",
    ]);

    const first = await analyzeProjectImpact(root, { files: ["cs/Slot.cs"], maxCallers: 1 });
    expect([first.mentions.length, first.totalMentions]).toEqual([1, 3]);
    // A file of the same change is reviewed anyway.
    const both = await analyzeProjectImpact(root, { files: ["cs/Slot.cs", "cs/Holder.cs"] });
    expect(both.mentions.map((mention) => mention.path)).toEqual(["cs/Marked.cs", "lua/names.lua"]);

    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
    expect(await runCli(["impact", "--files", "cs/Slot.cs", root], io)).toBe(0);
    expect(lines).toContain("  [names:SlotNote] cs/Marked.cs:L2: [SlotNote]");
  });

  it("gives no all-clear when more files hold a name than it reads", async () => {
    const root = await project({
      "cs/Lamp.cs": "namespace N { public class Lamp { } }\n",
      ...Object.fromEntries(Array.from({ length: 201 }, (_, part) => [
        `cs/parts/Part${part}.cs`,
        `// Works without a Lamp.\nnamespace N { public class Part${part} { } }\n`,
      ])),
    });
    const result = await analyzeProjectImpact(root, { files: ["cs/Lamp.cs"] });
    expect(result.totalMentions).toBe(0);
    expect(result.reviewTier).toBe("verify");
    expect(result.reasons).toEqual([
      "The names of 1 changed file(s) are in the text of more files than were read, " +
        "and none of those read holds them in its code: cs/Lamp.cs.",
    ]);

    await write(root, { "cs/parts/Part0.cs": "namespace N { public class Part0 { Lamp lamp; } }\n" });
    expect((await analyzeProjectImpact(root, { files: ["cs/Lamp.cs"] })).reasons).toEqual([
      "1 changed file(s) have no recorded caller, but other files hold their names: cs/parts/Part0.cs and possibly more.",
    ]);
  });

  it("reads what a file that changed since the index was built holds now", async () => {
    const root = await project({
      "cs/Slot.cs": "namespace N { public enum Slot { One } }\n",
      "cs/Kept.cs": "namespace N { public class Kept { Slot slot; } }\n",
      "cs/Freed.cs": "namespace N { public class Freed { Slot slot; } }\n",
      "cs/Gone.cs": "namespace N { public class Gone { Slot slot; } }\n",
    });
    await write(root, {
      "cs/Kept.cs": "namespace N {\n  public class Kept { Slot other; }\n}\n",
      "cs/Freed.cs": "namespace N { public class Freed { } }\n",
    });
    await rm(join(root, "cs/Gone.cs"));
    const result = await analyzeProjectImpact(root, { files: ["cs/Slot.cs"], repairStale: false });
    expect(result.mentions.map((mention) => [mention.path, mention.line])).toEqual([["cs/Kept.cs", 2]]);
  });

  it("does not say that a function may be gone while something still declares it", async () => {
    const root = await project({
      "cs/Host.cs": "namespace N { public class Host { public static int Cap(int kind) { return 1; } public static int Cap(string kind) { return 2; } } }\n",
      "cs/User.cs": "namespace N { public class User { public int Run(int kind) { return Host.Cap(kind); } } }\n",
      "lua/BasePage.lua": "BasePage = class(\"BasePage\")\nfunction BasePage:Open() end\n",
      "lua/BagPage.lua": "BagPage = class(\"BagPage\", BasePage)\nfunction BagPage:Close() end\n",
      "lua/main.lua": "local function run()\n  local page = BagPage.New()\n  BagPage:Close(1, 2)\n  mod.BagPage:Open()\nend\n",
    });
    const host = await analyzeProjectImpact(root, { files: ["cs/Host.cs"] });
    expect(host.reasons).toEqual(["1 external caller(s) depend on changed symbols."]);
    const page = await analyzeProjectImpact(root, { files: ["lua/BagPage.lua"] });
    expect(page.upstreamCallers.map((caller) => caller.toName).sort())
      .toEqual(["BagPage.Close", "BagPage.New", "mod.BagPage.Open"]);
    expect(page.reasons).toEqual([
      "3 external caller(s) depend on changed symbols. 1 of them name what the index holds no declaration for; " +
        "check that the change did not remove it: BagPage.Close.",
    ]);
  });

  it("counts a file that loads a script module in another way than an import", async () => {
    const root = await project({
      "src/part.ts": "export const part = 1;\n",
      "src/barrel.ts": "export * from \"./part.js\";\n",
      "src/lazy.ts": "export const lazy = () => import(\"./part.js\");\n",
      "src/common.cjs": "const part = require(\"./part\");\n",
      "src/widget/index.js": "export const widget = 1;\n",
      "src/page.js": "import { widget } from \"./widget\";\n",
    });
    const part = await analyzeProjectImpact(root, { files: ["src/part.ts"] });
    expect(part.reviewTier).toBe("verify");
    expect(part.upstreamCallers.map((caller) => [caller.fromPath, caller.kind])).toEqual([
      ["src/barrel.ts", "import"],
      ["src/common.cjs", "import"],
      ["src/lazy.ts", "import"],
    ]);
    const widget = await analyzeProjectImpact(root, { files: ["src/widget/index.js"] });
    expect(widget.upstreamCallers.map((caller) => caller.fromPath)).toEqual(["src/page.js"]);
  });
});

describe("impact of a change to one part of a C# type", () => {
  const files = {
    "src/Orchard.cs": [
      "namespace Game {",
      "  public static partial class Orchard {",
      "    public static int Size() { return 1; }",
      "  }",
      "}",
    ].join("\n"),
    "src/Orchard.Tree.cs": [
      "namespace Game {",
      "  public static partial class Orchard {",
      "    public static Tree First;",
      "    public static bool TryGet(int id) { return true; }",
      "    public static bool TryGet(long id) { return true; }",
      "    public class Tree {",
      "      public int Height;",
      "      public static int Count(int age) { return 1; }",
      "      public static int Count(long age) { return 1; }",
      "    }",
      "  }",
      "}",
    ].join("\n"),
    "src/Orchard.Care.cs": [
      "namespace Game {",
      "  public static partial class Orchard {",
      "    static void Water() { First = null; }",
      "  }",
      "}",
    ].join("\n"),
    // Each of the two calls has two declarations that take it, so neither leads anywhere.
    "src/Picker.cs": [
      "using Field = Game.Orchard;",
      "class Picker {",
      "  bool Pick() { return Field.TryGet(1); }",
      "  int All() { return Field.Tree.Count(1); }",
      "}",
    ].join("\n"),
    "src/Reader.cs": "class Reader {\n  int Tall(Game.Orchard.Tree tree) { return tree.Height; }\n}\n",
    "src/Sizer.cs": "using Field = Game.Orchard;\nclass Sizer {\n  int Size() { return Field.Size(); }\n}\n",
    "src/market/Orchard.cs": [
      "namespace Market {",
      "  public static class Orchard {",
      "    public static bool TryGet(int id) { return true; }",
      "    public static bool TryGet(long id) { return true; }",
      "  }",
      "}",
    ].join("\n"),
    "src/Buyer.cs": "class Buyer {\n  bool Buy() { return Market.Orchard.TryGet(1); }\n}\n",
  };
  const calls = [
    ["src/Picker.cs", 3, "Game.Orchard.TryGet"],
    ["src/Picker.cs", 4, "Game.Orchard.Tree.Count"],
  ];
  const callersOf = (report: { upstreamCallers: Array<{ fromPath: string; line: number; toName: string }> }) =>
    report.upstreamCallers.map((caller) => [caller.fromPath, caller.line, caller.toName]);
  // The index from before the change, as `--no-refresh` reads it, and the one of now.
  const asItWas = { repairStale: false };
  const asItIs = { refresh: true };

  it("lists what uses that part, and not all that names the type", async () => {
    const root = await project(files);
    const part = await analyzeProjectImpact(root, { files: ["src/Orchard.Tree.cs"] });
    expect(callersOf(part)).toEqual(calls);
    // The other part names a member without the type, as code inside of a type does.
    expect(part.mentions.filter((mention) => mention.path !== "src/Buyer.cs")).toEqual([
      { path: "src/Orchard.Care.cs", line: 3, name: "First", text: "static void Water() { First = null; }" },
      { path: "src/Reader.cs", line: 2, name: "Tree", text: "int Tall(Game.Orchard.Tree tree) { return tree.Height; }" },
    ]);

    // What names the type and no part of it means the file that is called after the type.
    const main = await analyzeProjectImpact(root, { files: ["src/Orchard.cs"] });
    expect(callersOf(main)).toEqual([["src/Sizer.cs", 3, "Game.Orchard.Size"]]);
    expect(main.mentions.map((mention) => mention.path))
      .toEqual(expect.arrayContaining(["src/Orchard.Care.cs", "src/Orchard.Tree.cs", "src/Picker.cs", "src/Reader.cs"]));
  });

  it("finds the users of a part that is gone, while the rest of the type is still there", async () => {
    const root = await project(files);
    await rm(join(root, "src/Orchard.Tree.cs"));
    for (const options of [asItWas, asItIs]) {
      const report = await analyzeProjectImpact(root, { files: ["src/Orchard.Tree.cs"], ...options });
      expect(callersOf(report)).toEqual(calls);
      // Nobody declares `Tree` any more. `Size` is still there.
      expect(report.mentions).toEqual([
        { path: "src/Reader.cs", line: 2, name: "Tree", text: "int Tall(Game.Orchard.Tree tree) { return tree.Height; }" },
      ]);
      expect(report.reasons).toEqual([
        "src/Orchard.Tree.cs is not on disk any more, but 2 reference(s) in 1 other file(s) still refer to it.",
        "1 other file(s) name what the change declares, where the index holds no reference: src/Reader.cs.",
        "2 other file(s) still declare Orchard, a part of which is gone, and can use that without naming the type: " +
          "src/Orchard.Care.cs, src/Orchard.cs. 3 more file(s) name the type and no member that is gone.",
      ]);
    }
  });

  it("takes no alias of the type for a use of a part that is gone", async () => {
    // In the index the aliases lead to this file, the first that declares the type.
    const root = await project(files);
    await rm(join(root, "src/Orchard.Care.cs"));
    for (const options of [asItWas, asItIs]) {
      const report = await analyzeProjectImpact(root, { files: ["src/Orchard.Care.cs"], ...options });
      expect([callersOf(report), report.mentions, report.reviewTier]).toEqual([[], [], "verify"]);
    }

    // With the whole type gone, the alias itself is broken, also where nothing uses it.
    const alone = await project({
      "src/Kiln.cs": "namespace Game {\n  public static class Kiln {\n    public static void Fire() {}\n  }\n}\n",
      "src/Potter.cs": "using Oven = Game.Kiln;\nclass Potter {\n  void Work() { Oven.Fire(); }\n}\n",
      "src/Idler.cs": "using Oven = Game.Kiln;\nclass Idler {\n  void Work() {}\n}\n",
    });
    await rm(join(alone, "src/Kiln.cs"));
    for (const options of [asItWas, asItIs]) {
      const report = await analyzeProjectImpact(alone, { files: ["src/Kiln.cs"], ...options });
      const named = [
        ...report.upstreamCallers.map((caller) => caller.fromPath),
        ...report.mentions.map((mention) => mention.path),
      ];
      expect([...new Set(named)].sort()).toEqual(["src/Idler.cs", "src/Potter.cs"]);
      expect(callersOf(report)).toContainEqual(["src/Potter.cs", 3, "Game.Kiln.Fire"]);
      expect(report.reviewTier).toBe("must-review");
    }
  });

  it("gives no all-clear when the type is named and nothing of the part is", async () => {
    const root = await project({
      "src/Lantern.cs": "public static partial class Lantern {\n  public static int Oil;\n}\n",
      "src/Lantern.Glow.cs": "public static partial class Lantern {\n  public static int Dim;\n}\n",
      "src/Night.cs": "class Night {\n  int Light() { return Lantern.Bright; }\n}\n",
    });
    const report = await analyzeProjectImpact(root, { files: ["src/Lantern.Glow.cs"] });
    expect(report.mentions).toEqual([]);
    expect(report.reviewTier).toBe("verify");
    expect(report.reasons).toEqual([
      "Other files name the type that 1 changed file(s) declare a part of, and nothing that is in the part now; " +
        "check that the change did not remove what they use: src/Lantern.Glow.cs.",
    ]);
  });

  it("does not take the name of a file for that of a type which another file declares", async () => {
    const lever = "public static class Lever {\n  public static void Pull(int by) {}\n  public static void Pull(long by) {}\n}\n";
    const root = await project({
      "src/Lever.cs": "public enum LeverKind { Short, Long }\n",
      "src/engine/Handle.cs": lever,
      // Code in C# cannot mean what Lua declares.
      "lua/Lever.lua": "Lever = class(\"Lever\")\nfunction Lever.Pull(by) end\n",
      "src/Door.cs": "class Door {\n  void Open() { Lever.Pull(1); }\n  void Look() { Lever.Grip.Check(); }\n}\n",
    });
    const named = await analyzeProjectImpact(root, { files: ["src/Lever.cs"] });
    expect(named.reviewTier).toBe("fast");
    expect(named.totalUpstreamCallers + named.totalMentions).toBe(0);

    // Once nothing declares the type, the file may be the one that did.
    await rm(join(root, "src/engine/Handle.cs"));
    const undeclared = await analyzeProjectImpact(root, { files: ["src/Lever.cs"], refresh: true });
    expect(callersOf(undeclared)).toEqual([["src/Door.cs", 2, "Lever.Pull"], ["src/Door.cs", 3, "Lever.Grip.Check"]]);
    expect(undeclared.reasons[0]).toContain("2 of them name what the index holds no declaration for");
  });
});

describe("impact of a change to a configuration table", () => {
  const readers = {
    "lua/shop.lua": "local function price(id)\n  return Config.ShopItem.prices[id]\nend\nlocal function boxes()\n  return Config.ShopItem.boxes\nend\n",
    "lua/bag.lua": "local function first()\n  return Config.ShopItem.prices[1]\nend\n",
    "lua/other.lua": "local function other()\n  return Config.Goods.list\nend\n",
  };
  const made = "Config = Config or {}\nConfig.ShopItem = Config.ShopItem or {}\nlocal ShopItem = Config.ShopItem\nShopItem.prices = {}\n";
  const read = [
    ["lua/bag.lua", 2, "reads_config", "Config.ShopItem.prices"],
    ["lua/shop.lua", 2, "reads_config", "Config.ShopItem.prices"],
    ["lua/shop.lua", 5, "reads_config", "Config.ShopItem.boxes"],
  ];
  const callersIn = (report: Awaited<ReturnType<typeof analyzeProjectImpact>>): unknown[] =>
    report.upstreamCallers.map((caller) => [caller.fromPath, caller.line, caller.kind, caller.toName]);

  it("lists the code that reads the table, however the two spell its name", async () => {
    const root = await project({
      "data/shop_item.prices.csv": "id,coin\n1,5\n",
      "data/shop_item.boxes.csv": "id,size\n1,5\n",
      ...readers,
    });
    const one = await analyzeProjectImpact(root, { files: ["data/shop_item.prices.csv"] });
    expect(callersIn(one)).toEqual(read);
    expect(one.reviewTier).toBe("must-review");
    expect(one.reasons).toEqual(["Modifies configuration table(s) actively read by code: shop_item.prices."]);
    // Both sheets are read by the name of their workbook, and each read is listed once.
    const both = await analyzeProjectImpact(root, { files: ["data/shop_item.prices.csv", "data/shop_item.boxes.csv"] });
    expect(callersIn(both)).toEqual(read);
    expect(both.configTouches.map((touch) => [touch.tableName, touch.codeReaderCount]))
      .toEqual([["shop_item.prices", 3], ["shop_item.boxes", 3]]);
    // The files of the change are left out of the callers.
    const withReader = await analyzeProjectImpact(root, { files: ["data/shop_item.prices.csv", "lua/shop.lua"] });
    expect(callersIn(withReader)).toEqual(read.slice(0, 1));
  });

  it("takes a Lua file that makes the table for the table", async () => {
    const root = await project({ "lua/data/shop_item.lua": made, "lua/data/unread.lua": made.replaceAll("ShopItem", "Unread"), ...readers });
    const result = await analyzeProjectImpact(root, { files: ["lua/data/shop_item.lua"] });
    expect(result.configTouches).toEqual([
      { kind: "config_table_modified", path: "lua/data/shop_item.lua", tableName: "ShopItem", codeReaderCount: 3 },
    ]);
    expect(callersIn(result)).toEqual(read);
    expect(result.reviewTier).toBe("must-review");
    // A name that is put together at run time reads a table without a trace.
    const unread = await analyzeProjectImpact(root, { files: ["lua/data/unread.lua"] });
    expect([unread.reviewTier, unread.reasons]).toEqual(["verify", ["Touches configuration table(s): Unread."]]);
  });

  it("finds the readers of a table whose Lua file is gone", async () => {
    const root = await project({ "lua/data/shop_item.lua": made, "lua/view/goods.lua": "local M = {}\nreturn M\n", "lua/data/goods.lua": made.replaceAll("ShopItem", "Goods"), ...readers });
    await rm(join(root, "lua/data/shop_item.lua"));
    await rm(join(root, "lua/view/goods.lua"));
    for (const repairStale of [false, true]) {
      const result = await analyzeProjectImpact(root, { files: ["lua/data/shop_item.lua"], repairStale });
      expect(result.reasons).toContain("lua/data/shop_item.lua is not on disk any more, but 3 reference(s) in 2 other file(s) still refer to it.");
      expect(callersIn(result)).toEqual(read);
      expect(result.reviewTier).toBe("must-review");
    }
    // The other file of that name made no table: `Config.Goods` is still there.
    const view = await analyzeProjectImpact(root, { files: ["lua/view/goods.lua"] });
    expect(view.totalUpstreamCallers).toBe(0);
  });
});

describe("impact of a deleted file", () => {
  it("lists what still refers to it, whether the index was refreshed since or not", async () => {
    const root = await project({ "src/gone.ts": "export function gone() { return 1; }\n", ...importers });
    await rm(join(root, "src/gone.ts"));

    // The stored index still holds the file and its callers.
    const stored = await analyzeProjectImpact(root, { files: ["src/gone.ts"], repairStale: false });
    expect(stored.reviewTier).toBe("must-review");
    expect(stored.missingChangedFiles).toEqual(["src/gone.ts"]);
    expect(new Set(stored.upstreamCallers.map((caller) => caller.fromPath)))
      .toEqual(new Set(["src/a.ts", "src/b.ts", "src/c.ts"]));

    // A refreshed index does not, and answers from the names left behind.
    const refreshed = await analyzeProjectImpact(root, { files: ["src/gone.ts"] });
    expect(refreshed.reviewTier).toBe("must-review");
    expect(refreshed.indexedChangedFiles).toEqual([]);
    expect(refreshed.reasons).toEqual([
      "src/gone.ts is not on disk any more, but 3 reference(s) in 3 other file(s) still refer to it.",
    ]);
    expect(refreshed.totalUpstreamCallers).toBe(3);
    expect(refreshed.upstreamCallers).toEqual(["a", "b", "c"].map((name) => ({
      fromSymbolId: `src/${name}.ts#file`,
      fromName: `src/${name}.ts`,
      fromPath: `src/${name}.ts`,
      toSymbolId: "src/gone.ts#file",
      toName: "src/gone.ts",
      kind: "import",
      line: 1,
    })));
  });

  it("leaves out the files of the same change", async () => {
    const root = await project({ "src/gone.ts": "export function gone() { return 1; }\n", ...importers });
    await rm(join(root, "src/gone.ts"));

    const all = await analyzeProjectImpact(root, { files: ["src/gone.ts", ...Object.keys(importers)] });
    expect(all.reviewTier).toBe("verify");
    expect(all.totalUpstreamCallers).toBe(0);

    const most = await analyzeProjectImpact(root, { files: ["src/gone.ts", "src/a.ts", "src/b.ts"] });
    expect(most.reviewTier).toBe("must-review");
    expect(most.upstreamCallers.map((caller) => caller.fromPath)).toEqual(["src/c.ts"]);
  });

  it.each([
    ["Lua", "lua/gone_mod.lua", "local M = {}\nfunction M.Run() end\nreturn M\n", {
      "lua/user.lua": "local g = require(\"lua.gone_mod\")\nlocal function f() g.Run() end\n",
    }],
    ["a Lua table", "lua/PouchStore.lua", "PouchStore = {}\nfunction PouchStore:Open() end\n", {
      "lua/button.lua": "local function click()\n  PouchStore:Open()\nend\n",
      "lua/SmallBag.lua": "SmallBag = class(\"SmallBag\", PouchStore)\nfunction SmallBag:Close() end\n",
    }],
    ["Python", "pkg/gone_py.py", "def go():\n    return 1\n", {
      "pkg/user.py": "from pkg.gone_py import go\n\ndef use():\n    return go()\n",
    }],
    ["Erlang", "src/gone_srv.erl", "-module(gone_srv).\n-export([start/0]).\nstart() -> ok.\n", {
      "src/user.erl": "-module(user).\n-export([run/0]).\nrun() -> gone_srv:start().\n",
    }],
    ["C#", "cs/GoneType.cs", "namespace N { public class GoneType { public void Run() {} } }\n", {
      "cs/User.cs": "namespace N { public class User { GoneType g; public void A() { g.Run(); var x = new GoneType(); } } }\n",
    }],
    ["a directory module", "src/ui/index.ts", "export function draw() { return 1; }\n", {
      "src/user.ts": "import { draw } from \"./ui\";\n\nexport function user() { return draw(); }\n",
    }],
    ["a configuration table", "data/Skill.csv", "id,name\n1,Slash\n2,Heal\n", {
      "lua/reader.lua": "local function read(id)\n  return Config.skill.get(id)\nend\n",
    }],
  ] as const)("finds what still names %s", async (_language, gone, source, users) => {
    const root = await project({ [gone]: source, ...users });
    await rm(join(root, gone));

    const result = await analyzeProjectImpact(root, { files: [gone] });
    expect(result.indexedChangedFiles).toEqual([]);
    expect(result.reviewTier).toBe("must-review");
    expect(new Set(result.upstreamCallers.map((caller) => caller.fromPath))).toEqual(new Set(Object.keys(users)));
  });

  it("does not count an import that another file answers", async () => {
    const root = await project({
      "src/gone.ts": "export function gone() { return 1; }\n",
      "src/gone.tsx": "export function gone() { return 2; }\n",
      "src/a.ts": importers["src/a.ts"] ?? "",
    });
    await rm(join(root, "src/gone.ts"));

    const result = await analyzeProjectImpact(root, { files: ["src/gone.ts"] });
    expect(result.reviewTier).toBe("verify");
    expect(result.totalUpstreamCallers).toBe(0);
  });

  it("does not take a Lua variable, or a method, for the table of a file", async () => {
    const root = await project({
      "lua/item.lua": "item = {}\nfunction item.Use() end\n",
      "lua/Refresh.lua": "Refresh = {}\nfunction Refresh.Now() end\n",
      "lua/user.lua": "local function use(item, view)\n  item:Drop()\n  view:Refresh()\nend\n",
    });
    await rm(join(root, "lua/item.lua"));
    await rm(join(root, "lua/Refresh.lua"));

    const result = await analyzeProjectImpact(root, { files: ["lua/item.lua", "lua/Refresh.lua"] });
    expect(result.reviewTier).toBe("verify");
    expect(result.totalUpstreamCallers).toBe(0);
    expect(result.reasons.join(" ")).toContain("The name is still in the text of lua/user.lua.");
  });

  it("points at text that still holds the name when no reference does", async () => {
    const root = await project({
      "src/gone.ts": "export function gone() { return 1; }\n",
      // A name that is put together at run time is no import.
      "src/loader.ts": "export const load = (kind: string) => import(`./${kind}.js`);\nexport const kinds = [\"gone\"];\n",
    });
    await rm(join(root, "src/gone.ts"));

    const result = await analyzeProjectImpact(root, { files: ["src/gone.ts"] });
    expect(result.reviewTier).toBe("verify");
    expect(result.reasons.join(" ")).toContain("The name is still in the text of src/loader.ts.");
  });

  it("answers the same over MCP and the command line", async () => {
    const root = await project({ "src/gone.ts": "export function gone() { return 1; }\n", ...importers });
    await rm(join(root, "src/gone.ts"));

    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "impact-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    const answered = await client.callTool({
      name: "semantic_trellis_impact",
      arguments: { files: ["src/gone.ts"] },
    });
    expect(answered.isError).not.toBe(true);
    expect(answered.structuredContent).toMatchObject({
      reviewTier: "must-review",
      missingChangedFiles: ["src/gone.ts"],
      totalUpstreamCallers: 3,
    });

    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
    expect(await runCli(["impact", "--files", "src/gone.ts", root], io)).toBe(0);
    expect(lines[0]).toBe("Impact review tier: must-review (0/1 indexed files).");
    expect(lines.join("\n")).toContain("[caller:import] src/a.ts (src/a.ts:L1) -> src/gone.ts");
  });
});
