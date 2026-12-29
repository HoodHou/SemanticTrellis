import { describe, expect, it } from "vitest";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type StructuralIndex,
  type StructuralSymbol,
} from "../src/domain/structural.js";
import {
  followStructuralChain,
  MAX_TRACE_DEPTH,
  nearestOfTrace,
  searchStructuralSymbols,
  traceReadingOrder,
  traceStructuralGraph,
  traceStructuralSymbols,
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
  it("walks a set of names once and maps duplicate names and misses to their focus positions", () => {
    const index = chain();
    const combined = traceStructuralGraph(index, {
      query: "entry", also: ["helper", "entry", "absent"], limit: 30,
    }, "both", 1);
    expect(combined.queries).toEqual([
      { query: "entry", focus: [0] },
      { query: "helper", focus: [1] },
      { query: "absent", focus: [] },
    ]);
    expect(combined.ambiguous).toBe(false);
    expect(ids(combined.focus)).toEqual(["entry", "helper"]);
    const separate = ["entry", "helper"].flatMap((name) => traceStructuralGraph(index, name, "both", 1).edges);
    expect(combined.edges.map((edge) => edge.id).sort()).toEqual([...new Set(separate.map((edge) => edge.id))].sort());
    expect(traceReadingOrder(combined).filter((step) => step.symbol.id === "focus")).toHaveLength(1);
    const miss = traceStructuralGraph(index, { query: "missing", also: ["absent"], limit: 30 });
    expect(miss).toMatchObject({ found: false, ambiguous: false, queries: [
      { query: "missing", focus: [] }, { query: "absent", focus: [] },
    ] });
  });

  it("reserves room for a specific second query when the first name is ambiguous", () => {
    const common = ["A", "B", "C"].map(cls => ({
      ...symbol(cls + ".run"), name: "run", qualifiedName: cls + ".run",
    }));
    const index = indexOf([...common, symbol("specific")], []);
    const result = traceStructuralGraph(index, { query: "run", also: ["specific"], limit: 2 }, "both", 0);
    expect(result.ambiguous).toBe(true);
    expect(ids(result.focus)).toEqual(["A.run", "specific"]);
    expect(result.queries).toEqual([
      { query: "run", focus: [0], omitted: 2 },
      { query: "specific", focus: [1] },
    ]);
  });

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

  it("follows a chain to its ends and says how many levels it walked", () => {
    const names = Array.from({ length: 6 }, (_, index) => `step${index}`);
    const line = indexOf(
      names.map((name) => symbol(name)),
      names.slice(1).map((name, index): [string, string] => [names[index] ?? "", name]),
    );

    const down = followStructuralChain(line, "step0", "outgoing", 30);
    expect(ids(down.symbols)).toEqual(names);
    expect(down.depth).toBe(5);
    // From the middle, the longer side says how far the walk went.
    const middle = followStructuralChain(line, "step2", "both", 30);
    expect(ids(middle.symbols)).toEqual(names);
    expect(middle.depth).toBe(3);
    expect(followStructuralChain(line, "step2", "incoming", 30).depth).toBe(2);
    // The same symbols and edges as a trace that was told the depth.
    expect({ ...down, depth: 8 }).toEqual(traceStructuralGraph(line, "step0", "outgoing", 8));

    // Nothing to follow, and nothing found.
    expect(followStructuralChain(line, "step5", "outgoing", 30)).toMatchObject({ depth: 0, found: true });
    expect(followStructuralChain(line, "missing", "both", 30)).toMatchObject({ depth: 0, found: false });

    // A chain longer than a trace walks ends where a trace of the greatest depth ends.
    const long = Array.from({ length: MAX_TRACE_DEPTH + 4 }, (_, index) => `long${String(index).padStart(2, "0")}`);
    const longLine = indexOf(
      long.map((name) => symbol(name)),
      long.slice(1).map((name, index): [string, string] => [long[index] ?? "", name]),
    );
    const far = followStructuralChain(longLine, "long00", "outgoing", 30);
    expect(far.depth).toBe(MAX_TRACE_DEPTH);
    expect(ids(far.symbols)).toEqual(long.slice(0, MAX_TRACE_DEPTH + 1));
  });

  it("stops a followed chain after the level that passes its room", () => {
    // `root` calls three branches, each branch calls two leaves, and each leaf calls one end.
    const branches = ["a", "b", "c"];
    const leaves = branches.flatMap((branch) => [`${branch}1`, `${branch}2`]);
    const tree = indexOf(
      ["root", ...branches, ...leaves, ...leaves.map((leaf) => `${leaf}end`)].map((name) => symbol(name)),
      [
        ...branches.map((branch): [string, string] => ["root", branch]),
        ...leaves.map((leaf): [string, string] => [leaf.slice(0, 1), leaf]),
        ...leaves.map((leaf): [string, string] => [leaf, `${leaf}end`]),
      ],
    );

    // Four symbols fit a room of five, so the next level is walked; it passes
    // the room and is the last.
    const five = followStructuralChain(tree, "root", "outgoing", 5);
    expect(five.depth).toBe(2);
    expect(five.symbols).toHaveLength(1 + 3 + 6);
    expect(nearestOfTrace(five, 5).omittedSymbols).toBe(5);
    // A room that holds the whole tree is walked to the end.
    expect(followStructuralChain(tree, "root", "outgoing", 16)).toMatchObject({ depth: 3 });
    // The neighbors of the focus are walked whatever the room is, and so
    // are as many levels as the caller asks for.
    expect(followStructuralChain(tree, "root", "outgoing", 0)).toMatchObject({ depth: 1 });
    expect(followStructuralChain(tree, "root", "outgoing", 0, 0, 2)).toMatchObject({ depth: 2 });

    // The room past those levels is counted on its own.
    expect(followStructuralChain(tree, "root", "outgoing", 30, 5).depth).toBe(2);
    expect(followStructuralChain(tree, "root", "outgoing", 30, 6).depth).toBe(3);
    const whole = followStructuralChain(tree, "root", "outgoing", 30);
    const near = nearestOfTrace(whole, 30, 4);
    expect(ids(near.trace.symbols)).toEqual(["a", "a1", "a2", "b", "b1", "b2", "c", "root"]);
    expect(near.omittedSymbols).toBe(8);
    expect(near.trace.edges.map((edge) => `${edge.from}>${edge.to}`).sort()).toEqual([
      "a>a1", "a>a2", "b>b1", "b>b2", "root>a", "root>b", "root>c",
    ]);
    // It never leaves out a neighbor of the focus, or a symbol of the levels
    // the caller asked for.
    expect(ids(nearestOfTrace(whole, 30, 0).trace.symbols)).toEqual(["a", "b", "c", "root"]);
    expect(nearestOfTrace(whole, 30, 0, 2).trace.symbols).toHaveLength(1 + 3 + 6);
    expect(nearestOfTrace(whole, 30, 12)).toEqual({ trace: whole, omittedSymbols: 0 });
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

  it("walks from given symbols in the order they are given, for a query that names none", () => {
    const index = chain();
    // `helper` and `entry` were found another way than by the query.
    const trace = traceStructuralSymbols(index, "a text", ["helper", "entry", "helper", "gone"], "both", 1);
    expect(trace).toMatchObject({ query: "a text", found: true, ambiguous: false, depth: 1, suggestions: [] });
    // In the order given, each once, without the id the index does not hold.
    expect(ids(trace.focus)).toEqual(["helper", "entry"]);
    // One level around each: the callers and the callee of `helper`, the
    // caller and the callees of `entry`.
    expect(ids(trace.symbols)).toEqual(["deep", "entry", "focus", "helper", "logger", "otherA", "otherB", "top"]);
    // The focus comes first in reading order, as it was given.
    expect(traceReadingOrder(trace).slice(0, 2).map((step) => step.symbol.id)).toEqual(["helper", "entry"]);
    expect(ids(traceStructuralSymbols(index, "a text", ["helper"], "incoming", 1).symbols))
      .toEqual(["focus", "helper", "otherA", "otherB"]);

    // With no symbol left it is the miss that a query alone returns.
    expect(traceStructuralSymbols(index, "help", ["gone"], "both", 1))
      .toEqual(traceStructuralGraph(index, "help", "both", 1));
    expect(traceStructuralSymbols(index, "help", [], "both", 1).found).toBe(false);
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
