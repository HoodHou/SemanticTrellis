import { describe, expect, it } from "vitest";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import { withReadablePointers, withWholeSections } from "../src/adapters/csharp/readable-source.js";
import type { FileContribution } from "../src/domain/structural.js";

function extract(source: string): FileContribution {
  return new CSharpLanguageAdapter().extract({ path: "Assets/Sample.cs", hash: "hash", source });
}

/** Every symbol but the file, as kind, name, and first line. */
function declared(result: FileContribution): string[] {
  return result.symbols
    .filter((symbol) => symbol.kind !== "file")
    .map((symbol) => `${symbol.kind} ${symbol.qualifiedName}:${symbol.span.startLine}`);
}

/** Every reference as `caller -> written target:line`. */
function calls(result: FileContribution): string[] {
  const names = new Map(result.symbols.map((symbol) => [symbol.id, symbol.qualifiedName]));
  return result.references.map((reference) =>
    `${names.get(reference.ownerSymbolId)} -> ${reference.targetQualifier ?? reference.targetName}:${reference.line}`);
}

/** A class with a method that holds the statement, and one more method after it. */
function reader(statement: string): string {
  return [
    "namespace Game.Data {",
    "  public unsafe class Reader {",
    "    public int Read(byte* data, int count) {",
    `      ${statement}`,
    "    }",
    "    public int After() { return 1; }",
    "  }",
    "}",
    "",
  ].join("\n");
}

const READER = [
  "module Game.Data:1",
  "class Game.Data.Reader:2",
  "method Game.Data.Reader.Read:3",
  "method Game.Data.Reader.After:6",
];

describe("a C# value read through a pointer cast", () => {
  it.each([
    ["in a conditional expression", "return data != null ? *(int*)data : 0;"],
    ["as an argument", "return Take(*(int*)data, 0);"],
    ["before an operator", "return *(int*)data + 1;"],
    ["behind an operator", "return count * *(int*)data;"],
    ["in a condition", "if (*(int*)data > 0) return 1; return 0;"],
    ["of an offset", "return data != null ? *(int*)(data + count) : 0;"],
    ["of an address", "return data != null ? *(int*)&count : 0;"],
    ["of a qualified type", "return data != null ? *(global::Game.Data.Row*)data : default;"],
    ["of a generic type", "return data != null ? *(Row<Pair<int, long>>*)data : default;"],
    ["to a pointer", "return data != null ? *(void**)data : null;"],
    ["twice", "return data != null ? **(int**)data : 0;"],
    ["with blanks", "return data != null ? * ( int * ) data : 0;"],
    ["behind an arrow", "Func<int> read = () => *(int*)data; return read();"],
    ["that is assigned", "*(int*)data = count; return 0;"],
    ["with an offset that is assigned", "if (count > 0) *(long*)(data + 4)   = count; return 0;"],
    ["with an address that is assigned", "*(uint*)&count |= 1; return count;"],
    ["with a member that is assigned", "*(int*)this.block->data[count] += 2; return 0;"],
  ])("keeps the namespace and the members after it: %s", (_, statement) => {
    const result = extract(reader(statement));

    expect(result.diagnostics).toEqual([]);
    expect(declared(result)).toEqual(READER);
  });

  it("is a value of the type behind the pointer", () => {
    const result = extract(reader("var row = *(Row*)data; row.Apply(); return 0;"));

    expect(calls(result)).toEqual(["Game.Data.Reader.Read -> Row.Apply:4"]);
  });

  it("keeps the calls in what is assigned", () => {
    const result = extract(reader("*(int*)(data + Offset(1)) = Next(); return 0;"));

    expect(calls(result)).toEqual([
      "Game.Data.Reader.Read -> Offset:4",
      "Game.Data.Reader.Read -> Next:4",
    ]);
  });

  it("shows the text of the file", () => {
    const source = [
      "namespace Game.Data {",
      "  public unsafe class Reader {",
      "    private int first = *(int*)Start;",
      "    public int Second => *(int*)(Start + 4);",
      "  }",
      "}",
    ].join("\n");
    const result = extract(source);

    expect(result.symbols.find((symbol) => symbol.name === "first")?.signature)
      .toBe("private int first = *(int*)Start;");
    expect(result.symbols.find((symbol) => symbol.name === "Second")?.span)
      .toEqual({ startLine: 4, startColumn: 5, endLine: 4, endColumn: 45 });
  });

  it("changes nothing but the stars, the address, and the target of an assignment", () => {
    const cases: Array<[string, string]> = [
      ["x = *(int*)p;", "x =  (int )p;"],
      ["x = 2 * *(int*)p;", "x = 2 *  (int )p;"],
      ["x = **(int**)p;", "x =   (int  )p;"],
      ["x = *(int**)p;", "x =  (int* )p;"],
      ["x = *(int*)&y;", "x =  (int ) y;"],
      ["x = *(int*)p == y;", "x =  (int )p == y;"],
      ["*(int*)p = 1;", "       p = 1;".padStart("*(int*)p = 1;".length)],
      ["*(int*)(p + f(1)) = 1;", "_      [p + f(1)] = 1;"],
      // Neither a cast to a pointer nor a product is touched.
      ["x = (int*)p;", "x = (int*)p;"],
      ["x = a * (b) + (c * d);", "x = a * (b) + (c * d);"],
      ['x = "*(int*)p"; // *(int*)p', 'x = "*(int*)p"; // *(int*)p'],
    ];
    for (const [source, expected] of cases) {
      const result = withReadablePointers(source);
      expect(result.replace(/ +$/, ""), source).toBe(expected);
      expect(result).toHaveLength(source.length);
    }
  });
});

