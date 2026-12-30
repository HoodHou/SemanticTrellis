import { describe, expect, it } from "vitest";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import type { FileContribution, StructuralSymbolKind } from "../src/domain/structural.js";
import { createDefaultLanguageRegistry } from "../src/structural/registry.js";
import { resolveStructuralGraph } from "../src/structural/resolver.js";

describe("Lua language adapter", () => {
  it("extracts modules, functions, table methods, callbacks, requires, and invokes", () => {
    const contribution = new LuaLanguageAdapter().extract({
      path: "pkg/service.lua",
      hash: "service",
      source: `local M = {}
local function helper(value, ...)
  return value
end

function M.run(value)
  return helper(value)
end

function M:stop(reason)
  self.reason = reason
end

M.fetch = function(url, timeout)
  return client:get(url, timeout)
end

register("event", function(ctx)
  return M.run(ctx)
end)

local dependency = require("pkg.mod")
return M
`,
    });

    expect(contribution.language).toBe("lua");
    expect(contribution.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName])).toEqual(
      expect.arrayContaining([
        ["file", "pkg/service.lua"],
        ["module", "M"],
        ["function", "helper"],
        ["method", "M.run"],
        ["method", "M.stop"],
        ["method", "M.fetch"],
        ["callback", 'register "event"'],
      ]),
    );
    expect(contribution.symbols.find((symbol) => symbol.qualifiedName === "helper")?.callArity)
      .toEqual({ min: 1, max: null });
    expect(contribution.symbols.find((symbol) => symbol.qualifiedName === "M.stop")?.callArity)
      .toEqual({ min: 1, max: 1 });
    const callback = contribution.symbols.find(
      (symbol) => symbol.qualifiedName === 'register "event"',
    );
    expect(contribution.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "import", targetName: "pkg.mod" }),
        expect.objectContaining({
          kind: "invoke",
          targetName: "helper",
          targetQualifier: null,
          argumentCount: 1,
        }),
        expect.objectContaining({
          kind: "invoke",
          targetName: "get",
          targetQualifier: "client.get",
          argumentCount: 2,
        }),
        expect.objectContaining({
          kind: "invoke",
          targetName: "run",
          targetQualifier: "M.run",
          ownerSymbolId: callback?.id,
        }),
      ]),
    );
    expect(contribution.diagnostics).toEqual([]);
    expect(new LuaLanguageAdapter().extract({
      path: "pkg/comments.lua",
      hash: "comments",
      source: "--\nlocal value = 1\n",
    }).diagnostics).toEqual([]);
  });

  it("resolves require modules, local table methods, and self-scoped invokes conservatively", () => {
    const adapter = new LuaLanguageAdapter();
    const dependency = adapter.extract({
      path: "src/pkg/mod.lua",
      hash: "dependency",
      source: `local Mod = {}
function Mod.work(value) return value end
return Mod
`,
    });
    const service = adapter.extract({
      path: "src/service.lua",
      hash: "service",
      source: `local dependency = require("pkg.mod")
local M = {}
local function helper(value) return value end
function M:run(value)
  self:stop()
  dependency.work(value)
  return helper(value)
end
function M:stop() return nil end
local function build() return M.run(1) end
return M
`,
    });
    const resolved = resolveStructuralGraph({
      [dependency.path]: dependency,
      [service.path]: service,
    });
    const stop = service.symbols.find((symbol) => symbol.qualifiedName === "M.stop");
    const run = service.symbols.find((symbol) => symbol.qualifiedName === "M.run");
    const helper = service.symbols.find((symbol) => symbol.qualifiedName === "helper");

    expect(resolved.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "import", to: `${dependency.path}#file` }),
        expect.objectContaining({ kind: "invoke", to: stop?.id }),
        expect.objectContaining({ kind: "invoke", to: run?.id }),
        expect.objectContaining({ kind: "invoke", to: helper?.id }),
      ]),
    );
    expect(resolved.metrics.unknownReceiverReferences).toBe(1);
  });

  it("keeps reference identity stable across line moves and reports recoverable errors", () => {
    const adapter = new LuaLanguageAdapter();
    const source = "local function run() return helper() end\n";
    const before = adapter.extract({ path: "pkg/run.lua", hash: "before", source });
    const after = adapter.extract({
      path: "pkg/run.lua",
      hash: "after",
      source: `-- inserted header\n${source}`,
    });
    expect(after.references.map((reference) => reference.id)).toEqual(
      before.references.map((reference) => reference.id),
    );
    expect(after.references[0]?.line).toBe((before.references[0]?.line ?? 0) + 1);

    const broken = adapter.extract({
      path: "pkg/broken.lua",
      hash: "broken",
      source: "function M.run(\n  return 1\n",
    });
    expect(broken.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "lua-parse-error", path: "pkg/broken.lua" }),
      ]),
    );
  });

  it("records what code reads of the configuration tables that a project keeps in one table", () => {
    const reads = (source: string): Array<[string | null, number]> => new LuaLanguageAdapter()
      .extract({ path: "lua/shop.lua", hash: "shop", source })
      .references.filter((reference) => reference.kind === "reads_config")
      .map((reference) => [reference.targetQualifier, reference.line]);

    expect(reads([
      "local function price(id)",
      "  local all = Config.ShopItem",
      "  local row = Config.ShopItem.prices[id].coin",
      "  if Config.Boxes and Config.Boxes.list and Config.Boxes.list[id] then return Config.Boxes.size end",
      "  for _, box in pairs(Tables . Boxes . list) do row = box end",
      "  return Cfg.Goods.get(id), Cfg.Goods:first(), #Config.Goods.list",
      "end",
    ].join("\n"))).toEqual([
      ["config::Config.ShopItem", 2],
      ["config::Config.ShopItem.prices", 3],
      ["config::Config.Boxes.list", 4],
      ["config::Config.Boxes.size", 4],
      ["config::Tables.Boxes.list", 5],
      ["config::Cfg.Goods.get", 6],
      ["config::Cfg.Goods.first", 6],
      ["config::Config.Goods.list", 6],
    ]);

    // A function of the namespace, a value written to it, a field of another
    // table, a name computed at run time, a comment, and a text read nothing.
    expect(reads([
      "function Config.Reset() end",
      "function Config.ShopItem.first() end",
      "local item = Config.Get(\"shop\")",
      "Config.ShopItem.sale = true",
      "local other = M.Config.ShopItem or self.Config.ShopItem",
      "local named = Config[name] or Config[\"ShopItem\"]",
      "-- Config.ShopItem.prices",
      "local text = \"Config.ShopItem.prices\"",
    ].join("\n"))).toEqual([]);

    // The file that makes a table names it on its own lines.
    expect(reads([
      "Config = Config or {}",
      "Config.ShopItem = Config.ShopItem or {}",
      "local ShopItem = Config.ShopItem",
      "ShopItem.prices = { Config.ShopItem.base, Config.Goods.list }",
    ].join("\n"))).toEqual([["config::Config.Goods.list", 4]]);
  });

  it("leads a read of a table to a table, and never to a class of the same name", () => {
    const lua = new LuaLanguageAdapter().extract({
      path: "lua/user.lua",
      hash: "user",
      source: "local function use(id)\n  local a = Config.Skill.list[id]\n  return data_buff.get(id), GetConfig(\"Hero\")\nend\n",
    });
    const symbol = (path: string, kind: StructuralSymbolKind, name: string): FileContribution => ({
      path,
      hash: path,
      sourceSize: 1,
      sourceMtimeMs: 0,
      language: "test",
      extractorVersion: "test",
      symbols: [{
        id: `${path}#${kind}:${name}`, path, name, qualifiedName: name, kind,
        span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
        signature: name, parentId: null, callArity: null, partial: false,
      }],
      references: [],
      diagnostics: [],
    });
    const targets = (...others: FileContribution[]): string[] =>
      resolveStructuralGraph(Object.fromEntries([lua, ...others].map((file) => [file.path, file])))
        .edges.filter((edge) => edge.kind === "reads_config").map((edge) => edge.to).sort();

    expect(targets(
      symbol("cs/Skill.cs", "class", "Skill"),
      symbol("cs/Hero.cs", "class", "Hero"),
      symbol("lua/Skill.lua", "class", "Skill"),
      symbol("lua/data_buff.lua", "module", "data_buff"),
    )).toEqual(["lua/data_buff.lua#module:data_buff"]);
    expect(targets(
      symbol("cs/Skill.cs", "class", "Skill"),
      symbol("data/Skill.csv", "sheet", "Skill"),
      symbol("data/Hero.csv", "sheet", "Hero"),
    )).toEqual(["data/Hero.csv#sheet:Hero", "data/Skill.csv#sheet:Skill"]);
  });

  it("registers .lua files", () => {
    expect(createDefaultLanguageRegistry().adapterFor("scripts/service.lua")?.id).toBe("lua");
  });
});
