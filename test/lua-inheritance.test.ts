import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildStructuralIndex, initializeProject, traceProjectStructure } from "../src/application/index.js";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import { resolveStructuralEdges } from "../src/structural/resolver.js";

// Two unrelated classes declare `attach`, and both take the call's argument.
const figure = 'Figure = class("Figure")\nfunction Figure:attach(id, again, channel) end';
const widget = 'Widget = class("Widget")\nfunction Widget:attach(id, done) end';
const leaf = 'Leaf = Leaf or class("Leaf", Mid)\nfunction Leaf:start() self:attach(7) end';
const middle = (base: string) => `Mid = class("Mid", ${base})`;

function extract(path: string, source: string) {
  return new LuaLanguageAdapter().extract({ path, source, hash: path });
}

function edgesOf(files: Record<string, string>) {
  return resolveStructuralEdges(
    Object.fromEntries(Object.entries(files).map(([path, source]) => [path, extract(path, source)])),
  );
}

function kindOf(source: string, name: string): string | undefined {
  return extract("a.lua", source).symbols.find((symbol) => symbol.qualifiedName === name)?.kind;
}

function baseOf(source: string): string | null {
  return extract("a.lua", source).references.find((reference) => reference.kind === "extends")
    ?.targetQualifier ?? null;
}

