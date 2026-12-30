import { describe, expect, it } from "vitest";
import {
  firstLineNaming,
  firstLineNamingMember,
  firstLineNamingType,
  withoutComments,
} from "../src/structural/comments.js";

/** The words of the text that are left once its comments are blanked out. */
function wordsLeft(path: string, source: string): string[] {
  return withoutComments(path, source).match(/[a-z]+/g) ?? [];
}

describe("the code of a source file without its comments", () => {
  it.each([
    ["a.cs", 'one(); // gone\nvar x = "// two"; /* gone\ngone */ three(\'"\', "a\\"// b"); /// gone', ["one", "var", "x", "two", "three", "a", "b"]],
    ["a.cs", 'var p = @"c:\\"; four(); // gone', ["var", "p", "c", "four"]],
    ["a.ts", "const u = `http://one ${two}`; // gone\nthree();", ["const", "u", "http", "one", "two", "three"]],
    ["a.lua", 'one() -- gone\nlocal s = "-- two" --[[ gone\ngone ]] three(\'--\')\n--[==[ gone ]] gone ]==] four([[ -- five ]])', ["one", "local", "s", "two", "three", "four", "five"]],
    ["a.erl", 'one() -> "% two", $%, three. % gone\n', ["one", "two", "three"]],
    ["a.py", 'one() # gone\ns = "# two"\n"""# three"""\n', ["one", "s", "two", "three"]],
    ["a.cs", "one(); /* gone and never closed\ngone", ["one"]],
    ["a.csv", "one // two -- three # four", ["one", "two", "three", "four"]],
  ])("in %s: %j", (path, source, words) => {
    expect(wordsLeft(path, source)).toEqual(words);
  });

  it("leaves every line and column where it was", () => {
    const source = "a /* b\r\n c */ d // e\r\nf";
    expect(withoutComments("a.cs", source)).toBe("a     \r\n      d     \r\nf");
  });

  it("finds the first line of code that holds a name as a word", () => {
    const source = "// Bag\nvar Bagpipe = 1;\n  private  /* a */ Bag    bag; // the Bag\nBag other;\n";
    expect(firstLineNaming(withoutComments("a.cs", source), ["Bag", "Shop"], 160)).toEqual({
      line: 3,
      name: "Bag",
      text: "private Bag bag;",
    });
    expect(firstLineNaming(withoutComments("a.cs", "// Bag\n"), ["Bag"], 160)).toBeNull();
    expect(firstLineNaming("Bag bag;", [], 160)).toBeNull();
  });

  it("finds a member behind a dot only", () => {
    const code = "int Count = 1;\nuse(Count);\nbag\n  .Count.Run();\n";
    expect(firstLineNaming(code, ["Count"], 160, true)).toEqual({ line: 4, name: "Count", text: ".Count.Run();" });
  });

  it("finds a type, and not the namespace that ends with its name", () => {
    const code = "using Game.Shop;\nglobal using Core.Shop;\nnamespace Game.Shop {\n  Shopping();\n  var a = new Shop();\n}\n";
    expect(firstLineNamingType(code, ["Shop"], null, 160)).toEqual({ line: 5, name: "Shop", text: "var a = new Shop();" });
    for (const line of ["using S = Game.Shop;", "using static Game.Shop;", "[Shop]", "Shop.Open();", "x = my.Shop;"]) {
      expect(firstLineNamingType(line, ["ShopAttribute", "Shop"], null, 160)?.text, line).toBe(line);
    }
    expect(firstLineNamingType("using Game.Shop;\n", ["Shop"], null, 160)).toBeNull();
    expect(firstLineNamingType("Shop", [], null, 160)).toBeNull();
  });

  it("leaves out a member that is called like the type", () => {
    const named = (code: string) => firstLineNamingType(code, ["Shop"], "Game", 160)?.text ?? null;
    for (const line of ["my.Shop.Open();", "my?.Shop.Open();", "list[0].Shop = 1;", "Get().Shop.Open();", "  .Shop.Open();"]) {
      expect(named(line), line).toBeNull();
    }
    for (const line of ["Shop.Open();", "Game.Shop.Open();", "Game . Shop.Open();", "Core.Game.Shop.Open();", "(Shop)value"]) {
      expect(named(line), line).toBe(line);
    }
  });

  it("finds a member of a type by the name of the type or by an alias of it", () => {
    const code = "using Cfg = Game.Shop;\nCfg.Open();\nmy.Cfg.Gone();\nShop\n  .Lost.Run();\nCfg.Gone();\n";
    const found = (...kept: string[]) =>
      firstLineNamingMember(code, "Shop", (member) => !kept.includes(member), 160);
    expect(found()).toEqual({ line: 2, name: "Open", text: "Cfg.Open();" });
    expect(found("Open")).toEqual({ line: 5, name: "Lost", text: ".Lost.Run();" });
    expect(found("Open", "Lost")).toEqual({ line: 6, name: "Gone", text: "Cfg.Gone();" });
    expect(found("Open", "Lost", "Gone")).toBeNull();
  });

  it("keeps the name in a long line that it cuts", () => {
    const found = firstLineNaming(`local t = { ${'"x", '.repeat(100)}Bag, ${'"y", '.repeat(100)}}`, ["Bag"], 40);
    expect(found?.text).toHaveLength(40);
    expect(found?.text).toMatch(/Bag$/);
  });
});
