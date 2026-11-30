import { describe, expect, it } from "vitest";
import { compactPrefix } from "../src/adapters/compact-text.js";

function reference(text: string, limit: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

// A small deterministic generator, so a failure names a reproducible input.
function pseudoRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

const ALPHABET = [
  "a", "b", "Z", "0", "{", "}", "=", ">", "(", ")", ";", "中", "文", "é",
  " ", " ", "\t", "\n", "\r", "\n", " ", "　", " ", "﻿", " ",
];

describe("compactPrefix", () => {
  it("matches collapse-trim-slice on generated text for every limit", () => {
    const random = pseudoRandom(20_261_130);
    for (let round = 0; round < 400; round += 1) {
      const length = Math.floor(random() * 60);
      let text = "";
      for (let index = 0; index < length; index += 1) {
        text += ALPHABET[Math.floor(random() * ALPHABET.length)];
      }
      for (const limit of [0, 1, 2, 3, 7, 20, 59, 60, 200]) {
        expect(compactPrefix(text, 0, text.length, limit), JSON.stringify({ text, limit }))
          .toBe(reference(text, limit));
      }
    }
  });

  it("reads only the requested range", () => {
    const text = "head  {  one\n\n two   three }  tail";
    const start = text.indexOf("one");
    const end = text.indexOf("}");
    expect(compactPrefix(text, start, end, 100)).toBe(reference(text.slice(start, end), 100));
    expect(compactPrefix(text, start, end, 5)).toBe("one t");
    expect(compactPrefix(text, 10, 10, 5)).toBe("");
    expect(compactPrefix(text, 0, 10_000, 4)).toBe("head");
  });

  it("handles a long declaration without changing its prefix", () => {
    const body = "    statement();\n".repeat(5_000);
    const text = `public   class\tLarge : Base,\n  IThing\n{\n${body}}`;
    expect(compactPrefix(text, 0, text.length, 322)).toBe(reference(text, 322));
  });
});