describe("a Lua call on self follows the classes of its table", () => {
  it("follows the chain, takes the nearest declaration, and ends at a cycle or a missing class", () => {
    const edges = (mid: string) =>
      edgesOf({ "Figure.lua": figure, "Widget.lua": widget, "Mid.lua": mid, "Leaf.lua": leaf });
    const attach = (mid: string) =>
      edges(mid).filter((edge) => edge.from === "Leaf.lua#method:Leaf.start" && edge.kind === "invoke");
    expect(edges(middle("Figure"))).toContainEqual(expect.objectContaining({
      kind: "extends", from: "Leaf.lua#class:Leaf", to: "Mid.lua#class:Mid",
    }));
    expect(attach(middle("Figure")).map((edge) => edge.to)).toEqual(["Figure.lua#method:Figure.attach"]);
    expect(attach(`${middle("Figure")}\nfunction Mid:attach(id) end`).map((edge) => edge.to))
      .toEqual(["Mid.lua#method:Mid.attach"]);
    // Neither names a class that declares the method, and two classes outside
    // the chain do: the call stays open, as it was before classes were read.
    expect(attach(middle("Leaf"))).toEqual([]);
    expect(attach(middle("Missing"))).toEqual([]);
  });

  it("reads a class from a call that is given the table's own name, whatever the call is named", () => {
    for (const call of ['class("Leaf", Mid)', 'Derive("Leaf", Mid)', 'kit.define("Leaf", Mid)', 'Mid:extend("Leaf", Mid)']) {
      expect(kindOf(`Leaf = ${call}`, "Leaf")).toBe("class");
      expect(baseOf(`Leaf = ${call}`)).toBe("lua::Mid");
      expect(baseOf(`local Leaf = ${call}`)).toBe("lua::Mid");
      expect(baseOf(`Leaf = Leaf or ${call}`)).toBe("lua::Mid");
    }
    expect(baseOf('Leaf = class("Leaf", ui.Mid)')).toBe("lua::ui.Mid");
    // What comes after the base is not read.
    expect(baseOf('Leaf = class("Leaf", Mid, onIndex)')).toBe("lua::Mid");
    // A class without a base is still a class.
    expect(kindOf('Leaf = class("Leaf")', "Leaf")).toBe("class");
    expect(baseOf('Leaf = class("Leaf")')).toBeNull();
    expect(kindOf('Leaf = class("Leaf", Leaf)', "Leaf")).toBe("class");
    expect(baseOf('Leaf = class("Leaf", Leaf)')).toBeNull();
  });

  it("reads no class from another guard, a computed base, another name, or an import", () => {
    for (const value of [
      'Another or class("Leaf", Mid)',
      'class("Leaf", pick())',
      'class("Other", Mid)',
      'require("Leaf")',
      'class(Mid)',
      'tostring(Mid)',
      '{}',
    ]) {
      expect(kindOf(`Leaf = ${value}`, "Leaf"), value).not.toBe("class");
      expect(baseOf(`Leaf = ${value}`), value).toBeNull();
    }
    expect(kindOf('ui.Leaf = class("Leaf", Mid)', "ui.Leaf")).toBe("field");
  });

  it("reads a class from a call given one other table when the file gives the result methods", () => {
    const methods = "\nfunction Leaf:start() self:attach(7) end";
    for (const call of ["extend(Mid)", "kit.derive(Mid)", "Leaf or extend(Mid)"]) {
      expect(kindOf(`Leaf = ${call}${methods}`, "Leaf"), call).toBe("class");
      expect(baseOf(`Leaf = ${call}${methods}`), call).toBe("lua::Mid");
    }
    // Without a method of its own the table may be anything a call returns.
    expect(kindOf("Leaf = extend(Mid)", "Leaf")).toBe("variable");
    expect(kindOf("Leaf = extend(Mid)\nfunction Leaf.start() end", "Leaf")).toBe("variable");
    for (const call of ["extend(Mid, 2)", "extend(pick())", "extend(Leaf)", "require(Mid)", 'extend("Mid")']) {
      expect(kindOf(`Leaf = ${call}${methods}`, "Leaf"), call).not.toBe("class");
    }
    const edges = edgesOf({
      "Figure.lua": figure,
      "Widget.lua": widget,
      "Mid.lua": middle("Figure"),
      "Leaf.lua": `Leaf = extend(Mid)${methods}`,
    });
    expect(edges.filter((edge) => edge.from === "Leaf.lua#method:Leaf.start").map((edge) => edge.to))
      .toEqual(["Figure.lua#method:Figure.attach"]);
  });

  it("marks only a call on the receiver that the method was declared with", () => {
    const calls = (source: string) => extract("Leaf.lua", source).references
      .filter((reference) => reference.targetName === "attach")
      .map((reference) => reference.targetQualifier);
    expect(calls(`
Leaf = class("Leaf", Mid)
function Leaf:start()
  run(function() self:attach(1) end)
  run(function(self) self:attach(2) end)
  self:attach(3)
  self.attach(4)
  other:attach(5)
end
function Leaf.plain(self) self:attach(6) end`))
      .toEqual(["lua::Leaf.attach", "self.attach", "lua::Leaf.attach", "self.attach", "other.attach", "self.attach"]);
    expect(calls(leaf.replace("self:attach", "local self = view; self:attach"))).toEqual(["self.attach"]);
    // A table that is no class keeps its calls as they were.
    expect(calls("Leaf = {}\nfunction Leaf:start() self:attach(1) end")).toEqual(["self.attach"]);
  });

  it("resolves a method that no class of the chain declares as before", () => {
    // A table that extends a class in place gives it methods from outside the chain.
    const edges = edgesOf({
      "Figure.lua": `${figure}\nfunction Figure:open() self:measure() self:attach(1) self:missing() end`,
      "FigureTools.lua": "FigureTools = extend(Figure)\nfunction FigureTools:measure() self:open() end",
      "Widget.lua": widget,
    });
    const from = (id: string) => edges.filter((edge) => edge.from === id && edge.kind === "invoke")
      .map((edge) => edge.to).sort();
    expect(from("Figure.lua#method:Figure.open")).toEqual([
      "Figure.lua#method:Figure.attach",
      "FigureTools.lua#method:FigureTools.measure",
    ]);
    expect(from("FigureTools.lua#method:FigureTools.measure")).toEqual(["Figure.lua#method:Figure.open"]);
  });

  it("takes the last of the declarations a file gives one method", () => {
    const edges = edgesOf({
      "Figure.lua": [
        'Figure = class("Figure")',
        "function Figure:size(unit) end",
        "function Figure:open() self:size() end",
        "function Figure:size() end",
      ].join("\n"),
    });
    expect(edges.filter((edge) => edge.from === "Figure.lua#method:Figure.open").map((edge) => edge.to))
      .toEqual(["Figure.lua#method:Figure.size~2"]);
  });

  it("means the class of its own file when two files keep a class under one name", () => {
    const edges = edgesOf({
      "Figure.lua": figure,
      "Widget.lua": widget,
      "a/Node.lua": [
        'local Node = class("Node", Figure)',
        "function Node:start() self:size() self:attach(7) end",
        "function Node:size() end",
      ].join("\n"),
      "b/Item.lua": ['local Node = class("Node", Widget)', "function Node:size() end"].join("\n"),
    });
    expect(edges.filter((edge) => edge.from === "a/Node.lua#method:Node.start").map((edge) => edge.to).sort())
      .toEqual(["Figure.lua#method:Figure.attach", "a/Node.lua#method:Node.size"]);
  });

  it("does not take a class for the method a receiver is called with", () => {
    const edges = edgesOf({
      "Scale.lua": 'Scale = class("Scale")\nfunction Scale:Scale() end',
      "View.lua": 'View = class("View")\nfunction View:show() self.scale:Scale() end',
    });
    expect(edges.filter((edge) => edge.from === "View.lua#method:View.show").map((edge) => edge.to))
      .toEqual(["Scale.lua#method:Scale.Scale"]);
  });

  it("resolves the calls of unchanged files again when a class above them changes or is removed", async () => {
    const root = await mkdtemp(join(tmpdir(), "strellis-lua-inheritance-"));
    try {
      await initializeProject(root);
      const files = { "Figure.lua": figure, "Widget.lua": widget, "Mid.lua": middle("Figure"), "Leaf.lua": leaf };
      for (const [path, source] of Object.entries(files)) await writeFile(join(root, path), source);
      const targets = async () =>
        (await traceProjectStructure(root, "Leaf.start", "outgoing", 1, false, { repairStale: false }))
          .trace.edges.map((edge) => edge.to);
      await buildStructuralIndex(root);
      expect(await targets()).toContain("Figure.lua#method:Figure.attach");
      await writeFile(join(root, "Mid.lua"), middle("Widget"));
      expect((await buildStructuralIndex(root)).metrics.parsedFiles).toBe(1);
      expect(await targets()).toEqual(["Widget.lua#method:Widget.attach"]);
      await rm(join(root, "Mid.lua"));
      await buildStructuralIndex(root);
      expect(await targets()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
