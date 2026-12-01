import { describe, expect, it } from "vitest";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import type { FileContribution } from "../src/domain/structural.js";
import { resolveStructuralEdges } from "../src/structural/resolver.js";

const lua = new LuaLanguageAdapter();

function extract(source: string, path = "lua/module/bridge.lua"): FileContribution {
  return lua.extract({ path, hash: path, source });
}

/** The qualifier of each call, by the name of the function called. */
function qualifiers(contribution: FileContribution): Record<string, string | null> {
  return Object.fromEntries(
    contribution.references
      .filter((reference) => reference.kind === "invoke")
      .map((reference) => [reference.targetName, reference.targetQualifier]),
  );
}

describe("Lua calls on a type of the C# host", () => {
  it("qualifies a call with the host type its receiver holds", () => {
    const calls = qualifiers(extract(`
local Api = CS.Game.Host.Api
local guarded = CS ~= nil and CS.Game ~= nil and CS.Game.Host or nil
Alias = CS.Game.Alias
local M = {}
M.cached = (CS.Game.Host).Cache

function M:Use()
  CS.Game.Host.Api.Direct()
  Api.ViaLocal()
  Api:ViaLocalMethod()
  guarded.Api.ViaGuard()
  Alias.ViaGlobal()
  M.cached.ViaField()
  self.view = CS.Game.View
  self.view.ViaSelf()
  local made = CS.Game.Builder()
  made:ViaConstruction()
  local later
  later = CS.Game.Late
  later.ViaLaterAssignment()
  local inner = function() return Api.ViaUpvalue() end
end
`));

    expect(calls).toMatchObject({
      Direct: "cs::Game.Host.Api.Direct",
      ViaLocal: "cs::Game.Host.Api.ViaLocal",
      ViaLocalMethod: "cs::Game.Host.Api.ViaLocalMethod",
      ViaGuard: "cs::Game.Host.Api.ViaGuard",
      // A global is not followed: any file may assign it.
      ViaGlobal: "Alias.ViaGlobal",
      ViaField: "cs::Game.Host.Cache.ViaField",
      ViaSelf: "cs::Game.View.ViaSelf",
      // Calling a host type constructs it; the value then is of that type.
      Builder: "cs::Game.Builder",
      ViaConstruction: "cs::Game.Builder.ViaConstruction",
      ViaLaterAssignment: "cs::Game.Late.ViaLaterAssignment",
      ViaUpvalue: "cs::Game.Host.Api.ViaUpvalue",
    });
  });

  it("follows a type kept in a field behind functions that return it", () => {
    const calls = qualifiers(extract(`
local Bridge = {}

function Bridge.GetApi()
  if Bridge.resolved then
    return Bridge.api
  end
  Bridge.resolved = true
  Bridge.api = nil
  local shell = CS ~= nil and CS.Game ~= nil and CS.Game.Host or nil
  local api = shell ~= nil and shell.Api or nil
  if api == nil then
    return nil
  end
  Bridge.api = api
  return Bridge.api
end

function Bridge.GetFacade()
  return Bridge.GetApi()
end

local function facade()
  return Bridge.GetFacade()
end

function Bridge.Request()
  local api = Bridge.GetFacade()
  if not api or not api.Request then
    return 99
  end
  return api.Request() or 99
end

function Bridge.Query(id)
  local api = facade()
  return api:Query(id)
end
`));

    expect(calls).toMatchObject({
      Request: "cs::Game.Host.Api.Request",
      Query: "cs::Game.Host.Api.Query",
    });
  });

  it("leaves a call as written when its receiver may hold something else", () => {
    const calls = qualifiers(extract(`
local Api = CS.Game.Host.Api
local M = {}

function M.Parameter(Api)
  Api.OnParameter()
end

function M.Loop(list)
  for _, Api in ipairs(list) do
    Api.OnLoopVariable()
  end
end

function M.Unknown()
  local api = Something()
  api.OnUnknownCall()
end

function M.Mixed(flag)
  local api = flag and Api or Other()
  api.OnEither()
  local two = CS.Game.First
  two = CS.Game.Second
  two.OnTwoTypes()
end

function M.Returned(flag)
  if flag then return CS.Game.First end
  return CS.Game.Second
end

function M.Use()
  M.Returned(true).Ignored()
  local value = M.Returned(true)
  value.OnTwoReturns()
  local method = CS.Game.Host.Api.Create()
  method.OnHostMethodResult()
end
`));

    expect(calls).toMatchObject({
      OnParameter: "Api.OnParameter",
      OnLoopVariable: "Api.OnLoopVariable",
      OnUnknownCall: "api.OnUnknownCall",
      OnEither: "api.OnEither",
      OnTwoTypes: "two.OnTwoTypes",
      OnTwoReturns: "value.OnTwoReturns",
      // What a method of the host returns is not known. The qualifier names no
      // type, so nothing resolves through it.
      OnHostMethodResult: "cs::Game.Host.Api.Create.OnHostMethodResult",
    });
  });

  it("does not count the arguments of a call into the host, and counts the others", () => {
    const contribution = extract(`
local Api = CS.Game.Host.Api
local function run()
  Api.TryGet(1)
  plain.Call(1, 2)
end
`);
    const counts = Object.fromEntries(
      contribution.references.map((reference) => [reference.targetName, reference.argumentCount]),
    );
    expect(counts).toEqual({ TryGet: null, Call: 2 });
  });

  it("extracts a file that never names the host exactly as before", () => {
    const contribution = extract(`
local M = {}
function M.Run(api)
  api.Call(1)
  M.Helper()
end
function M.Helper() end
`);
    expect(contribution.references.map((reference) => [reference.targetName, reference.targetQualifier])).toEqual([
      ["Call", "api.Call"],
      ["Helper", "M.Helper"],
    ]);
  });
});

