import type { SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import {
  innermostOpenScope,
  nearestContainers,
  type LocatedNode,
  type OffsetScope,
  type ScopeCursor,
} from "../src/adapters/ast-grep-nodes.js";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import { PythonLanguageAdapter } from "../src/adapters/python/python-adapter.js";

function located(kind: string, start: number, end: number): LocatedNode {
  const position = (index: number) => ({ line: 0, column: index, index });
  return {
    node: undefined as unknown as SgNode,
    kind,
    range: { start: position(start), end: position(end) },
  };
}

interface NamedScope extends OffsetScope {
  name: string;
}

describe("innermost open scope", () => {
  const scopes: NamedScope[] = [
    { name: "class", startOffset: 0, endOffset: 100 },
    { name: "first", startOffset: 10, endOffset: 40 },
    { name: "inner", startOffset: 20, endOffset: 30 },
    { name: "second", startOffset: 50, endOffset: 90 },
  ];

  it("picks the nearest enclosing scope as ranges advance", () => {
    const cursor: ScopeCursor<NamedScope> = { nextScope: 0, active: [] };
    const owner = (start: number, end: number) =>
      innermostOpenScope(scopes, cursor, start, end)?.name ?? null;

    expect(owner(5, 6)).toBe("class");
    expect(owner(12, 14)).toBe("first");
    expect(owner(22, 28)).toBe("inner");
    expect(owner(35, 38)).toBe("first");
    expect(owner(45, 46)).toBe("class");
    expect(owner(60, 70)).toBe("second");
    expect(owner(95, 96)).toBe("class");
  });

  it("returns nothing outside every scope", () => {
    const cursor: ScopeCursor<NamedScope> = { nextScope: 0, active: [] };
    expect(innermostOpenScope(scopes.slice(1), cursor, 2, 3)).toBeUndefined();
    expect(innermostOpenScope(scopes.slice(1), cursor, 95, 96)).toBeUndefined();
  });
});

describe("nearest containers", () => {
  it("finds the innermost enclosing container for nodes in document order", () => {
    const outerClass = located("class", 0, 100);
    const method = located("function", 10, 60);
    const nestedClass = located("class", 20, 50);
    const nestedMethod = located("function", 25, 45);
    const sibling = located("function", 70, 90);
    const topLevel = located("function", 110, 130);
    const nodes = [outerClass, method, nestedClass, nestedMethod, sibling, topLevel];

    const nearest = nearestContainers(nodes, new Set(["class", "function"]));

    expect(nearest.get(outerClass)).toBeNull();
    expect(nearest.get(method)).toBe(outerClass);
    expect(nearest.get(nestedClass)).toBe(method);
    expect(nearest.get(nestedMethod)).toBe(nestedClass);
    expect(nearest.get(sibling)).toBe(outerClass);
    expect(nearest.get(topLevel)).toBeNull();
  });

  it("ignores nodes that are not containers", () => {
    const fn = located("function", 0, 50);
    const statement = located("assignment", 5, 10);
    const inside = located("assignment", 6, 8);
    const after = located("assignment", 60, 70);

    const nearest = nearestContainers([fn, statement, inside, after], new Set(["function"]));

    expect(nearest.get(statement)).toBe(fn);
    expect(nearest.get(inside)).toBe(fn);
    expect(nearest.get(after)).toBeNull();
  });
});

describe("single-walk extraction", () => {
  it("keeps C# symbol order, field ownership, and reference owners", () => {
    const source = [
      "using System;",
      "namespace Shop",
      "{",
      "    public partial class Cart : Base, IDisposable",
      "    {",
      "        private int count, total;",
      "        public event Action Changed, Cleared;",
      "        private readonly Func<int, int> twice = value =>",
      "        {",
      "            int local = value * 2;",
      "            return Helper.Scale(local);",
      "        };",
      "        public Cart(int seed) { count = seed; }",
      "        public int Add(int amount, int bonus = 0)",
      "        {",
      "            int Clamp(int value) => Math.Max(0, value);",
      "            return Clamp(amount) + new Item(bonus).Value;",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n");

    const contribution = new CSharpLanguageAdapter().extract({
      path: "src/Cart.cs",
      hash: "h",
      source,
    });

    expect(contribution.symbols.map((symbol) => `${symbol.kind}:${symbol.qualifiedName}`)).toEqual([
      "file:src/Cart.cs",
      "module:Shop",
      "class:Shop.Cart",
      "field:Shop.Cart.count",
      "field:Shop.Cart.total",
      "event:Shop.Cart.Changed",
      "event:Shop.Cart.Cleared",
      "field:Shop.Cart.twice",
      "field:Shop.Cart.twice.local",
      "constructor:Shop.Cart.constructor",
      "method:Shop.Cart.Add",
      "function:Shop.Cart.Add.Clamp",
    ]);
    const cart = contribution.symbols.find((symbol) => symbol.qualifiedName === "Shop.Cart");
    expect(cart?.partial).toBe(true);
    expect(cart?.signature).toBe("public partial class Cart : Base, IDisposable {");
    const add = contribution.symbols.find((symbol) => symbol.name === "Add");
    expect(add?.callArity).toEqual({ min: 1, max: 2 });
    expect(
      contribution.references.map((reference) =>
        `${reference.kind}:${reference.targetName}@${reference.ownerSymbolId.split("#")[1]}`),
    ).toEqual([
      "import:System@file",
      "extends:Base@class:Shop.Cart",
      "implements:IDisposable@class:Shop.Cart",
      "call:Scale@field:Shop.Cart.twice",
      "call:Max@function:Shop.Cart.Add.Clamp",
      "call:Clamp@method:Shop.Cart.Add",
      "construct:Item@method:Shop.Cart.Add",
    ]);
    expect(contribution.diagnostics).toEqual([]);
  });

  it("reports each Python and Lua parse issue once, outermost first", () => {
    const python = new PythonLanguageAdapter().extract({
      path: "pkg/broken.py",
      hash: "h",
      source: "class Service:\n    def run(self, value:\n        return helper(value\n",
    });
    expect(python.diagnostics.length).toBeGreaterThan(0);
    expect(new Set(python.diagnostics.map((item) => `${item.line}:${item.column}:${item.message}`)).size)
      .toBe(python.diagnostics.length);
    expect(python.diagnostics.every((item) => item.code === "python-parse-error")).toBe(true);

    const lua = new LuaLanguageAdapter().extract({
      path: "pkg/broken.lua",
      hash: "h",
      source: "local M = {}\nfunction M.run(value)\n  return helper(value\nend\n-- \nreturn M\n",
    });
    expect(lua.diagnostics.length).toBeGreaterThan(0);
    expect(lua.diagnostics.some((item) => item.message.startsWith("Missing Lua syntax element"))).toBe(true);
    // The empty comment above is a legitimately empty node, not a missing element.
    expect(lua.diagnostics.some((item) => item.message.includes("comment_content"))).toBe(false);
  });
});
