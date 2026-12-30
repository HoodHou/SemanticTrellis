import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentTrace } from "../src/application/agent-read.js";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
  withStructuralIndex,
  type TraceTypeUsers,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { structuralTraceOutputSchema } from "../src/mcp/schemas.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";
import { createMemoryIndexReader } from "../src/structural/memory-index.js";
import { resolveSymbolQuery } from "../src/structural/queries.js";
import { typeUsers } from "../src/structural/type-users.js";

/** More files than a list gives whole, and more than are read for a line. */
const READERS = 25;
const HOLDERS = 45;

const inNamespace = (name: string, ...lines: string[]): string =>
  [`namespace ${name} {`, ...lines.map((line) => `  ${line}`), "}", ""].join("\n");

const FILES: Record<string, string> = {
  // A static table class. Code reads it through an alias, by its name, or
  // through the class that one sheet of it became.
  "Tables/ShopData.cs": inNamespace(
    "Game.Tables",
    "public static partial class ShopData {",
    "  public static int Count() { return Goods.All(); }",
    "  public static partial class Goods {",
    "    public static int All() { return 1; }",
    "    public static int Price(int id) { return id; }",
    "    public const int Limit = 9;",
    "  }",
    "}",
  ),
  "Tables/ShopData.Text.cs": inNamespace(
    "Game.Tables",
    "public static partial class ShopData {",
    "  public static string Title(int id) { return \"\"; }",
    "}",
  ),
  "Logic/Alias.cs": [
    "using Cfg = Game.Tables.ShopData;",
    inNamespace("Game.Logic", "public class Alias {", "  public int Run() { return Cfg.Count(); }", "}"),
  ].join("\n"),
  "Logic/Sheet.cs": [
    "using Goods = Game.Tables.ShopData.Goods;",
    inNamespace(
      "Game.Logic",
      "public class Sheet {",
      "  public int First() { return Goods.Price(1); }",
      "  public int Both() {",
      "    return Goods.Price(2) +",
      "      Goods.Price(3) + Goods.All();",
      "  }",
      "}",
    ),
  ].join("\n"),
  "Logic/Named.cs": [
    "using Game.Tables;",
    inNamespace("Game.Logic", "public class Named {", "  public string Run() { return ShopData.Title(1); }", "}"),
  ].join("\n"),
  // It reads a constant, which is no reference.
  "Logic/Limit.cs": [
    "using Game.Tables;",
    inNamespace("Game.Logic", "public class Limit {", "  public int Most = ShopData.Goods.Limit;", "}"),
  ].join("\n"),
  // Only a comment names it.
  "Logic/Comment.cs": inNamespace("Game.Logic", "// ShopData is read elsewhere.", "public class Comment { }"),
  "Logic/Tests/AliasTests.cs": [
    "using Game.Tables;",
    inNamespace(
      "Game.Logic.Tests",
      "public class AliasTests {",
      "  public int A() { return ShopData.Count(); }",
      "  public int B() { return ShopData.Count(); }",
      "  public int C() { return ShopData.Count(); }",
      "  public int D() { return ShopData.Count(); }",
      "  public int E() { return ShopData.Count(); }",
      "}",
    ),
  ].join("\n"),

  // A class that many files call and that many others only hold.
  "Core/Clock.cs": inNamespace("Game.Core", "public class Clock {", "  public static int Now() { return 1; }", "}"),
  ...Object.fromEntries(Array.from({ length: READERS }, (_, index) => {
    const at = String(index).padStart(2, "0");
    const calls = index === 7 ? "Clock.Now() + Clock.Now()" : "Clock.Now()";
    return [`Read/Reader${at}.cs`, [
      "using Game.Core;",
      inNamespace("Game.Read", `public class Reader${at} {`, `  public int Run() { return ${calls}; }`, "}"),
    ].join("\n")];
  })),
  ...Object.fromEntries(Array.from({ length: HOLDERS }, (_, index) => {
    const at = String(index).padStart(2, "0");
    return [`Hold/Holder${at}.cs`, [
      "using Game.Core;",
      inNamespace("Game.Hold", `public class Holder${at} {`, "  private readonly Clock Time;", "}"),
    ].join("\n")];
  })),

  // Names that code writes in another way, and names of two things.
  "Core/RouteAttribute.cs": inNamespace("Game.Core", "public class RouteAttribute : System.Attribute { }"),
  "Logic/Routed.cs": [
    "using Game.Core;",
    inNamespace("Game.Logic", "public class Routed {", "  [Route] public int Handle() { return 1; }", "}"),
  ].join("\n"),
  "Core/Mode.cs": inNamespace("Game.Core", "public enum Mode { Slow, Fast }"),
  "Logic/Driver.cs": [
    "using Game.Core;",
    inNamespace(
      "Game.Logic",
      "public class Driver {",
      "  public bool Quick(int gear) { return gear == (int)Mode.Fast; }",
      "}",
    ),
  ].join("\n"),
  // Another class has a property that is called like the enum, with another type.
  "Logic/Engine.cs": inNamespace("Game.Logic", "public class Engine {", "  public string Mode { get; set; }", "}"),
  "Logic/Garage.cs": inNamespace(
    "Game.Logic",
    "public class Garage {",
    "  private Engine engine;",
    "  public string Now() { return engine.Mode; }",
    "}",
  ),
  "Logic/Far.cs": inNamespace("Game.Logic", "public class Far {", "  public int Now = (int)Game.Core.Mode.Slow;", "}"),
  "Core/Entry.cs": inNamespace("Game.Core", "public class Entry { }"),
  "Net/Entry.cs": inNamespace("Game.Net", "public class Entry { }"),
  "Net/Reads.cs": inNamespace("Game.Net", "public class Reads {", "  public Entry Held;", "}"),
  "Core/Lonely.cs": inNamespace("Game.Core", "public class Lonely { }"),
  // The last part of a namespace is no type.
  "Core/Audio.cs": inNamespace("Game.Core", "public static class Audio {", "  public static int Level() { return 1; }", "}"),
  "Core/Mix/Mixer.cs": inNamespace("Game.Mix.Audio", "public class Mixer { }"),
  "Logic/Import.cs": ["using Game.Mix.Audio;", inNamespace("Game.Logic", "public class Import { }")].join("\n"),

  // A Lua table, a TypeScript class, and a Python class of the same name.
  "lua/Bag.lua": "Bag = {}\nfunction Bag:Open()\n  return self:Count()\nend\nfunction Bag:Count()\n  return 0\nend\n",
  "lua/Panel.lua": "Panel = {}\nfunction Panel:Show()\n  Bag:Open()\n  return Bag:Count()\nend\n",
  "lua/Views.lua": 'Views = {}\nViews.List = { "Bag" }\n',
  "web/basket.ts": "export class Basket {\n  constructor() {}\n  add(): number {\n    return 1;\n  }\n}\n",
  "web/shop.ts": 'import { Basket } from "./basket.js";\nexport function sell(): number {\n  return new Basket().add();\n}\n',
  "tools/one.py": "class Row:\n    def read(self):\n        return 1\n",
  "tools/two.py": "class Row:\n    def write(self):\n        return 1\n",
};

