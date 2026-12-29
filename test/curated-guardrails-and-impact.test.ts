import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProjectImpact,
  askProject,
  buildStructuralIndex,
  getFileSymbols,
  initializeProject,
  traceProjectStructure,
  validateCurationPatch,
  applyValidatedCurationPatch,
} from "../src/application/index.js";
import { searchGraph } from "../src/domain/query.js";
import { loadGraph } from "../src/infrastructure/project-store.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

const tempDirs: string[] = [];
const clients: Client[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "strellis-guardrails-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Curated guardrails (invariants, aliases, skills) and pre-review impact", () => {
  it("surfaces invariants, locked nodes, skills, and aliases across reads and flags must-review impacts", async () => {
    const repo = await makeTempDir();
    await initializeProject(repo);
    await mkdir(join(repo, "Assets", "Scripts"), { recursive: true });
    await mkdir(join(repo, "Assets", "Lua"), { recursive: true });

    await writeFile(
      join(repo, "Assets", "Scripts", "UltimateSkill.cs"),
      [
        "namespace Game.Combat {",
        "  public class UltimateSkill {",
        "    public void CastUltimate(int unitId) {}",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "Assets", "Scripts", "CombatController.cs"),
      [
        "namespace Game.Combat {",
        "  public class CombatController {",
        "    private UltimateSkill ultimate;",
        "    public void Trigger(int unitId) { ultimate.CastUltimate(unitId); }",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "Assets", "Lua", "UltimateHotfix.lua"),
      [
        "local M = {}",
        "function M.Install()",
        '  xlua.hotfix(CS.Game.Combat.UltimateSkill, "CastUltimate", function(self, id) end)',
        "end",
        "return M",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "Assets", "Scripts", "LocalHelper.cs"),
      "namespace Game.Util { public class LocalHelper { public int Add(int a, int b) { return a + b; } } }\n",
      "utf8",
    );

    const patch = {
      schemaVersion: 1 as const,
      operations: [
        {
          op: "upsert-node" as const,
          node: {
            id: "sys-combat-ult",
            name: "Ultimate Skill System",
            kind: "subsystem" as const,
            summary: "Handles ultimate skill casting and rage consumption.",
            sources: [{ path: "Assets/Scripts/UltimateSkill.cs", role: "primary" as const }],
            tags: ["combat"],
            status: "approved" as const,
            locked: true,
            // "ultimate move", "secret art", "rage skill"
            aliases: ["\u5927\u62db", "\u5965\u4e49", "\u6012\u6c14\u6280"],
            skills: ["combat-frame-sync", "xlua-hotfix-safety"],
          },
        },
        {
          op: "upsert-node" as const,
          node: {
            id: "inv-deterministic-combat",
            name: "Deterministic Combat Rule",
            kind: "invariant" as const,
            summary: "Never call UnityEngine.Random inside combat casting paths.",
            sources: [],
            tags: ["combat", "invariant"],
            status: "approved" as const,
            locked: true,
            skills: ["deterministic-math"],
          },
        },
        {
          op: "upsert-edge" as const,
          edge: {
            id: "edge-inv-ult",
            from: "inv-deterministic-combat",
            to: "sys-combat-ult",
            relation: "validates" as const,
            description: "Applies deterministic rule to ultimate casting.",
            status: "approved" as const,
          },
        },
      ],
    };

    const validated = await validateCurationPatch(repo, patch);
    expect(validated.validationToken).toHaveLength(64);
    await applyValidatedCurationPatch(repo, patch, validated.validationToken);
    await buildStructuralIndex(repo);

    // 1. Glossary alias search finds Ultimate Skill System via the Chinese term for "ultimate move"
    const graph = await loadGraph(repo);
    const aliasHits = searchGraph(graph, "\u5927\u62db", 5);
    expect(aliasHits[0]?.node.id).toBe("sys-combat-ult");
    expect(aliasHits[0]?.matchedFields).toContain("aliases");

    // 2. trace, file_symbols, and ask automatically carry curatedContext (invariants + locked + skills)
    const traced = await traceProjectStructure(repo, "UltimateSkill.CastUltimate", "both", 1, false);
    expect(traced.curatedContext?.nodes[0]?.id).toBe("sys-combat-ult");
    expect(traced.curatedContext?.nodes[0]?.locked).toBe(true);
    expect(traced.curatedContext?.invariants[0]?.id).toBe("inv-deterministic-combat");
    expect(traced.curatedContext?.skills).toEqual([
      "combat-frame-sync",
      "deterministic-math",
      "xlua-hotfix-safety",
    ]);

    const outlined = await getFileSymbols(repo, "Assets/Scripts/UltimateSkill.cs", false);
    expect(outlined.curatedContext?.invariants[0]?.name).toBe("Deterministic Combat Rule");

    const asked = await askProject(repo, "\u5927\u62db", { repairStale: false });
    expect(asked.curatedNodes[0]?.node.id).toBe("sys-combat-ult");
    expect(asked.curatedContext?.invariants[0]?.id).toBe("inv-deterministic-combat");

    // 3. Impact analysis flags C# file with locked node + invariant + Lua hotfix + upstream caller as must-review
    const highRisk = await analyzeProjectImpact(repo, {
      files: ["Assets/Scripts/UltimateSkill.cs"],
      repairStale: false,
    });
    expect(highRisk.reviewTier).toBe("must-review");
    expect(highRisk.hotfixRisks).toHaveLength(1);
    expect(highRisk.hotfixRisks[0]?.direction).toBe("csharp-target-hotfixed");
    expect(highRisk.upstreamCallers.some((c) => c.fromName === "Game.Combat.CombatController.Trigger")).toBe(true);
    expect(highRisk.curatedContext?.invariants).toHaveLength(1);
    expect(highRisk.curatedContext?.skills).toContain("xlua-hotfix-safety");

    // 4. Isolated helper file with no callers/invariants/hotfixes gets fast tier
    const lowRisk = await analyzeProjectImpact(repo, {
      files: ["Assets/Scripts/LocalHelper.cs"],
      repairStale: false,
    });
    expect(lowRisk.reviewTier).toBe("fast");

    // 5. MCP query-mode --no-refresh server exposes impact, bridges, query_config, and curated trace context
    const server = createSemanticTrellisMcpServer(repo, { mode: "query", repairStale: false });
    const client = new Client({ name: "guardrail-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);

    const mcpTrace = await client.callTool({
      name: "semantic_trellis_trace",
      arguments: { query: "UltimateSkill.CastUltimate" },
    });
    const traceJson = JSON.parse((mcpTrace.content as Array<{ text: string }>)[0]!.text);
    expect(traceJson.curated.invariants[0].id).toBe("inv-deterministic-combat");
    expect(traceJson.curated.skills).toContain("combat-frame-sync");

    const mcpImpact = await client.callTool({
      name: "semantic_trellis_impact",
      arguments: { files: ["Assets/Scripts/UltimateSkill.cs"] },
    });
    const impactJson = JSON.parse((mcpImpact.content as Array<{ text: string }>)[0]!.text);
    expect(impactJson.reviewTier).toBe("must-review");
    expect(impactJson.hotfixRisks).toHaveLength(1);
  });
});
