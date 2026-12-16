import { describe, expect, it } from "vitest";
import { sourceExcerpt } from "../src/application/source-excerpt.js";

describe("source excerpt bounds", () => {
  it("preserves the text prefix and only cites lines the budget reached", () => {
    const lines = ["skip", "first", "", "third", "last"];
    const full = lines.slice(1, 4).join("\n");
    for (let budget = 1; budget <= full.length + 1; budget += 1) {
      const excerpt = sourceExcerpt(lines, 2, 4, budget);
      expect(excerpt.text).toBe(full.slice(0, budget));
      expect(excerpt.startLine).toBe(2);
      expect(excerpt.endLine).toBe(1 + excerpt.text.split("\n").length);
      expect(excerpt.truncated).toBe(budget < full.length);
    }
  });
});
