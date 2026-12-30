import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentBridges, agentConfigQuery } from "../src/application/agent-read.js";
import {
  buildStructuralIndex,
  initializeProject,
  queryProjectConfig,
  queryStructuralBridges,
  withStructuralIndex,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { configTableWords } from "../src/domain/config-tables.js";
import { bridgesOutputSchema, queryConfigOutputSchema } from "../src/mcp/schemas.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";
import { createMemoryIndexReader } from "../src/structural/memory-index.js";
import { typesNamedAfterTable } from "../src/structural/table-types.js";

const inNamespace = (name: string, ...lines: string[]): string =>
  [`namespace ${name} {`, ...lines.map((line) => `  ${line}`), "}", ""].join("\n");

const FILES: Record<string, string> = {
  // A class that a generator made from a workbook, in one file for each sheet.
  "Tables/ShopItemData.Goods.cs": inNamespace(
    "Game.Tables",
    "public static partial class ShopItemData {",
    "  public static class Goods { public static int Price(int id) { return id; } }",
    "}",
  ),
  "Tables/ShopItemData.Boxes.cs": inNamespace(
    "Game.Tables",
    "public static partial class ShopItemData {",
    "  public static class Boxes { public static int Size(int id) { return id; } }",
    "}",
  ),
  // Another generator makes another class of the same table.
  "Battle/ShopItemConfig.cs": inNamespace("Game.Battle", "public static class ShopItemConfig {", "  public static int Row(int id) { return id; }", "}"),
  "Logic/Buy.cs": [
    "using Cfg = Game.Tables.ShopItemData;",
    inNamespace("Game.Logic", "public class Buy {", "  public int Run() { return Cfg.Goods.Price(1); }", "}"),
  ].join("\n"),
  "Logic/Open.cs": [
    "using Game.Tables;",
    inNamespace("Game.Logic", "public class Open {", "  public int Run() { return ShopItemData.Boxes.Size(1); }", "}"),
  ].join("\n"),
  "Logic/Fight.cs": [
    "using Game.Battle;",
    inNamespace("Game.Logic", "public class Fight {", "  public int Run() { return ShopItemConfig.Row(1); }", "}"),
  ].join("\n"),
  // They carry the name and are no table: nothing uses the class, and the
  // others lie inside a class or are an enum.
  "Logic/ShopItem.cs": inNamespace("Game.Logic", "public class ShopItem { }"),
  "Logic/Shelf.cs": inNamespace("Game.Logic", "public class Shelf {", "  public class ShopItem { }", "}"),
  "Logic/Kinds.cs": inNamespace("Game.Logic", "public enum WeatherData { Rain, Sun }"),
  // A table that is also in the index, and one that Lua code reads.
  "design/weather_day.csv": "id,name\n1,rain\n2,sun\n",
  "Tables/WeatherDayData.cs": inNamespace("Game.Tables", "public static class WeatherDayData {", "  public static int First() { return 1; }", "}"),
  "design/reward.csv": "id,name\n1,coin\n",
  "Tables/RewardData.cs": inNamespace("Game.Tables", "public static class RewardData { }"),
  "lua/reward.lua": "local M = {}\nfunction M.Give(id)\n  return Config.Reward[id]\nend\nreturn M\n",
};

const SHOP = "Game.Tables.ShopItemData";
const BATTLE = "Game.Battle.ShopItemConfig";

let root: string;
const clients: Client[] = [];
const temporaryRoots: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "semantic-trellis-table-types-"));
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

describe("the words of a table name", () => {
  it.each([
    ["shop_item", "shop item"],
    ["ShopItem", "shop item"],
    ["shopItemData", "shop item"],
    ["CfgShopItem", "shop item"],
    ["data_shop_item", "shop item"],
    ["TbShopItem", "shop item"],
    ["TBShopItem", "shop item"],
    ["Table_ShopItemConfig", "shop item"],
    ["SHOP_ITEM", "shop item"],
    ["HarborConstDataConfig", "harbor const"],
    ["UIPanel2D", "ui panel2 d"],
    // No name is made of such words alone, and none loses a part of a word.
    ["DataTable", "table"],
    ["Data", "data"],
    ["Database", "database"],
    ["metadata", "metadata"],
    ["", ""],
  ])("of %s: %s", (name, words) => {
    expect(configTableWords(name).join(" ")).toBe(words);
  });
});

