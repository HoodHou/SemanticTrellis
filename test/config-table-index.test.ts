import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
} from "../src/application/index.js";
import { queryProjectConfig } from "../src/application/config-query.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "strellis-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Configuration table schema + SQLite row index", () => {
  it("indexes 500+ rows without truncation, resolves cross-table FKs, CSV, and Erlang data tables", async () => {
    const repo = await makeTempDir();
    await initializeProject(repo);
    await mkdir(join(repo, "design"), { recursive: true });
    await mkdir(join(repo, "data"), { recursive: true });
    await mkdir(join(repo, "src"), { recursive: true });

    // 1. Large .strellis.json projection (500 rows -> exceeds legacy 40 row / 300 symbol limits).
    // Row 423 is "critical strike mastery", which "raises the critical strike rate by 10%".
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: 10000 + i,
      name: i === 423 ? "\u66b4\u51fb\u5f3a\u5316\u6280\u80fd" : `Skill_${i}`,
      buff_id: 3000 + (i % 10),
      desc: i === 423 ? "\u89e6\u53d1\u66b4\u51fb\u7387+10%\u589e\u76ca" : `Regular skill ${i}`,
    }));
    await writeFile(
      join(repo, "design", "skills.xlsx.strellis.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "semantic-trellis-projection",
        source: {
          path: "design/skills.xlsx",
          sha256: "b".repeat(64),
          mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
        producer: { tool: "test", version: "1.0" },
        omissions: [],
        warnings: [],
        content: {
          sheets: [
            {
              name: "SkillTable",
              fields: [
                { name: "id", type: "int", comment: "\u6280\u80fd\u4e3b\u952e" },
                { name: "name", type: "string", comment: "\u6280\u80fd\u540d\u79f0" },
                { name: "buff_id", type: "int", comment: "\u89e6\u53d1BuffID", foreignKey: "BuffTable" },
                { name: "desc", type: "string", comment: "\u7b56\u5212\u63cf\u8ff0" },
              ],
              rows,
            },
            {
              name: "BuffTable",
              fields: [
                { name: "id", type: "int", comment: "Buff\u4e3b\u952e" },
                { name: "effect", type: "string", comment: "\u6548\u679c" },
              ],
              rows: [{ id: 3003, effect: "\u66b4\u51fb\u7387+10%" }],
            },
          ],
        },
      }),
      "utf8",
    );

    // 2. Native CSV table with type row + Chinese comment row ("item id", "item name",
    // "bound skill", "note"), a "frost staff" that casts "ice frost" spells, and a "flame ring"
    await writeFile(
      join(repo, "design", "ItemTable.csv"),
      [
        "id,name,skill_id,desc",
        "int,string,int,string",
        "\u9053\u5177ID,\u9053\u5177\u540d\u79f0,\u7ed1\u5b9a\u6280\u80fd,\u8bf4\u660e",
        "5001,\u5bd2\u51b0\u6cd5\u6756,10423,\u91ca\u653e\u51b0\u971c\u6cd5\u672f",
        "5002,\u70c8\u7130\u6212\u6307,10001,\u589e\u52a0\u706b\u7130\u4f24\u5bb3",
      ].join("\n"),
      "utf8",
    );

    // 3. Erlang generated data table module ("ice frost queen", "shadow assassin") + caller
    await writeFile(
      join(repo, "data", "data_hero.erl"),
      [
        "-module(data_hero).",
        "-export([get/1]).",
        'get(2001) -> #{id => 2001, name => <<"\u51b0\u971c\u5973\u738b"/utf8>>, skill_id => 10423};',
        'get(2002) -> #{id => 2002, name => <<"\u6697\u5f71\u523a\u5ba2"/utf8>>, skill_id => 10001};',
        "get(_) -> undefined.",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "src", "hero_logic.erl"),
      [
        "-module(hero_logic).",
        "-export([load_hero/1]).",
        "load_hero(HeroId) ->",
        "    data_hero:get(HeroId).",
      ].join("\n"),
      "utf8",
    );

    const built = await buildStructuralIndex(repo);
    expect(built.metrics.filesSupported).toBe(4);

    // Verify all 500 rows indexed and row 10423 (way past 40!) is directly queryable by ID and Chinese text
    const byId = await queryProjectConfig(repo, { table: "SkillTable", rowId: "10423", repairStale: false });
    expect(byId.rows).toHaveLength(1);
    expect(byId.rows[0]?.row.name).toBe("\u66b4\u51fb\u5f3a\u5316\u6280\u80fd");
    expect(byId.tables[0]?.rowCount).toBe(500);
    expect(byId.tables[0]?.foreignKeys).toContain("BuffTable");

    // "critical strike rate +10%"
    const byChinese = await queryProjectConfig(repo, { query: "\u66b4\u51fb\u7387+10%", repairStale: false });
    expect(byChinese.rows.some((r) => r.tableName === "SkillTable" && r.rowId === "10423")).toBe(true);
    expect(byChinese.rows.some((r) => r.tableName === "BuffTable" && r.rowId === "3003")).toBe(true);

    // Verify short 2-char CJK query, "ice frost", (LIKE fallback) on CSV & Erlang data_hero
    const shortCjk = await queryProjectConfig(repo, { query: "\u51b0\u971c", repairStale: false });
    expect(shortCjk.rows.some((r) => r.tableName === "ItemTable" && r.rowId === "5001")).toBe(true);
    expect(shortCjk.rows.some((r) => r.tableName === "data_hero" && r.rowId === "2001")).toBe(true);

    // Verify cross-table foreign-key trace: SkillTable -> BuffTable
    const fkTrace = await traceProjectStructure(repo, "SkillTable", "outgoing", 1, false);
    expect(fkTrace.trace.found).toBe(true);
    expect(fkTrace.trace.symbols.some((s) => s.name === "BuffTable")).toBe(true);

    // Verify Erlang code -> data_hero reads_config tracking
    const heroCfg = await queryProjectConfig(repo, { table: "data_hero", rowId: "2001", repairStale: false });
    expect(heroCfg.codeReaders.some((r) => r.ownerName === "hero_logic.load_hero")).toBe(true);
  });
});
