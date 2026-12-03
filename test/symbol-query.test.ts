import { describe, expect, it } from "vitest";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type FileContribution,
  type StructuralIndex,
} from "../src/domain/structural.js";
import { resolveSymbolQuery, traceStructuralGraph } from "../src/structural/queries.js";
import { resolveStructuralEdges, resolveStructuralGraph } from "../src/structural/resolver.js";

const lua = new LuaLanguageAdapter();
const csharp = new CSharpLanguageAdapter();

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

const proxy = lua.extract({
  path: "lua/net/Proxy.lua",
  hash: "proxy",
  source: [
    "Proxy = {}",
    "function Proxy:Bind(id, resend, network) end",
    "function Proxy:Receive(id) end",
  ].join("\n"),
});
const api = csharp.extract({
  path: "Assets/Scripts/Api.cs",
  hash: "api",
  source: `namespace Game.Host {
    public class Api { public static int Handle(int code) { return 0; } public int State() { return 0; } }
    public class Other { public int State() { return 1; } }
  }`,
});

describe("symbol queries", () => {
  const index = indexOf([proxy, api]);
  const ids = (query: string): string[] => resolveSymbolQuery(index, query).map((symbol) => symbol.id);

  it("reads a Lua method written with its colon", () => {
    expect(ids("Proxy:Receive")).toEqual(["lua/net/Proxy.lua#method:Proxy.Receive"]);
    expect(ids("Proxy.Receive")).toEqual(["lua/net/Proxy.lua#method:Proxy.Receive"]);
  });

  it("reads the end of a qualified name", () => {
    expect(ids("Api.Handle")).toEqual(["Assets/Scripts/Api.cs#method:Game.Host.Api.Handle"]);
    expect(ids("Host.Api.Handle")).toEqual(["Assets/Scripts/Api.cs#method:Game.Host.Api.Handle"]);
    // The end must be whole parts of the name.
    expect(ids("pi.Handle")).toEqual([]);
    // A bare name still finds every symbol of that name.
    expect(ids("State")).toEqual([
      "Assets/Scripts/Api.cs#method:Game.Host.Api.State",
      "Assets/Scripts/Api.cs#method:Game.Host.Other.State",
    ]);
  });

  it("reads an id whose name leaves out the namespace", () => {
    expect(ids("Assets/Scripts/Api.cs#method:Api.Handle")).toEqual([
      "Assets/Scripts/Api.cs#method:Game.Host.Api.Handle",
    ]);
    expect(ids("Assets/Scripts/Api.cs#method:State")).toHaveLength(2);
    // The path and the kind an id states are kept.
    expect(ids("Assets/Scripts/Other.cs#method:Api.Handle")).toEqual([]);
    expect(ids("Assets/Scripts/Api.cs#class:Api.Handle")).toEqual([]);
  });

  it("lets a trace start from any of these forms", () => {
    for (const query of ["Proxy:Receive", "Api.Handle", "Assets/Scripts/Api.cs#method:Api.Handle"]) {
      expect(traceStructuralGraph(index, query, "both", 1).found, query).toBe(true);
    }
    const missing = traceStructuralGraph(index, "Proxy:Missing", "both", 1);
    expect(missing.found).toBe(false);
  });
});

describe("Lua calls that pass fewer arguments than a method declares", () => {
  const host = csharp.extract({
    path: "Assets/Scripts/HostProxy.cs",
    hash: "host",
    source: "public class HostProxy { protected void Bind(ushort code) {} public static void OnlyHere(int code) {} }",
  });

  function edgesOf(source: string): string[] {
    const caller = lua.extract({ path: "lua/module/GiftProxy.lua", hash: "gift", source });
    const from = new Set(caller.symbols.map((symbol) => symbol.id));
    return resolveStructuralEdges({ [proxy.path]: proxy, [host.path]: host, [caller.path]: caller })
      .filter((edge) => from.has(edge.from))
      .map((edge) => edge.to);
  }

  it("resolves the call to the Lua method and not to a host method of the same name", () => {
    // `Bind` declares three parameters and is called with one; the host has a
    // `Bind` that takes exactly one.
    const targets = edgesOf(`
GiftProxy = {}
function GiftProxy:Init()
  self:Bind(16858)
  Proxy.Bind(self, 16859)
end
`);

    expect(targets).toEqual([
      "lua/net/Proxy.lua#method:Proxy.Bind",
      "lua/net/Proxy.lua#method:Proxy.Bind",
    ]);
  });

  it("prefers the declaration that takes exactly the arguments passed", () => {
    const pair = lua.extract({
      path: "lua/net/Pair.lua",
      hash: "pair",
      source: "Pair = {}\nfunction Pair:Receive(id, extra) end\n",
    });
    const caller = lua.extract({
      path: "lua/module/Caller.lua",
      hash: "caller",
      source: "Caller = {}\nfunction Caller:Run()\n  self:Receive(1)\n  self:Receive(1, 2)\nend\n",
    });
    const targets = resolveStructuralEdges({
      [proxy.path]: proxy,
      [pair.path]: pair,
      [caller.path]: caller,
    })
      .filter((edge) => edge.from.startsWith("lua/module/Caller.lua"))
      .sort((left, right) => left.line - right.line)
      .map((edge) => [edge.line, edge.to]);

    // One argument: `Proxy:Receive(id)` takes exactly one, `Pair:Receive` would lose one.
    // Two arguments: only `Pair:Receive(id, extra)` can take them.
    expect(targets).toEqual([
      [3, "lua/net/Proxy.lua#method:Proxy.Receive"],
      [4, "lua/net/Pair.lua#method:Pair.Receive"],
    ]);
  });

  it("does not take a call on a field of self for a call on self", () => {
    const view = lua.extract({
      path: "lua/module/View.lua",
      hash: "view",
      source: [
        "View = {}",
        "function View:Receive(id, extra) end",
        "function View:Run()",
        "  self.item:Receive(1)",
        "  self:Receive(1)",
        "end",
      ].join("\n"),
    });
    const targets = resolveStructuralEdges({ [proxy.path]: proxy, [view.path]: view })
      .filter((edge) => edge.from === "lua/module/View.lua#method:View.Run")
      .sort((left, right) => left.line - right.line)
      .map((edge) => [edge.line, edge.to]);

    expect(targets).toEqual([
      // `item` holds something else. The method of this table that happens to
      // share the name is not looked at; the one declaration that takes
      // exactly one argument is found by its name.
      [4, "lua/net/Proxy.lua#method:Proxy.Receive"],
      // A call on self is the method of this table, with one parameter left out.
      [5, "lua/module/View.lua#method:View.Receive"],
    ]);
  });

  it("still reaches the host for a name that no Lua declaration answers, and counts too many arguments", () => {
    const targets = edgesOf(`
GiftProxy = {}
function GiftProxy:Init()
  OnlyHere(1)
  Proxy.Receive(self, 1, 2, 3)
end
`);

    expect(targets).toEqual(["Assets/Scripts/HostProxy.cs#method:HostProxy.OnlyHere"]);
  });
});