describe("resolution of Lua calls into C#", () => {
  const csharp = new CSharpLanguageAdapter();
  const host = csharp.extract({
    path: "Assets/Scripts/Api.cs",
    hash: "api",
    source: `namespace Game.Host {
      public static class Api {
        public static int Request() { return Session.Submit(); }
        public static bool TryGetState(int id, out int state) { state = 0; return true; }
        public static void Overloaded(int value) {}
        public static void Overloaded(string value) {}
      }
      public static class Session { public static int Submit() { return 0; } }
    }`,
  });

  function edgesFrom(source: string): Array<{ from: string; to: string }> {
    const bridge = extract(source);
    const ids = new Set(bridge.symbols.map((symbol) => symbol.id));
    return resolveStructuralEdges({ [bridge.path]: bridge, [host.path]: host })
      .filter((edge) => ids.has(edge.from))
      .map((edge) => ({ from: edge.from.split("#")[1] ?? "", to: edge.to.split("#")[1] ?? "" }));
  }

  it("draws the edge from the Lua function to the C# method behind a getter", () => {
    const edges = edgesFrom(`
local Bridge = {}
function Bridge.GetApi()
  return CS ~= nil and CS.Game ~= nil and CS.Game.Host.Api or nil
end
function Bridge.Request()
  local api = Bridge.GetApi()
  return api.Request()
end
`);

    expect(edges).toContainEqual({
      from: "method:Bridge.Request",
      to: "method:Game.Host.Api.Request",
    });
  });

  it("resolves a method with an out parameter and leaves overloads unresolved", () => {
    const edges = edgesFrom(`
local Api = CS.Game.Host.Api
local Missing = CS.Game.Host.Missing
local function read(id)
  -- The out parameter comes back as a second result; one argument is passed.
  local ok, state = Api.TryGetState(id)
  Api.Overloaded(1)
  Missing.Request()
  return state
end
`);

    expect(edges).toEqual([{ from: "function:read", to: "method:Game.Host.Api.TryGetState" }]);
  });

  it("never resolves a call on a host type to a Lua table of the same name", () => {
    // The host type is not in the repository; a Lua module of its name is.
    const vector = extract(
      [
        "Vector = {}",
        "function Vector.Normalize(value) return value end",
      ].join("\n"),
      "lua/common/Vector.lua",
    );
    const caller = extract(`
local Type = CS.Vector
local function run()
  local made = CS.Vector(1, 2)
  made:Normalize()
  Type.Normalize(made)
end
`);
    const edges = resolveStructuralEdges({ [vector.path]: vector, [caller.path]: caller });
    const targets = new Set(vector.symbols.map((symbol) => symbol.id));

    expect(caller.references.map((reference) => reference.targetQualifier)).toEqual([
      "cs::Vector",
      "cs::Vector.Normalize",
      "cs::Vector.Normalize",
    ]);
    expect(edges.filter((edge) => targets.has(edge.to))).toEqual([]);

    // A global of that name may be the host type or the Lua table, whichever
    // was assigned last by any file. The call stays as written and finds the
    // declaration the repository has.
    const global = extract(
      "Vector = CS.Vector\nlocal function run(value) return Vector.Normalize(value) end\n",
      "lua/module/global.lua",
    );
    expect(global.references.map((reference) => reference.targetQualifier)).toEqual(["Vector.Normalize"]);
    expect(
      resolveStructuralEdges({ [vector.path]: vector, [global.path]: global })
        .filter((edge) => targets.has(edge.to)),
    ).toHaveLength(1);
  });
});