describe("the types that carry the name of a table", () => {
  it("finds them in every spelling, by the file, and by the Lua table that holds it", async () => {
    await withStructuralIndex(root, { repairStale: false }, (reader) => {
      const named = (written: string) => typesNamedAfterTable(reader, written).types.map((type) => type.qualifiedName);
      const all = [BATTLE, SHOP, "Game.Logic.ShopItem"];
      for (const written of ["shop_item", "ShopItem", "shopitem", "SHOP_ITEM", "shop_item.xlsx", "Config.ShopItem", "design/shop_item.csv"]) {
        expect(named(written), written).toEqual(all);
      }
      // The class that was asked for by its own name comes first.
      expect(named("ShopItemData")).toEqual([SHOP, BATTLE, "Game.Logic.ShopItem"]);
      expect(named("CfgShopItem")).toEqual(all);
      // One sheet, by the path of its data and as Lua code reads it.
      for (const written of ["shop_item/goods", "Config.ShopItem.data_goods", "ShopItemData.Goods", "shop_item.goods.bytes", "goods"]) {
        expect(named(written), written).toEqual([`${SHOP}.Goods`]);
      }
      // A sheet or a field that no type carries leaves the table.
      expect(named("shop_item/hats")).toEqual(all);
      expect(named("shop_item.goods.price")).toEqual([`${SHOP}.Goods`]);
      for (const written of ["", ".", "shop", "item", "hats", "weather"]) expect(named(written), written).toEqual([]);
      // Those inside a class are left out where others are not, and counted.
      expect(typesNamedAfterTable(reader, "shop_item").omitted).toBe(1);
      expect(typesNamedAfterTable(reader, "goods").omitted).toBe(0);
    });
  });

  it("finds the same ones in memory and in the database", async () => {
    const memory = createMemoryIndexReader((await buildStructuralIndex(root)).index);
    await withStructuralIndex(root, { repairStale: false }, (reader) => {
      for (const written of ["shop_item", "ShopItemData", "shop_item/goods", "Goods", "nothing"]) {
        expect(typesNamedAfterTable(reader, written), written).toEqual(typesNamedAfterTable(memory, written));
      }
    });
  });
});

