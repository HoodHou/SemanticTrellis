import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentGrep, agentTrace } from "../src/application/agent-read.js";
import { grepStructure, initializeProject } from "../src/application/index.js";
import { structuralGrepOutputSchema, structuralTraceOutputSchema } from "../src/mcp/schemas.js";
import { NumericAssignments } from "../src/structural/numeric-assignments.js";

describe("entry evidence for agent reads", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "semantic-trellis-entry-"));
    await writeFile(join(root, "routes.ts"), [
      "// Orders panel",
      "const MAX_DELAY = 11;",
      "export function route_742() { return MAX_DELAY; }",
      "export function log_17420() { return 17420; }",
      "export function log_7420() { return 7420; }",
      "export function common() {",
      "  // Orders panel, route_742, route_742, register(742)",
      "  return log_7420() + log_17420();",
      "}",
      "export function connect() { return register(742); }",
      "export function start() { return common() + common(); }",
      "export function other() { return common() + log_7420() + log_17420(); }",
    ].join("\n"));
    await writeFile(join(root, "worker.lua"), [
      "local TASK_ID, TASK_LIMIT = 852, 3",
      "Worker = {}",
      "Worker.PAUSE_DELAY = 0.5 -- seconds",
      "function Worker:RunTask()",
      "  return TASK_ID, TASK_LIMIT, Worker.PAUSE_DELAY",
      "end",
      "function Worker:NextTask()",
      "  return TASK_LIMIT",
      "end",
    ].join("\r\n"));
    await writeFile(join(root, "codes.ts"), [
      "export enum Command {",
      "  Navigate = 8164,",
      "}",
      "export const rows = [",
      ...Array.from({ length: 15 }, () => "  { id: 8164, parent: 18164 },"),
      "];",
    ].join("\n"));
    await writeFile(join(root, "rows.lua"), [
      "local samples = {",
      ...Array.from({ length: 10 }, (_, i) => "  [" + i + "] = { id=8164 },"),
      "}",
    ].join("\n"));
    await initializeProject(root);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("ranks the exact numeric handler before dispatch and popular incidental hits, even at limit one", async () => {
    const original = await grepStructure(root, "742", { limit: 1 });
    const first = await agentGrep(root, "742", { limit: 1 });
    expect(original.groups[0]?.symbolName).not.toBe("route_742");
    expect(first.groups[0]?.symbol).toContain(":route_742");
    expect(first.totalHits).toBe(original.totalHits);
    expect(first.truncatedHits).toBe(first.totalHits - 1);
    const pair = await agentGrep(root, "742", { limit: 2 });
    expect(pair.groups[1]?.symbol).toContain(":connect");
    expect((await agentGrep(root, "ROUTE_742", { ignoreCase: true, limit: 1 })).groups[0]?.symbol)
      .toContain(":route_742");
    const literal = await agentGrep(root, "742", { fixed: false, limit: 1 });
    expect(literal.groups[0]?.symbol).toBe(first.groups[0]?.symbol);
    const regex = await agentGrep(root, "74[2]", { fixed: false, limit: 1 });
    expect(regex.groups[0]?.symbol).toBe(original.groups[0]?.symbolId);
  });

  it("shows trace targets for a matching header without displacing hits or exceeding a small budget", async () => {
    const result = await agentGrep(root, "Orders panel", { limit: 1 });
    expect(structuralGrepOutputSchema.parse(result).groups[0]?.callables).toContain("route_742:3");
    expect(result.groups[0]?.symbol).toBe("routes.ts#file");
    const small = await agentGrep(root, "Orders panel", { maxHitCharacters: 0 });
    expect(small.groups[0]?.hits[0]?.line).toBe(1);
    expect(small.groups[0]?.callables).toBeUndefined();
    expect((await agentGrep(root, "Orders panel", { symbolKinds: ["function"] })).groups[0]?.symbol)
      .toContain(":common");
  });

  it("retains named commands ahead of generated rows and keeps omitted matches recoverable", async () => {
    const limited = await agentGrep(root, "8164", { contextLines: 1 });
    expect(limited.groups[0]?.hits[0]?.text).toContain("Navigate = 8164");
    expect(limited.groups.every(group => group.hits.length <= 6)).toBe(true);
    expect(limited.totalHits).toBe(41);
    const count = limited.groups.reduce((n, g) => n + g.hits.length, 0);
    expect(limited.truncatedHits).toBe(limited.totalHits - count);
    const all = await agentGrep(root, "8164", { maxHitsPerGroup: 50, maxHitCharacters: 40_000 });
    expect(all.totalHits).toBe(limited.totalHits);
    expect(all.truncatedHits).toBe(0);
    expect((await agentGrep(root, "8164", { limit: 1, pathPrefix: "rows.lua" })).groups[0]?.symbol)
      .toContain("rows.lua#");
  });

  it("adds numeric assignments once for grouped trace targets and respects the source budget", async () => {
    const trace = async (maxSourceCharacters: number) =>
      structuralTraceOutputSchema.parse(await agentTrace(root, "Worker.RunTask", {
        also: ["Worker.NextTask"], maxSourceCharacters, depth: 0,
      })).trace;
    const large = await trace(1200);
    const assignments = large.symbols.flatMap(symbol => symbol.source?.assignments ?? []);
    expect(assignments).toEqual([
      { line: 1, text: "local TASK_ID, TASK_LIMIT = 852, 3" },
      { line: 3, text: "Worker.PAUSE_DELAY = 0.5 -- seconds" },
    ]);
    for (const room of [0, 21, 110, 400, 1200]) {
      const sources = (await trace(room)).symbols.flatMap(s => s.source ? [s.source] : []);
      const extra = sources.flatMap(s => s.assignments ?? []).reduce((n, a) => n + a.text.length, 0);
      expect(extra).toBeLessThanOrEqual(room / 10);
      expect(sources.reduce((n, s) => n + s.text.length, extra)).toBeLessThanOrEqual(room);
    }
    const noBody = await agentTrace(root, "Worker.RunTask", { includeBody: false });
    expect(noBody.trace.symbols.every(s => !s.source)).toBe(true);
    const simple = await agentTrace(root, "route_742");
    expect(simple.trace.symbols[0]?.source?.assignments).toEqual([{ line: 2, text: "const MAX_DELAY = 11;" }]);
  });

  it("leaves ambiguous, partial and already visible assignments alone", () => {
    const lines = [
      "const RETRY = 1;", "const RETRY = 2;", "local LEFT, RIGHT = 3",
      "const AMOUNT = 1 + 2;", "const READY = 8;", "public const int TICKS = 13;",
    ];
    const context = { startLine: 5, endLine: 5, truncated: false, text: "RETRY LEFT AMOUNT READY TICKS" };
    const assignments = new NumericAssignments(1000);
    expect(assignments.take(lines, context, 2)).toEqual([]);
    expect(assignments.take(lines, context, 100)).toEqual([{ line: 6, text: lines[5] }]);
    expect(assignments.take(lines, context, 100)).toEqual([]);
  });
});
