import { describe, expect, it } from "vitest";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type StructuralIndex,
  type StructuralSymbol,
} from "../src/domain/structural.js";
import {
  nearestOfTrace,
  searchStructuralSymbols,
  traceReadingOrder,
  traceStructuralGraph,
} from "../src/structural/queries.js";

function symbol(
  id: string,
  signature = `function ${id}()`,
  path = "src/example.ts",
): StructuralSymbol {
  return {
    id,
    path,
    name: id,
    qualifiedName: id,
    kind: "function",
    span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
    signature,
    parentId: `${path}#file`,
    callArity: { min: 0, max: 0 },
    partial: false,
  };
}

type EdgeKind = StructuralIndex["edges"][number]["kind"];

/** An index of the given symbols with one edge per `[from, to]` pair. */
function indexOf(
  symbols: StructuralSymbol[],
  pairs: Array<[from: string, to: string, kind?: EdgeKind]>,
): StructuralIndex {
  const contributions: StructuralIndex["contributions"] = {};
  for (const item of symbols) {
    contributions[item.path] ??= {
      path: item.path,
      hash: "hash",
      sourceSize: 1,
      sourceMtimeMs: 0,
      language: "typescript",
      extractorVersion: "test",
      symbols: [],
      references: [],
      diagnostics: [],
    };
    contributions[item.path]?.symbols.push(item);
  }
  return {
    schemaVersion: STRUCTURAL_SCHEMA_VERSION,
    discoveryMode: "git",
    repositoryRevision: "test",
    untrackedPaths: [],
    contributions,
    edges: pairs.map(([from, to, kind = "call"], index) => ({
      id: `${from}>${to}#${index}`,
      from,
      to,
      kind,
      referenceId: `r${index}`,
      // Each reference on its own line, in the order the pairs are given.
      line: index + 1,
    })),
    resolution: {
      resolvedReferences: pairs.length,
      unresolvedReferences: 0,
      ambiguousReferences: 0,
      unknownReceiverReferences: 0,
    },
  };
}

/**
 * `top` calls `entry`, which calls `focus`. `focus` calls `helper`, which
 * calls `deep`. Two more functions call `helper`, and `entry` calls `logger`.
 */
function chain(): StructuralIndex {
  return indexOf(
    ["top", "entry", "focus", "helper", "deep", "otherA", "otherB", "logger"].map((id) => symbol(id)),
    [
      ["top", "entry"],
      ["entry", "focus"],
      ["focus", "helper"],
      ["helper", "deep"],
      ["otherA", "helper"],
      ["otherB", "helper"],
      ["entry", "logger"],
    ],
  );
}

const ids = (items: Array<{ id: string }>): string[] => items.map((item) => item.id);