describe("an answer about a table that no code reads by its name", () => {
  it("names the classes that carry the name and the files that use them", async () => {
    const bridges = await queryStructuralBridges(root, { target: "shop_item" });
    expect(bridges.entries).toEqual([]);
    expect(bridges.types?.map((type) => [type.of, type.files.map((file) => file.path)])).toEqual([
      [BATTLE, ["Logic/Fight.cs"]],
      [SHOP, ["Logic/Buy.cs", "Logic/Open.cs"]],
    ]);
    // Two carry the name without a user: one class, and one inside a class.
    expect(bridges.omittedTypes).toBe(2);

    const config = await queryProjectConfig(root, { table: "shop_item" });
    expect(config).toMatchObject({ tables: [], rows: [], codeReaders: [] });
    expect(config.types).toEqual(bridges.types);
    expect(config.omittedTypes).toBe(2);
  });

  it("does so where the table itself is in the index too", async () => {
    const config = await queryProjectConfig(root, { table: "weather_day" });
    expect(config.tables).toMatchObject([{ tableName: "weather_day", rowCount: 2 }]);
    // No file uses the class, which is an answer as well.
    expect(config.types).toMatchObject([{ of: "Game.Tables.WeatherDayData", totalFiles: 0, totalMentions: 0 }]);
    expect(await queryProjectConfig(root, { table: "weather_day", rowId: "1" })).toMatchObject({
      rows: [{ rowId: "1" }],
      types: [{ of: "Game.Tables.WeatherDayData" }],
    });
  });

  it("adds nothing where code reads the table, or none was asked for", async () => {
    for (const answer of [
      await queryProjectConfig(root, { table: "reward" }),
      await queryStructuralBridges(root, { target: "Reward" }),
      await queryStructuralBridges(root, { target: "Reward", offset: 5 }),
      await queryProjectConfig(root, { query: "shop_item" }),
      await queryProjectConfig(root),
      await queryStructuralBridges(root),
      // Who sends a protocol is no question about a table.
      await queryStructuralBridges(root, { target: "shop_item", kinds: ["sends_proto"] }),
      await queryStructuralBridges(root, { target: "nothing" }),
      await queryProjectConfig(root, { table: "nothing" }),
    ]) {
      expect(answer).not.toHaveProperty("types");
      expect(answer).not.toHaveProperty("omittedTypes");
      expect(answer).not.toHaveProperty("staleFiles");
    }
    expect(Object.keys(await agentBridges(root, { target: "nothing" }))).toEqual(["kinds", "targetFilter", "entries"]);
    expect(Object.keys(await agentConfigQuery(root, { table: "nothing" })))
      .toEqual(["table", "rowId", "query", "tables", "rows", "codeReaders"]);
  });

  it("names a file that changed since the index was built", async () => {
    const directory = await fixture({
      "Tables/SeatData.cs": inNamespace("Game.Tables", "public static class SeatData {", "  public const int Rows = 4;", "}"),
      "Logic/Hall.cs": inNamespace("Game.Tables", "public class Hall {", "  public int Rows = SeatData.Rows;", "}"),
    });
    await writeFile(join(directory, "Logic/Hall.cs"), "// It reads nothing now.\n", "utf8");
    const stored = await queryStructuralBridges(directory, { target: "seat", repairStale: false });
    expect(stored).toMatchObject({ types: [{ totalMentions: 1, mentions: [] }], staleFiles: ["Logic/Hall.cs"] });
    expect(await agentConfigQuery(directory, { table: "seat", repairStale: false })).toMatchObject({
      types: [{ totalMentions: 1, omittedMentions: 1 }],
      staleFiles: ["Logic/Hall.cs"],
    });
    expect(await queryStructuralBridges(directory, { target: "seat" })).toMatchObject({ types: [{ totalMentions: 0 }] });
  });

  it("tells an agent what to read next, the same from the command and the server", async () => {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-table-types-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    const tools = (await client.listTools()).tools;
    for (const [command, option, tool, schema] of [
      ["bridges", "target", "semantic_trellis_bridges", bridgesOutputSchema],
      ["query-config", "table", "semantic_trellis_query_config", queryConfigOutputSchema],
    ] as const) {
      expect(tools.find((candidate) => candidate.name === tool)?.description, tool).toContain("`types`");
      const lines: string[] = [];
      const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
      expect(await runCli([command, root, `--${option}`, "shop_item", "--agent"], io)).toBe(0);
      const printed = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
      expect(printed.hint, command).toContain("`trace` one by its name");
      expect(printed.types).toEqual([
        {
          of: BATTLE,
          totalFiles: 1,
          totalReferences: 1,
          files: [{ path: "Logic/Fight.cs", uses: { Row: ["Game.Logic.Fight.Run:4"] } }],
          totalMentions: 0,
          mentions: [],
        },
        {
          of: SHOP,
          totalFiles: 2,
          totalReferences: 3,
          files: [
            { path: "Logic/Buy.cs", uses: { "Goods.Price": ["Game.Logic.Buy.Run:4"], ShopItemData: ["file:1"] } },
            { path: "Logic/Open.cs", uses: { "Boxes.Size": ["Game.Logic.Open.Run:4"] } },
          ],
          totalMentions: 0,
          mentions: [],
        },
      ]);
      expect(printed.omittedTypes).toBe(2);
      const answer = await client.callTool({ name: tool, arguments: { [option]: "shop_item" } });
      expect(answer.structuredContent, tool).toEqual(printed);
      expect(schema.strict().parse(printed)).toEqual(printed);
    }
  });

  it("prints them", async () => {
    for (const args of [["bridges", root, "--target", "shop_item"], ["query-config", root, "--table", "shop_item"]]) {
      const lines: string[] = [];
      const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
      expect(await runCli(args, io)).toBe(0);
      expect(lines).toContain(
        "No code reads a table by the name shop_item. " +
          "Classes that carry it, as classes generated from tables do (2 more not listed):",
      );
      expect(lines).toContain(
        `Users of Tables/ShopItemData.Boxes.cs#class:${SHOP}, by a reference to it or to a member: 3 references in 2 files.`,
      );
      expect(lines).toContain("  Logic/Open.cs · 1 · Boxes.Size from Game.Logic.Open.Run L4");
      expect(lines.at(-1)).toBe("For the members and the source of one: strellis trace <class>.");
    }
  });
});