describe("a C# `#if` section that holds a part of a statement or a declaration", () => {
  const branch = (condition: string): string => [
    "namespace Game {",
    "  public class Loader {",
    "    public void Load(Asset asset) {",
    "      if (asset == null) { Skip(); }",
    "#if EXTRA_FORMATS",
    `      else if (${condition}) { asset.Convert(); }`,
    "#endif",
    "      else { Fail(); }",
    "    }",
    "    public void After() { Load(null); }",
    "  }",
    "}",
    "",
  ].join("\n");

  it.each([
    "asset is Font",
    // The grammar reads this one as a function `if` without any complaint.
    "asset.IsReady",
    "count == 1",
  ])("declares no function for an `else if (%s)`", (condition) => {
    const result = extract(branch(condition));

    expect(result.diagnostics).toEqual([]);
    expect(declared(result)).toEqual([
      "module Game:1",
      "class Game.Loader:2",
      "method Game.Loader.Load:3",
      "method Game.Loader.After:10",
    ]);
    expect(calls(result)).toEqual([
      "Game.Loader.Load -> Skip:4",
      "Game.Loader.Load -> Asset.Convert:6",
      "Game.Loader.Load -> Fail:8",
      "Game.Loader.After -> Load:10",
    ]);
  });

  it("keeps the longest of the branches that exclude each other", () => {
    const result = extract([
      "namespace Game {",
      "  public class Touches {",
      "    public void Update() {",
      "#if NEW_INPUT",
      "      foreach (var touch in Active()) {",
      "#else // old input → 😀",
      "      for (int i = 0; i < Count(); i++) {",
      "        var touch = Get(i);",
      "#endif",
      "        Move(touch); /* →→ */ Stop();",
      "      }",
      "    }",
      "    public void After() {}",
      "  }",
      "}",
    ].join("\n"));

    expect(result.diagnostics).toEqual([]);
    expect(declared(result)).toEqual([
      "module Game:1",
      "class Game.Touches:2",
      "method Game.Touches.Update:3",
      "method Game.Touches.After:13",
    ]);
    expect(calls(result)).toEqual([
      "Game.Touches.Update -> Count:7",
      "Game.Touches.Update -> Get:8",
      "Game.Touches.Update -> Move:10",
      "Game.Touches.Update -> Stop:10",
    ]);
    expect(result.references.at(-1)?.column).toBe(31);
  });

  it("reads a class whose base, attribute, or accessor is in a section", () => {
    const result = extract([
      "namespace Game {",
      "#if EDITOR",
      "  [Preview]",
      "#endif",
      "  public class Panel : View",
      "#if SNAPSHOT",
      "    , ISnapshot",
      "#endif",
      "  {",
      "    public int Width {",
      "      get { return Measure(); }",
      "#if EDITOR",
      "      set { Resize(value); }",
      "#endif",
      "    }",
      "    public void After() {}",
      "  }",
      "}",
    ].join("\n"));

    expect(result.diagnostics).toEqual([]);
    expect(declared(result)).toEqual([
      "module Game:1",
      "class Game.Panel:3",
      "property Game.Panel.Width:10",
      "method Game.Panel.After:16",
    ]);
    expect(calls(result)).toEqual([
      "Game.Panel -> View:5",
      "Game.Panel -> ISnapshot:7",
      "Game.Panel.Width -> Measure:11",
      "Game.Panel.Width -> Resize:13",
    ]);
  });

  it("leaves whole sections alone, with every branch", () => {
    const whole = [
      "public class Host {",
      "#if EDITOR",
      "  public void Open() { Edit(); }",
      "#else",
      "  public void Close() { Quit(); }",
      "#endif",
      "}",
    ].join("\n");
    expect(withWholeSections(whole)).toBe(whole);
    expect(declared(extract(whole))).toEqual([
      "class Host:1",
      "method Host.Open:3",
      "method Host.Close:5",
    ]);

    // An inner section that is cut down makes the one around it whole again.
    const nested = [
      "public class Host {",
      "#if DISK",
      "  public void Open() {",
      "#if ASYNC",
      "    using (var file = OpenAsync()) {",
      "#else",
      "    using (var file = OpenFile()) {",
      "#endif",
      "      Read(file);",
      "    }",
      "  }",
      "#else",
      "  public void OpenMemory() {}",
      "#endif",
      "  public void After() {}",
      "}",
    ].join("\n");
    const result = extract(nested);
    expect(result.diagnostics).toEqual([]);
    expect(declared(result)).toEqual([
      "class Host:1",
      "method Host.Open:3",
      "method Host.OpenMemory:13",
      "method Host.After:15",
    ]);
    expect(calls(result)).toEqual(["Host.Open -> OpenAsync:5", "Host.Open -> Read:9"]);
  });

  it("keeps every line and column, also in text that is taken out", () => {
    const source = [
      "class A",
      "#if X // a → b",
      "  : B",
      "#elif Y",
      "  : Longer /* 😀 */",
      "#else",
      "  : C",
      "#endif",
      "{ }",
    ].join("\r\n");
    const result = withWholeSections(source);

    expect(result).toHaveLength(source.length);
    expect(result.split("\r\n").map((line) => line.trimEnd())).toEqual([
      "class A", "", "", "", "  : Longer /* 😀 */", "", "", "", "{ }",
    ]);
  });
});

describe("a C# statement that is read as a declaration or a call", () => {
  it("declares nothing, and what it holds belongs to the declaration around it", () => {
    // The brace of `Run` closes too early, so its last statements are in the class.
    const result = extract([
      "class Broken {",
      "  void Run(Item item) {",
      "    } }",
      "    if (item.Ready) { item.Use(); }",
      "    else if (item.Late) { Wait(); }",
      "  }",
      "  void After() {}",
      "}",
    ].join("\n"));

    expect(result.diagnostics.length).toBeGreaterThan(0);
    const names = result.symbols.map((symbol) => symbol.name);
    expect(names).not.toContain("if");
    expect(names).toContain("After");
    expect(result.references.map((reference) => reference.targetName)).not.toContain("if");
  });

  it("keeps a name that is written with an `@`", () => {
    const result = extract([
      "class Names {",
      "  public int @event;",
      "  public void @if(int value) { @for(value); void @for(int item) {} }",
      "}",
    ].join("\n"));

    expect(declared(result)).toEqual([
      "class Names:1",
      "field Names.event:2",
      "method Names.if:3",
      "function Names.if.for:3",
    ]);
    expect(calls(result)).toEqual(["Names.if -> for:3"]);
  });
});
