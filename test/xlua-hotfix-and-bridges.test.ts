import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
} from "../src/application/index.js";
import { queryStructuralBridges } from "../src/application/bridges.js";
import { runCli } from "../src/cli/index.js";
import { loadConfig, saveConfig } from "../src/infrastructure/project-store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "strellis-bridges-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("xLua hotfixes, global host aliases, and cross-boundary bridges", () => {
  it("resolves xlua.hotfix and configured global CS host aliases to C# methods", async () => {
    const repo = await makeTempDir();
    await initializeProject(repo);
    const config = await loadConfig(repo);
    config.structural = {
      luaHostAliases: {
        BattleUnit: "Game.Battle.BattleUnit",
        NetMgr: "Game.Net.NetManager",
      },
    };
    await saveConfig(repo, config);

    await mkdir(join(repo, "Assets", "Scripts"), { recursive: true });
    await mkdir(join(repo, "Assets", "Lua"), { recursive: true });
    await mkdir(join(repo, "proto"), { recursive: true });

    await writeFile(
      join(repo, "proto", "battle.proto"),
      [
        'syntax = "proto3";',
        "package game.battle;",
        "message CS_CAST_SKILL {",
        "  int32 skill_id = 1;",
        "}",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "Assets", "Scripts", "BattleUnit.cs"),
      [
        "namespace Game.Battle {",
        "  public class BattleUnit {",
        "    public void ApplyDamage(int amount) {}",
        "    public void ResetState() {}",
        "  }",
        "}",
        "namespace Game.Net {",
        "  public class NetManager {",
        "    public static void DispatchPacket(int id) {}",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "Assets", "Lua", "BattleHotfix.lua"),
      [
        "local M = {}",
        "function M.ApplyPatches()",
        '  xlua.hotfix(BattleUnit, "ApplyDamage", function(self, amount) end)',
        "  xlua.hotfix(CS.Game.Battle.BattleUnit, {",
        "    ResetState = function(self) end",
        "  })",
        "end",
        "function M.CastSkill(skillId)",
        '  local cfg = ConfigMgr.Get("SkillTable", skillId)',
        '  NetMgr.DispatchPacket(10201)',
        '  SendProto("CS_CAST_SKILL", { skill_id = skillId })',
        "end",
        "return M",
      ].join("\n"),
      "utf8",
    );

    const built = await buildStructuralIndex(repo);
    expect(built.metrics.filesSupported).toBe(3);

    // Global alias NetMgr.DispatchPacket resolves directly to C# NetManager.DispatchPacket
    const netTrace = await traceProjectStructure(repo, "NetManager.DispatchPacket", "incoming", 1, false);
    expect(netTrace.trace.found).toBe(true);
    expect(netTrace.trace.symbols.some((s) => s.qualifiedName === "M.CastSkill")).toBe(true);

    // xlua.hotfix resolves to both C# methods with `hotfixes` edge
    const dmgTrace = await traceProjectStructure(repo, "BattleUnit.ApplyDamage", "incoming", 1, false);
    expect(dmgTrace.trace.found).toBe(true);
    expect(dmgTrace.trace.edges.some((e) => e.kind === "hotfixes")).toBe(true);

    const resetTrace = await traceProjectStructure(repo, "BattleUnit.ResetState", "incoming", 1, false);
    expect(resetTrace.trace.edges.some((e) => e.kind === "hotfixes")).toBe(true);

    // Protocol send resolves to .proto message CS_CAST_SKILL
    const protoTrace = await traceProjectStructure(repo, "CS_CAST_SKILL", "incoming", 1, false);
    expect(protoTrace.trace.found).toBe(true);
    expect(protoTrace.trace.edges.some((e) => e.kind === "sends_proto")).toBe(true);

    // Indexed bridge query finds hotfixes, sends_proto, and reads_config
    const bridges = await queryStructuralBridges(repo);
    expect(bridges.entries.filter((e) => e.kind === "hotfixes")).toHaveLength(2);
    expect(bridges.entries.some((e) => e.kind === "sends_proto" && e.targetName === "CS_CAST_SKILL")).toBe(true);
    expect(bridges.entries.some((e) => e.kind === "reads_config" && e.targetName === "SkillTable")).toBe(true);

    // The command line lists the kinds it is asked for and refuses one that does not exist
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
    expect(await runCli(["bridges", repo, "--kinds", "hotfixes", "--json"], io)).toBe(0);
    expect(JSON.parse(lines.splice(0).join("\n"))).toMatchObject({ kinds: ["hotfixes"], entries: [{}, {}] });
    expect(await runCli(["bridges", repo, "--kinds", "hotfixes,hotfix"], io)).toBe(1);
    expect(lines).toEqual(["Unknown reference kind: hotfix"]);
  });
});
