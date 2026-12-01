import { describe, expect, it } from "vitest";
import { createYieldPacer } from "../src/infrastructure/event-loop.js";

describe("yield pacer", () => {
  it("is due once the parsed characters reach the budget", () => {
    const pacer = createYieldPacer({ characters: 100, milliseconds: 1_000, now: () => 0 });

    expect(pacer.due(40)).toBe(false);
    expect(pacer.due(40)).toBe(false);
    expect(pacer.due(40)).toBe(true);
    // The count starts again after a yield.
    expect(pacer.due(99)).toBe(false);
    expect(pacer.due(1)).toBe(true);
  });

  it("is due once enough time passed, however little was parsed", () => {
    let clock = 0;
    const pacer = createYieldPacer({ characters: 1_000_000, milliseconds: 25, now: () => clock });

    clock = 10;
    expect(pacer.due(1)).toBe(false);
    clock = 24;
    expect(pacer.due(1)).toBe(false);
    clock = 25;
    expect(pacer.due(1)).toBe(true);
    // The interval is measured from the last yield.
    clock = 49;
    expect(pacer.due(1)).toBe(false);
    clock = 50;
    expect(pacer.due(1)).toBe(true);
  });

  it("does not ask for a yield after every small file", () => {
    const pacer = createYieldPacer({ now: () => 0 });
    let yields = 0;
    for (let file = 0; file < 1_000; file += 1) {
      if (pacer.due(2_000)) yields += 1;
    }
    // Two million characters against the default 256 KiB budget.
    expect(yields).toBe(7);
  });
});
