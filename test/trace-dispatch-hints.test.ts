import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentTrace, type AgentTraceOptions } from "../src/application/agent-read.js";
import { buildStructuralIndex, initializeProject } from "../src/application/index.js";
import { structuralTraceOutputSchema } from "../src/mcp/schemas.js";
import { NumericAssignments } from "../src/structural/numeric-assignments.js";

const transport = [
  'Transport = Transport or BaseClass("Transport")',
  "function Transport:Connect(id)",
  '    self:Listen(id,self:Callback("_OnFinish"))',
  '    self:Listen(id,self:Callback("_OnStart"))',
  '    self.names[id] = "Finish_"..id',
  "end",
  "function Transport:_OnFinish(data,id)",
  "    self[self.names[id]](self, data)",
  "end",
  "function Transport:_OnStart(data,id) end",
  "function Transport:Ignore(id)",
  '    self.names[id] = "Unused_"..id',
  "end",
];

const screen = [
  "public class Screen {",
  "public void RunTask(dynamic unknown) { unknown.FinishJob(); }",
  "}",
];

describe("supplementary source in an agent trace", () => {
  let root: string;
  const trace = async (name: string, options?: AgentTraceOptions) =>
    structuralTraceOutputSchema.parse(await agentTrace(root, name, options)).trace;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "semantic-trellis-dispatch-"));
    const write = (name: string, lines: string[]) => writeFile(join(root, name), lines.join("\n"));
    await write("Transport.lua", transport);
    await write("Client.lua", [
      'Client = Client or BaseClass("Client", Transport)',
      "function Client:Initialize()",
      "    self:Connect(42)",
      "    self:Connect(15842)",
      "    self:Ignore(61)",
      "    -- self:Connect(20)",
      "end",
      ...[42, 58, 61, 20, 18].map(n => "function Client:Finish_" + n + "(data) return data end"),
      'Other = Other or BaseClass("Other", Transport)',
      "function Other:Initialize()",
      "    self:Connect(18)",
      "end",
    ]);
    await write("Platform.cs", [
      "#if DESKTOP", "#define IS_LOCAL", "#elif MOBILE", "#define IS_REMOTE", "#endif",
      "public class Platform {", "  public const int StateZero = 0;", "  public static int Active() {",
      "#if IS_LOCAL || IS_REMOTE", "   return StateZero;", "#else", "   return -1;", "#endif", "  }", "}",
    ]);
    await write("Handler.cs", [
      "public class Handler {", "public void FinishJob() { }", "public void RunOnce() { }", "}",
    ]);
    await write("Other.cs", screen);
    await initializeProject(root);
    await buildStructuralIndex(root);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("keeps a name assembled at runtime separate from resolved caller edges", async () => {
    const result = await trace("Client.Finish_42");
    expect(result.dispatchCandidate).toEqual({
      site: { symbol: "Client.lua#method:Client.Initialize", line: 3, text: "    self:Connect(42)" },
      target: {
        symbol: "Transport.lua#method:Transport.Connect",
        lines: [2, 6],
        text: transport.slice(1, 6).join("\n"),
      },
      quotedMembers: [{
        symbol: "Transport.lua#method:Transport._OnFinish",
        lines: [7, 9],
        text: transport.slice(6, 9).join("\n"),
      }],
    });
    expect(result.symbols.some(s => s.id.endsWith("Transport.Connect"))).toBe(false);
    expect(result.symbols[0]?.referencedBy).toBeUndefined();
  });

  it("rejects a longer number, a different owner, a comment and an unrelated prefix", async () => {
    for (const n of [58, 18, 20, 61]) {
      expect((await trace("Client.Finish_" + n)).dispatchCandidate).toBeUndefined();
    }
  });

  it("includes complete extra excerpts only in space still available for source", async () => {
    for (const options of [{ depth: 0 }, { direction: "outgoing" as const }, { includeBody: false }]) {
      expect((await trace("Client.Finish_42", options)).dispatchCandidate).toBeUndefined();
    }
    for (const maxSourceCharacters of [0, 5, 64, 120, 250, 400, 1_500]) {
      const t = await trace("Client.Finish_42", { maxSourceCharacters });
      const extra = t.dispatchCandidate;
      const chars = t.symbols.reduce((n, s) => n + (s.source?.text.length ?? 0), 0);
      const added = extra ? [extra.site, extra.target, ...extra.quotedMembers].reduce((n, s) => n + s.text.length, 0) : 0;
      expect(chars + added).toBeLessThanOrEqual(maxSourceCharacters);
    }
  });

  it("shows a possible interface call when another entry is traced with the method", async () => {
    const combined = await trace("Handler.FinishJob", { also: ["Handler.RunOnce"] });
    const hit = combined.mentions?.groups[0]?.hits[0];
    expect(hit?.text).toContain("unknown.FinishJob()");
    expect(hit?.line).toBe(2);
    expect(combined.symbols.some(s => s.id.endsWith("Screen.RunTask"))).toBe(false);
    const outgoing = await trace("Handler.FinishJob", { also: ["Handler.RunOnce"], direction: "outgoing" });
    expect(outgoing.mentions).toBeUndefined();
  });

  it("leaves out a possible call in a file that changed since the index was built", async () => {
    await writeFile(join(root, "Other.cs"), ["// A line above the others.", ...screen].join("\n"));
    try {
      const older = await agentTrace(root, "Handler.FinishJob", { also: ["Handler.RunOnce"], repairStale: false });
      expect(older.trace.mentions).toBeUndefined();
      expect(older.staleFiles).toEqual(["Other.cs"]);
    } finally {
      await writeFile(join(root, "Other.cs"), screen.join("\n"));
    }
  });

  it("shows whole local feature guards and explicit numeric constants for a branch", async () => {
    const body = (await trace("Platform.Active")).symbols[0]?.source;
    expect(body?.directives?.map(s => s.line)).toEqual([1, 2, 3, 4, 5]);
    expect(body?.assignments).toEqual([{ line: 7, text: "  public const int StateZero = 0;" }]);
    const constants = new NumericAssignments(2000);
    const context = { startLine: 8, endLine: 12, truncated: false, text: "#if IS_LOCAL" };
    const block = ["#if DESKTOP", "#define IS_LOCAL", "#endif"];
    expect(constants.directives(block.slice(0, 2), context, 200)).toEqual([]);
    expect(constants.directives(["#define OTHER"], context, 200)).toEqual([]);
    expect(constants.directives(block, context, 10)).toEqual([]);
    expect(constants.directives(block, context, 200)).toHaveLength(3);
    expect(constants.directives(block, context, 200)).toEqual([]);
  });

  it("does not reuse a registration after its source changes", async () => {
    await writeFile(join(root, "Transport.lua"), transport.join("\n").replace("Finish_", "Discard_"));
    try {
      // Until the next build the index still leads to the changed file.
      const older = await agentTrace(root, "Client.Finish_42", { repairStale: false });
      expect(older.trace.dispatchCandidate).toBeUndefined();
      expect(older.staleFiles).toEqual(["Transport.lua"]);
      await buildStructuralIndex(root);
      expect((await trace("Client.Finish_42")).dispatchCandidate).toBeUndefined();
    } finally {
      await writeFile(join(root, "Transport.lua"), transport.join("\n"));
      await buildStructuralIndex(root);
    }
  });
});