let root: string;
const clients: Client[] = [];
const temporaryRoots: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "semantic-trellis-type-users-"));
  temporaryRoots.push(directory);
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(directory, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  await initializeProject(directory);
  await buildStructuralIndex(directory);
  return directory;
}

beforeAll(async () => {
  root = await fixture(FILES);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  await Promise.all(temporaryRoots.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

function trace(query: string, options: Parameters<typeof traceProjectStructure>[5] = {}) {
  return traceProjectStructure(root, query, "both", 1, false, options);
}

async function usersOf(query: string, options: Parameters<typeof traceProjectStructure>[5] = {}): Promise<TraceTypeUsers> {
  const { users } = await trace(query, options);
  expect(users, query).toHaveLength(1);
  return users![0]!;
}

/** Each listed file with its uses, written `<member> from <symbol>:<lines>`. */
function usesByFile(users: TraceTypeUsers): Record<string, string[]> {
  return Object.fromEntries(users.files.map((file) => [
    file.path,
    file.uses.map((use) => `${use.member} from ${use.symbolName}:${use.lines.join(",")}`),
  ]));
}

function lineOf(path: string, text: string): number {
  const line = (FILES[path] ?? "").split("\n").findIndex((value) => value.includes(text));
  expect(line, text).toBeGreaterThanOrEqual(0);
  return line + 1;
}

describe("the users of a type", () => {
  it("names the files that use its members, where the type itself is referenced by one", async () => {
    const result = await trace("ShopData");
    // The edges of the class are the one alias of it.
    expect(result.trace.edges.map((edge) => `${edge.kind} ${edge.from}`)).toEqual(["import Logic/Alias.cs#file"]);

    const [users] = result.users ?? [];
    expect(users).toMatchObject({
      of: "Game.Tables.ShopData",
      symbolId: "Tables/ShopData.cs#class:Game.Tables.ShopData",
      totalFiles: 4,
      totalReferences: 13,
      omittedFiles: 0,
    });
    expect(usesByFile(users!)).toEqual({
      // The most references first, the import of a file last, tests after the rest.
      "Logic/Sheet.cs": [
        "Goods.Price from Game.Logic.Sheet.First:4",
        "Goods.Price from Game.Logic.Sheet.Both:6,7",
        "Goods.All from Game.Logic.Sheet.Both:7",
        "Goods from file:1",
      ],
      "Logic/Alias.cs": ["Count from Game.Logic.Alias.Run:4", "ShopData from file:1"],
      "Logic/Named.cs": ["Title from Game.Logic.Named.Run:4"],
      "Logic/Tests/AliasTests.cs": [
        "Count from Game.Logic.Tests.AliasTests.A:4",
        "Count from Game.Logic.Tests.AliasTests.B:5",
        "Count from Game.Logic.Tests.AliasTests.C:6",
        "Count from Game.Logic.Tests.AliasTests.D:7",
      ],
    });
    expect(users!.files.map((file) => file.references)).toEqual([5, 2, 1, 5]);
    expect(users!.files[0]?.uses[0]?.symbolId).toBe("Logic/Sheet.cs#method:Game.Logic.Sheet.First");
  });

  it("adds the files that name it without such a reference, by a line of their code", async () => {
    const users = await usersOf("ShopData");
    // The file that names it in a comment alone is no user.
    expect(users.totalMentions).toBe(1);
    expect(users.mentions).toEqual([{
      path: "Logic/Limit.cs",
      line: lineOf("Logic/Limit.cs", "ShopData.Goods.Limit"),
      text: "public int Most = ShopData.Goods.Limit;",
    }]);
  });

  it("answers for the whole class when one part of it was asked for", async () => {
    const whole = await usersOf("ShopData");
    const part = await usersOf("Tables/ShopData.Text.cs#class:Game.Tables.ShopData");
    expect(part).toEqual({ ...whole, symbolId: "Tables/ShopData.Text.cs#class:Game.Tables.ShopData" });

    // A class in it is a type of its own, and is used by the class around it.
    const nested = await usersOf("ShopData.Goods");
    expect(nested.of).toBe("Game.Tables.ShopData.Goods");
    expect(usesByFile(nested)).toMatchObject({
      "Tables/ShopData.cs": ["All from Game.Tables.ShopData.Count:3"],
      "Logic/Sheet.cs": expect.arrayContaining(["Price from Game.Logic.Sheet.First:4", "Goods from file:1"]),
    });
    expect(nested.totalFiles).toBe(2);
  });

  it("keeps a long list short unless a number is asked for, and counts every file", async () => {
    const users = await usersOf("Clock");
    expect(users).toMatchObject({ totalFiles: READERS, totalReferences: READERS + 1, omittedFiles: READERS - 8 });
    expect(users.files).toHaveLength(8);
    // The file with two references comes first; both are on one line.
    expect(users.files[0]).toMatchObject({
      path: "Read/Reader07.cs",
      references: 2,
      uses: [{ member: "Now", lines: [4], omittedLines: 0 }],
    });
    expect(users.totalMentions).toBe(HOLDERS);
    expect(users.mentions).toHaveLength(6);
    expect(users.mentions[0]).toEqual({ path: "Hold/Holder00.cs", line: 4, text: "private readonly Clock Time;" });

    const all = await usersOf("Clock", { maxUserFiles: 100 });
    expect(all.files).toHaveLength(READERS);
    expect(all.omittedFiles).toBe(0);
    expect(all.mentions).toHaveLength(HOLDERS);
    expect(all.totalMentions).toBe(HOLDERS);

    const none = await usersOf("Clock", { maxUserFiles: 0 });
    expect(none).toMatchObject({ files: [], omittedFiles: READERS, totalMentions: HOLDERS, mentions: [] });
  });

  it("lists the first lines of a symbol that uses it often", async () => {
    const directory = await fixture({
      "Core/Log.cs": inNamespace("Game.Core", "public static class Log {", "  public static void Write() { }", "}"),
      "Logic/Chatty.cs": inNamespace(
        "Game.Core",
        "public class Chatty {",
        "  public void Run() {",
        ...Array.from({ length: 7 }, () => "    Log.Write();"),
        "  }",
        "}",
      ),
    });
    const library = await traceProjectStructure(directory, "Log", "incoming", 1);
    expect(library.users?.[0]?.files).toEqual([{
      path: "Logic/Chatty.cs",
      references: 7,
      uses: [{
        member: "Write",
        symbolId: "Logic/Chatty.cs#method:Game.Core.Chatty.Run",
        symbolName: "Game.Core.Chatty.Run",
        lines: [4, 5, 6, 7],
        omittedLines: 3,
      }],
    }]);
    // The compact form says so behind the lines, and then needs no count of its own.
    expect((await agentTrace(directory, "Log")).trace.users?.[0]?.files).toEqual([
      { path: "Logic/Chatty.cs", uses: { Write: ["Game.Core.Chatty.Run:4,5,6,7+3"] } },
    ]);
  });

  it("finds an attribute by the name that code writes, and a type that is only read", async () => {
    const route = await usersOf("RouteAttribute");
    expect(route.totalFiles + (route.totalMentions ?? 0)).toBe(1);
    expect([...route.files, ...route.mentions].map((file) => file.path)).toEqual(["Logic/Routed.cs"]);

    // `engine.Mode` is a property of another class, and `Game.Core.Mode` is the enum.
    const mode = await usersOf("Game.Core.Mode");
    expect(mode.totalFiles).toBe(0);
    expect(mode.mentions.map((mention) => mention.path)).toEqual(["Logic/Driver.cs", "Logic/Far.cs"]);
    expect(mode.totalMentions).toBe(2);
  });

  it("does not count the text where another type has the name", async () => {
    const users = await usersOf("Game.Core.Entry");
    expect(users).toMatchObject({ totalFiles: 0, totalMentions: null, mentions: [] });
    // A namespace is no type, and its import does not name one.
    expect(await usersOf("Game.Core.Audio")).toMatchObject({ totalFiles: 0, totalMentions: 0, mentions: [] });
  });

  it("answers with zeros for a type that no file uses", async () => {
    expect(await usersOf("Lonely")).toEqual({
      of: "Game.Core.Lonely",
      symbolId: "Core/Lonely.cs#class:Game.Core.Lonely",
      totalFiles: 0,
      totalReferences: 0,
      files: [],
      omittedFiles: 0,
      totalMentions: 0,
      mentions: [],
    });
  });

  it("reads Lua tables, TypeScript classes, and types that share a name across files", async () => {
    const bag = await usersOf("Bag");
    expect(bag).toMatchObject({ of: "Bag", totalFiles: 1, totalReferences: 2, totalMentions: 1 });
    expect(usesByFile(bag)).toEqual({ "lua/Panel.lua": ["Open from Panel.Show:3", "Count from Panel.Show:4"] });
    expect(bag.mentions).toEqual([{ path: "lua/Views.lua", line: 2, text: 'Views.List = { "Bag" }' }]);

    const basket = await usersOf("Basket");
    expect(basket.totalFiles).toBe(1);
    expect(basket.files[0]?.path).toBe("web/shop.ts");

    // In Python a class is known by its file, so these are two types.
    const { users } = await trace("Row");
    expect(users?.map(({ of, symbolId }) => [of, symbolId])).toEqual([
      ["Row", "tools/one.py#class:Row"],
      ["Row", "tools/two.py#class:Row"],
    ]);
    // The compact form names a type by its id where its name is not enough.
    expect((await agentTrace(root, "Row")).trace.users?.map((answer) => answer.of))
      .toEqual(["tools/one.py#class:Row", "tools/two.py#class:Row"]);
  });

  it("answers when the callers of a type are asked for, and for nothing else", async () => {
    expect(await trace("Game.Tables")).not.toHaveProperty("users");
    expect(await trace("ShopData.Count")).not.toHaveProperty("users");
    expect(await trace("NoSuchType")).not.toHaveProperty("users");
    expect(await traceProjectStructure(root, "ShopData", "outgoing", 1)).not.toHaveProperty("users");
    expect(await traceProjectStructure(root, "ShopData", "both", 0)).not.toHaveProperty("users");
    expect((await traceProjectStructure(root, "ShopData", "incoming", 1)).users).toHaveLength(1);
    // Names that are asked for together share one list.
    const together = await trace("Clock", { also: ["ShopData"], maxUserFiles: 4 });
    expect(together.users?.map((users) => [users.of, users.files.length, users.totalFiles])).toEqual([
      ["Game.Core.Clock", 2, READERS],
      ["Game.Tables.ShopData", 2, 4],
    ]);
  });

  it("reads the same references from memory and from the database", async () => {
    const memory = createMemoryIndexReader((await buildStructuralIndex(root)).index);
    await withStructuralIndex(root, { repairStale: false }, (reader) => {
      for (const query of ["ShopData", "ShopData.Goods", "Clock", "Entry", "Bag", "Row", "Basket", "Lonely"]) {
        const known = ({ users, omittedTypes }: ReturnType<typeof typeUsers>) =>
          [omittedTypes, ...users.map(({ naming, ...rest }) => rest)];
        expect(known(typeUsers(reader, resolveSymbolQuery(reader, query))), query)
          .toEqual(known(typeUsers(memory, resolveSymbolQuery(memory, query))));
      }
    });
  });
});

describe("the users of a type in a read that does not refresh", () => {
  it("counts a file that changed since and says that it was not read", async () => {
    const directory = await fixture({
      "Core/Seat.cs": inNamespace("Game.Core", "public class Seat {", "  public static int Row() { return 1; }", "}"),
      "Logic/Calls.cs": inNamespace("Game.Core", "public class Calls {", "  public int A() { return Seat.Row(); }", "}"),
      "Logic/Holds.cs": inNamespace("Game.Core", "public class Holds {", "  private Seat first;", "}"),
      "Logic/Edited.cs": inNamespace("Game.Core", "public class Edited {", "  private Seat second;", "}"),
    });
    await writeFile(join(directory, "Logic/Edited.cs"), "// Nothing is left of it.\n", "utf8");

    const stored = await traceProjectStructure(directory, "Seat", "incoming", 1, false, { repairStale: false });
    expect(stored.users?.[0]).toMatchObject({
      totalFiles: 1,
      totalMentions: 2,
      mentions: [{ path: "Logic/Holds.cs" }],
    });
    expect(stored.staleFiles).toEqual(["Logic/Edited.cs"]);
    const compact = await agentTrace(directory, "Seat", { repairStale: false });
    expect(compact.trace.users?.[0]).toMatchObject({ totalMentions: 2, omittedMentions: 1 });
    expect(compact).toMatchObject({ staleFiles: ["Logic/Edited.cs"] });

    // With the refresh the file is read again and names it no more.
    const fresh = await traceProjectStructure(directory, "Seat", "incoming", 1);
    expect(fresh.users?.[0]?.totalMentions).toBe(1);
    expect(fresh).not.toHaveProperty("staleFiles");
  });
});

describe("the users of a type in the answers of the command and the server", () => {
  async function call(args: Record<string, unknown>) {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-type-users-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "semantic_trellis_trace");
    expect(tool?.description).toContain("`users`");
    const answer = await client.callTool({ name: "semantic_trellis_trace", arguments: args });
    expect(answer.isError).not.toBe(true);
    return answer.structuredContent as ReturnType<typeof structuralTraceOutputSchema.parse>;
  }

  async function print(...args: string[]): Promise<string[]> {
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
    expect(await runCli(args, io)).toBe(0);
    return lines;
  }

  it("gives an agent each file once, with the uses under their member", async () => {
    const [printed] = await print("trace", "ShopData", root, "--agent");
    const command = JSON.parse(printed ?? "") as Awaited<ReturnType<typeof agentTrace>>;
    expect(command.trace.users).toEqual([{
      of: "Game.Tables.ShopData",
      totalFiles: 4,
      totalReferences: 13,
      files: [
        {
          path: "Logic/Sheet.cs",
          uses: {
            "Goods.Price": ["Game.Logic.Sheet.First:4", "Game.Logic.Sheet.Both:6,7"],
            "Goods.All": ["Game.Logic.Sheet.Both:7"],
            Goods: ["file:1"],
          },
        },
        { path: "Logic/Alias.cs", uses: { Count: ["Game.Logic.Alias.Run:4"], ShopData: ["file:1"] } },
        { path: "Logic/Named.cs", uses: { Title: ["Game.Logic.Named.Run:4"] } },
        {
          path: "Logic/Tests/AliasTests.cs",
          // Given where the file holds more references than the listed lines.
          references: 5,
          uses: {
            Count: ["A:4", "B:5", "C:6", "D:7"].map((use) => `Game.Logic.Tests.AliasTests.${use}`),
          },
        },
      ],
      totalMentions: 1,
      mentions: [{ path: "Logic/Limit.cs", line: 4, text: "public int Most = ShopData.Goods.Limit;" }],
    }]);
    // The server answers with the same, and its schema knows every field.
    const answer = await call({ query: "ShopData" });
    expect(answer.trace.users).toEqual(command.trace.users);
    expect(structuralTraceOutputSchema.strict().parse(command).trace.users).toEqual(command.trace.users);
  });

  it("lists as many files as a limit says", async () => {
    const [few] = (await call({ query: "Clock", includeBody: false })).trace.users ?? [];
    expect(few).toMatchObject({ totalFiles: READERS, omittedFiles: READERS - 8, omittedMentions: HOLDERS - 6 });
    const [more] = (await call({ query: "Clock", includeBody: false, limit: 20 })).trace.users ?? [];
    expect(more?.files).toHaveLength(20);
    expect(more?.mentions).toHaveLength(20);
    const command = await agentTrace(root, "Clock", { includeBody: false, limit: 20 });
    expect(command.trace.users).toEqual([more]);
    // A name of two types has no count of the files that only name it.
    const [shared] = (await call({ query: "Game.Core.Entry" })).trace.users ?? [];
    expect(shared).toEqual({ of: "Game.Core.Entry", totalFiles: 0, totalReferences: 0, files: [] });
  });

  it("prints them", async () => {
    const shop = await print("trace", "ShopData", root);
    expect(shop).toContain(
      "Users of Tables/ShopData.cs#class:Game.Tables.ShopData, by a reference to it or to a member: 13 references in 4 files.",
    );
    expect(shop).toContain("  Logic/Named.cs · 1 · Title from Game.Logic.Named.Run L4");
    expect(shop).toContain("Files that only name it: 1.");
    expect(shop).toContain("  Logic/Limit.cs:L4 · public int Most = ShopData.Goods.Limit;");

    const clock = await print("trace", "Clock", root);
    expect(clock).toContain(
      "Users of Core/Clock.cs#class:Game.Core.Clock, by a reference to it or to a member: " +
        `${READERS + 1} references in ${READERS} files (8 listed).`,
    );
    expect(clock).toContain(`Files that only name it: ${HOLDERS} (6 listed).`);
    expect(await print("trace", "Game.Core.Entry", root)).toContain(
      "Other types are named like Game.Core.Entry, so files that only name it are not counted.",
    );
    const json = JSON.parse((await print("trace", "ShopData", root, "--json")).join("\n")) as { users: TraceTypeUsers[] };
    expect(json.users[0]?.totalFiles).toBe(4);
  });
});