describe("structural trace", () => {
  it("follows callers upward and callees downward without leaving through a shared helper", () => {
    const index = chain();

    const both = traceStructuralGraph(index, "focus", "both", 2);
    // Not `otherA` and `otherB`, which call the helper that `focus` calls, and
    // not `logger`, which a caller of `focus` happens to call.
    expect(ids(both.symbols)).toEqual(["deep", "entry", "focus", "helper", "top"]);
    expect(both.edges.map((edge) => `${edge.from}>${edge.to}`).sort()).toEqual([
      "entry>focus",
      "focus>helper",
      "helper>deep",
      "top>entry",
    ]);

    expect(ids(traceStructuralGraph(index, "focus", "both", 1).symbols)).toEqual([
      "entry",
      "focus",
      "helper",
    ]);
    expect(ids(traceStructuralGraph(index, "focus", "incoming", 8).symbols)).toEqual([
      "entry",
      "focus",
      "top",
    ]);
    expect(ids(traceStructuralGraph(index, "focus", "outgoing", 8).symbols)).toEqual([
      "deep",
      "focus",
      "helper",
    ]);
    // Asked for the helper itself, every caller is part of the answer.
    expect(ids(traceStructuralGraph(index, "helper", "incoming", 1).symbols)).toEqual([
      "focus",
      "helper",
      "otherA",
      "otherB",
    ]);
  });

  it("ends on a cycle and follows a symbol in both directions when it is on both sides", () => {
    const index = indexOf(
      ["first", "second", "third"].map((id) => symbol(id)),
      [["first", "second"], ["second", "first"], ["second", "third"]],
    );
    const trace = traceStructuralGraph(index, "first", "both", 8);
    expect(ids(trace.symbols)).toEqual(["first", "second", "third"]);
    expect(trace.edges).toHaveLength(3);
  });

  it("reads a trace from the focus outward, callers and callees in turn", () => {
    const index = indexOf(
      [
        ...["top", "entry", "focus", "helper", "deep", "zeta"].map((id) => symbol(id)),
        symbol("aTest", "function aTest()", "test/example.test.ts"),
        symbol("importer", "file", "src/importer.ts"),
        symbol("both", "file", "src/both.ts"),
      ],
      [
        ["top", "entry"],
        ["entry", "focus"],
        ["zeta", "focus"],
        ["aTest", "focus"],
        ["importer", "focus", "import"],
        // An import and a call from one symbol: the call says where to look.
        ["both", "focus", "import"],
        ["both", "focus"],
        ["focus", "helper"],
        ["helper", "deep"],
      ],
    );
    const order = traceReadingOrder(traceStructuralGraph(index, "focus", "both", 2));

    // A caller carries the line of its reference toward the focus.
    expect(order.map((step) => [step.symbol.id, step.level, step.line, step.importOnly])).toEqual([
      ["focus", 0, null, false],
      // Callers and callees take turns; a test and a mere import come last.
      ["both", 1, 7, false],
      ["helper", 1, null, false],
      ["entry", 1, 2, false],
      ["zeta", 1, 3, false],
      ["aTest", 1, 4, false],
      ["importer", 1, 5, true],
      ["top", 2, 1, false],
      ["deep", 2, null, false],
    ]);
  });

  it("keeps the nearest symbols of a trace with the edges between them", () => {
    const whole = traceStructuralGraph(chain(), "focus", "both", 2);

    expect(nearestOfTrace(whole, 5)).toEqual({ trace: whole, omittedSymbols: 0 });
    const nearest = nearestOfTrace(whole, 3);
    expect(nearest.omittedSymbols).toBe(2);
    expect(ids(nearest.trace.symbols)).toEqual(["entry", "focus", "helper"]);
    expect(nearest.trace.edges.map((edge) => `${edge.from}>${edge.to}`).sort()).toEqual([
      "entry>focus",
      "focus>helper",
    ]);
    // The focus is the answer to the name and is never left out.
    expect(ids(nearestOfTrace(whole, 0).trace.symbols)).toEqual(["focus"]);
  });

  it("returns only edges traversed by the requested direction and depth", () => {
    const symbols = [symbol("target"), symbol("callerA"), symbol("callerB")];
    const index: StructuralIndex = {
      schemaVersion: STRUCTURAL_SCHEMA_VERSION,
      discoveryMode: "git",
      repositoryRevision: "test",
      untrackedPaths: [],
      contributions: {
        "src/example.ts": {
          path: "src/example.ts",
          hash: "hash",
          sourceSize: 1,
          sourceMtimeMs: 0,
          language: "typescript",
          extractorVersion: "test",
          symbols,
          references: [],
          diagnostics: [],
        },
      },
      edges: [
        { id: "a-target", from: "callerA", to: "target", kind: "call", referenceId: "r1", line: 1 },
        { id: "b-target", from: "callerB", to: "target", kind: "call", referenceId: "r2", line: 1 },
        { id: "a-b", from: "callerA", to: "callerB", kind: "call", referenceId: "r3", line: 1 },
      ],
      resolution: {
        resolvedReferences: 3,
        unresolvedReferences: 0,
        ambiguousReferences: 0,
        unknownReceiverReferences: 0,
      },
    };

    const trace = traceStructuralGraph(index, "target", "incoming", 1);

    expect(trace.symbols.map((item) => item.id)).toEqual(["callerA", "callerB", "target"]);
    expect(trace.edges.map((edge) => edge.id)).toEqual(["a-target", "b-target"]);
  });

  it("returns ranked suggestions instead of throwing when a trace query misses", () => {
    const symbols = [symbol("TargetHandler"), symbol("TargetFactory")];
    const index: StructuralIndex = {
      schemaVersion: STRUCTURAL_SCHEMA_VERSION,
      discoveryMode: "git",
      repositoryRevision: "test",
      untrackedPaths: [],
      contributions: {
        "src/example.ts": {
          path: "src/example.ts",
          hash: "hash",
          sourceSize: 1,
          sourceMtimeMs: 0,
          language: "typescript",
          extractorVersion: "test",
          symbols,
          references: [],
          diagnostics: [],
        },
      },
      edges: [],
      resolution: {
        resolvedReferences: 0,
        unresolvedReferences: 0,
        ambiguousReferences: 0,
        unknownReceiverReferences: 0,
      },
    };

    const trace = traceStructuralGraph(index, "target", "incoming", 1);
    expect(trace.found).toBe(false);
    expect(trace.suggestions.map((item) => item.symbol.name)).toEqual([
      "TargetFactory",
      "TargetHandler",
    ]);
    expect(searchStructuralSymbols(index, "target handler", 2)[0]?.symbol.name).toBe(
      "TargetHandler",
    );
  });

  it("uses term rarity and query coverage to suppress common-word-only matches", () => {
    const symbols = [
      symbol(
        "applyValidatedCurationPatch",
        "function applyValidatedCurationPatch(patch, expectedValidationToken)",
      ),
      symbol(
        "validationToken",
        "function validationToken(currentGraphDigest, patch, reviewStateDigest)",
      ),
      symbol(
        "CurationValidation",
        "interface CurationValidation { validationToken: string }",
      ),
      symbol(
        "validationOutputSchema",
        "validation output schema with validation token",
      ),
      symbol("applyChunkSummarySubmissions"),
      symbol("applyFileSummarySubmissions"),
      symbol("applyGraphPatch"),
      symbol(
        'it "rejects stale apply validation token"',
        "test callback for stale apply validation token",
        "test/curate.test.ts",
      ),
    ];
    const index: StructuralIndex = {
      schemaVersion: STRUCTURAL_SCHEMA_VERSION,
      discoveryMode: "git",
      repositoryRevision: "test",
      untrackedPaths: [],
      contributions: {
        "src/example.ts": {
          path: "src/example.ts",
          hash: "hash",
          sourceSize: 1,
          sourceMtimeMs: 0,
          language: "typescript",
          extractorVersion: "test",
          symbols,
          references: [],
          diagnostics: [],
        },
      },
      edges: [],
      resolution: {
        resolvedReferences: 0,
        unresolvedReferences: 0,
        ambiguousReferences: 0,
        unknownReceiverReferences: 0,
      },
      resolutionByFile: {},
      referenceFilesByName: {},
      referenceNamesByFile: {},
    };

    const hits = searchStructuralSymbols(index, "apply validation token", 7);
    expect(hits.slice(0, 4).map((hit) => hit.symbol.name)).toEqual([
      "validationToken",
      "applyValidatedCurationPatch",
      "CurationValidation",
      "validationOutputSchema",
    ]);
    expect(hits.slice(0, 4).every((hit) => !hit.symbol.name.startsWith("applyChunk"))).toBe(
      true,
    );
  });
});
