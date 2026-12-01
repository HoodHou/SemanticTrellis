import { describe, expect, it } from "vitest";
import type { StructuralSymbol, StructuralSymbolKind } from "../src/domain/structural.js";
import {
  cjkBigrams,
  collectTermEvidence,
  createSourceTermMatcher,
  MAX_SOURCE_TERMS,
  scoreTermEvidence,
  sourceTermsOf,
  type SymbolTermEvidence,
} from "../src/structural/source-evidence.js";

function symbol(
  name: string,
  kind: StructuralSymbolKind,
  startLine: number,
  endLine: number,
): StructuralSymbol {
  return {
    id: `src/Rage.cs#${kind}:${name}`,
    path: "src/Rage.cs",
    name,
    qualifiedName: name,
    kind,
    span: { startLine, startColumn: 1, endLine, endColumn: 1 },
    signature: name,
    parentId: null,
    callArity: null,
    partial: false,
  };
}

const SOURCE = [
  "// 文件头说明：战斗模块", // 1
  "using System;", // 2
  "", // 3
  "/// <summary>狂暴系统说明</summary>", // 4
  "public class RageSystem", // 5
  "{", // 6
  "    /// <summary>", // 7
  "    /// 清场期的狂暴补挂。", // 8
  "    /// </summary>", // 9
  "    [Obsolete]", // 10
  "    public void UpdateRage()", // 11
  "    {", // 12
  "        // 没清完的半场才挂", // 13
  "        Apply();", // 14
  "    }", // 15
  "", // 16
  "    private int Count; // 狂暴次数", // 17
  "", // 18
  "    // 游离注释：狂暴", // 19
  "    static RageSystem() { }", // 20
  "    public void Apply() { }", // 21
  "}", // 22
].join("\n");

const SYMBOLS = [
  symbol("Rage.cs", "file", 1, 22),
  symbol("RageSystem", "class", 5, 22),
  symbol("UpdateRage", "method", 11, 15),
  symbol("Count", "field", 17, 17),
  symbol("Apply", "method", 21, 21),
];

function collect(terms: string[]): Map<string, SymbolTermEvidence> {
  const evidence = new Map<string, SymbolTermEvidence>();
  collectTermEvidence(SYMBOLS, SOURCE, createSourceTermMatcher(terms), evidence);
  return evidence;
}

describe("CJK query terms", () => {
  it("splits every CJK run into overlapping two-character terms", () => {
    expect(cjkBigrams("清场期狂暴 buff 的 半场")).toEqual(["清场", "场期", "期狂", "狂暴", "半场"]);
    expect(cjkBigrams("validate curation patch")).toEqual([]);
    expect(cjkBigrams("かな検索 한국어")).toEqual(["かな", "な検", "検索", "한국", "국어"]);
  });

  it("caps the number of terms", () => {
    const long = Array.from({ length: 80 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join("");
    expect(cjkBigrams(long)).toHaveLength(MAX_SOURCE_TERMS);
  });

  it("lists every term a text can match, without a cap", () => {
    const text = [
      "// 缓存配置信息请求",
      "local value = 1 -- カタカナ と ひらがな、한국어 中A文",
      "return value",
    ].join("\n");
    const terms = sourceTermsOf(text);

    expect(terms).toEqual(expect.arrayContaining(["缓存", "配置", "信息", "请求", "カタ", "らが", "한국"]));
    // A pair never spans a character of another script, a space, or a line break.
    expect(terms).not.toContain("中文");
    expect(terms.every((term) => [...term].length === 2)).toBe(true);
    expect(new Set(terms).size).toBe(terms.length);

    // A question's term occurs in the text exactly when it is listed, so an
    // index of this list never hides a file the question matches.
    for (const question of ["缓存配置信息请求逻辑", "请求信息", "不存在的词", "カタカナ", "国語", "ひらがな한국어"]) {
      for (const term of cjkBigrams(question)) {
        expect(terms.includes(term), `${question}: ${term}`).toBe(text.includes(term));
      }
    }

    const long = Array.from({ length: 80 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join("");
    expect(sourceTermsOf(long)).toHaveLength(79);
    // Characters outside the Basic Multilingual Plane pair like any other.
    const rare = `${String.fromCodePoint(0x20000)}${String.fromCodePoint(0x20001)}`;
    expect(sourceTermsOf(`-- ${rare}`)).toEqual([rare]);
    expect(sourceTermsOf("plain ascii only")).toEqual([]);
  });
});

describe("source term evidence", () => {
  it("gives a documentation comment to the declaration directly below it", () => {
    const terms = ["狂暴", "清场", "半场"];
    const evidence = collect(terms);
    const [rage, cleanup, half] = [1, 2, 4];

    // Lines 8 and 13: the doc comment above the attribute, and the body comment.
    expect(evidence.get("src/Rage.cs#method:UpdateRage")).toEqual({
      union: rage | cleanup | half,
      lines: [8, rage | cleanup, 13, half],
    });
    // Line 17: a trailing comment stays with the field on that line.
    expect(evidence.get("src/Rage.cs#field:Count")).toEqual({ union: rage, lines: [17, rage] });
    // Line 4 documents the class; line 19 is separated from Apply by code, so it stays with the class.
    expect(evidence.get("src/Rage.cs#class:RageSystem")).toEqual({ union: rage, lines: [4, rage, 19, rage] });
    expect(evidence.has("src/Rage.cs#method:Apply")).toBe(false);
    expect(evidence.has("src/Rage.cs#file:Rage.cs")).toBe(false);
  });

  it("finds overlapping terms inside one run", () => {
    const evidence = collect(["清场", "场期"]);
    expect(evidence.get("src/Rage.cs#method:UpdateRage")?.union).toBe(3);
  });

  it("ranks a statement on adjacent lines above the same terms scattered far apart", () => {
    const terms = ["清场", "狂暴", "半场", "期狂"];
    const evidence = new Map<string, SymbolTermEvidence>([
      ["stated", { union: 0b0111, lines: [10, 0b0111] }],
      ["wrapped", { union: 0b0111, lines: [10, 0b0011, 11, 0b0100] }],
      ["scattered", { union: 0b0111, lines: [10, 0b0001, 40, 0b0010, 90, 0b0100] }],
      ["partial", { union: 0b0001, lines: [10, 0b0001] }],
    ]);

    const scores = scoreTermEvidence(evidence, terms, 1_000);

    // The fourth term occurs nowhere, so matching the other three is a complete match.
    expect(scores.get("stated")).toBeCloseTo(1, 6);
    expect(scores.get("wrapped")).toBeCloseTo(1, 6);
    expect(scores.get("scattered") ?? 0).toBeLessThan(scores.get("stated") ?? 0);
    expect(scores.get("partial") ?? 0).toBeLessThan(scores.get("scattered") ?? 0);
    expect(scoreTermEvidence(new Map(), terms, 1_000).size).toBe(0);
  });

  it("does not treat one common term as a complete match", () => {
    const terms = ["怪物"];
    const evidence = new Map<string, SymbolTermEvidence>(
      Array.from({ length: 400 }, (_, index) => [`symbol-${index}`, { union: 1, lines: [5, 1] }]),
    );

    const scores = scoreTermEvidence(evidence, terms, 1_000);

    expect(scores.get("symbol-0") ?? 0).toBeGreaterThan(0);
    expect(scores.get("symbol-0") ?? 1).toBeLessThan(0.2);
  });
});
