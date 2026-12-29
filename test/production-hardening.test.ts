import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentGrep,
  buildStructuralIndex,
  grepStructure,
  initializeProject,
  queryProjectConfig,
  withStructuralIndex,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { openSqliteDatabase } from "../src/infrastructure/sqlite.js";
import { projectLayout } from "../src/infrastructure/layout.js";
import { loadConfig } from "../src/infrastructure/project-store.js";
import { inspectStructuralStore } from "../src/infrastructure/sqlite-structural-store.js";

const tempRoots: string[] = [];

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "strellis-hardening-"));
  tempRoots.push(dir);
  await initializeProject(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("production hardening", () => {
  it("handles huge Erlang functions without call-stack overflow and resists regex backtracking", async () => {
    const root = await makeRepo();
    await mkdir(join(root, "src"), { recursive: true });
    // Over 140,000 tokens in a single function clause (would overflow push(...arr))
    const hugeList = Array.from({ length: 70_000 }, (_, i) => `${i}`).join(",");
    const erlSource = [
      "-module(generated_table_data).",
      "-export([all/0]).",
      `all() -> [${hugeList}].`,
      "",
    ].join("\n");
    await writeFile(join(root, "src", "generated_table_data.erl"), erlSource, "utf8");

    // Pathological unclosed quote + many backslashes for cross-layer sourceLiterals regex
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs", "guide.md"), "# Guide\n\nSee `generated_table_data`.\n", "utf8");
    const nastyBackslashes = `"${"\\\\".repeat(120)}unterminated_literal_without_closing_quote`;
    await writeFile(
      join(root, "src", "backtrack.ts"),
      `export const comment = 1; // ${nastyBackslashes}\n`,
      "utf8",
    );

    const started = performance.now();
    const built = await buildStructuralIndex(root);
    const elapsedMs = performance.now() - started;

    expect(built.metrics.filesSupported).toBe(3);
    expect(elapsedMs).toBeLessThan(15_000);
  });

  it("supports path-based excludeDirectories without excluding unrelated same-named folders", async () => {
    const root = await makeRepo();
    const config = await loadConfig(root);
    config.source.excludeDirectories.push("src/proto", "minigame/copy");
    await writeFile(projectLayout(root).configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    await mkdir(join(root, "src", "proto"), { recursive: true });
    await mkdir(join(root, "other", "proto"), { recursive: true });
    await mkdir(join(root, "minigame", "copy", "nested"), { recursive: true });
    await mkdir(join(root, "src", "core"), { recursive: true });

    await writeFile(join(root, "src", "proto", "gen.erl"), "-module(gen).\nrun() -> ok.\n", "utf8");
    await writeFile(join(root, "other", "proto", "keep.erl"), "-module(keep).\nrun() -> ok.\n", "utf8");
    await writeFile(join(root, "minigame", "copy", "nested", "dup.lua"), "local function dup() end\n", "utf8");
    await writeFile(join(root, "src", "core", "app.erl"), "-module(app).\nrun() -> ok.\n", "utf8");

    await buildStructuralIndex(root);
    const indexedPaths = await withStructuralIndex(root, { repairStale: false }, (reader) => {
      const files: string[] = [];
      let after: string | null = null;
      for (;;) {
        const page = reader.filePage(after, 100);
        for (const f of page) files.push(f.path);
        if (page.length < 100) break;
        after = page.at(-1)?.path ?? null;
      }
      return files;
    });

    expect(indexedPaths).toContain("src/core/app.erl");
    expect(indexedPaths).toContain("other/proto/keep.erl");
    expect(indexedPaths).not.toContain("src/proto/gen.erl");
    expect(indexedPaths).not.toContain("minigame/copy/nested/dup.lua");
  });

  it("keeps --no-refresh grep working on stale files and includes unindexed text files", async () => {
    const root = await makeRepo();
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(
      join(root, "src", "battle.erl"),
      "-module(battle).\n-export([start/0]).\nstart() -> magic_token_before.\n",
      "utf8",
    );
    await writeFile(
      join(root, "config", "sys.json"),
      '{"gateway": "magic_token_unindexed", "port": 18765}\n',
      "utf8",
    );
    await buildStructuralIndex(root);

    // Mutate an indexed file after the index was built.
    await writeFile(
      join(root, "src", "battle.erl"),
      "-module(battle).\n-export([start/0]).\nstart() -> magic_token_before + 1.\n",
      "utf8",
    );

    // Read-only agentGrep (repairStale: false) tolerates stale files and reports staleFiles.
    const staleOk = await agentGrep(root, "magic_token_before", { repairStale: false });
    expect(staleOk.totalHits).toBe(1);
    expect(staleOk.staleFiles).toEqual(["src/battle.erl"]);

    // Read-only CLI `grep --no-refresh --json` also searches unindexed text files (config/sys.json).
    const out: string[] = [];
    const code = await runCli(
      ["grep", "--no-refresh", "--json", "--", "magic_token_unindexed", root],
      { out: (line) => out.push(line), error: () => {} },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.totalHits).toBe(1);
    expect(parsed.groups[0].path).toBe("config/sys.json");
    expect(parsed.filesSearched).toBe(2);
  });

  it("refuses to rebuild or mutate an older schema index under --no-refresh", async () => {
    const root = await makeRepo();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.ts"), "export function alpha() { return 1; }\n", "utf8");
    await buildStructuralIndex(root);

    // Downgrade schema user_version to 14 to simulate an unmigrated index during cutover.
    const dbPath = projectLayout(root).structuralIndexFile;
    const db = openSqliteDatabase(dbPath);
    db.exec("PRAGMA user_version = 14");
    db.close();
    const bytesBefore = await readFile(dbPath);

    await expect(
      grepStructure(root, "alpha", { repairStale: false, allowStale: true }),
    ).rejects.toThrow(/schema v14/i);

    const infoAfter = inspectStructuralStore(root);
    expect(infoAfter.schemaVersion).toBe(14);
    expect(infoAfter.matchesCurrent).toBe(false);
    const bytesAfter = await readFile(dbPath);
    expect(bytesAfter.equals(bytesBefore)).toBe(true);
  });

  it("extracts Erlang config_rows from get_<name>/1 tables with records, tuples, proplists, and UTF-8 byte binaries", async () => {
    const root = await makeRepo();
    await mkdir(join(root, "src"), { recursive: true });
    // UTF-8 bytes for "holy sword of the fallen star": E6 98 9F E9 99 A8 E5 9C A3 E5 89 91
    const utf8Bytes = "230,152,159,233,153,168,229,156,163,229,137,145";
    await writeFile(
      join(root, "src", "rare_item_data.erl"),
      [
        "-module(rare_item_data).",
        "-export([get_rare_item/1, get_item_tuple/1, get_item_props/1]).",
        "",
        `get_rare_item(3001) -> #rare_item{id = 3001, name = <<${utf8Bytes}>>, power = 950};`,
        'get_rare_item(3002) -> #rare_item{id = 3002, name = <<"\u51b0\u971c\u4e4b\u76fe"/utf8>>, power = 720};',
        "get_rare_item(_) -> undefined.",
        "",
        'get_item_tuple(4001) -> {item_cfg, 4001, <<"\u96f7\u9706\u6cd5\u6756"/utf8>>, 880};',
        "get_item_tuple(_) -> false.",
        "",
        'get_item_props(5001) -> [{id, 5001}, {name, <<"\u5f71\u88ad\u5315\u9996"/utf8>>}, {crit, 35}];',
        "get_item_props(_) -> [].",
        "",
      ].join("\n"),
      "utf8",
    );

    await buildStructuralIndex(root);

    const byId = await queryProjectConfig(root, { table: "rare_item_data", rowId: "3001", repairStale: false });
    expect(byId.rows).toHaveLength(1);
    expect(byId.rows[0]?.row.name).toBe("\u661f\u9668\u5723\u5251");
    expect(byId.rows[0]?.row.power).toBe(950);

    // The "thunder staff" and, below, the "dagger of shadows".
    const byCn = await queryProjectConfig(root, { query: "\u96f7\u9706\u6cd5\u6756", repairStale: false });
    expect(byCn.rows.some((r) => r.rowId === "4001")).toBe(true);

    const byProp = await queryProjectConfig(root, { query: "\u5f71\u88ad\u5315\u9996", repairStale: false });
    expect(byProp.rows.some((r) => r.rowId === "5001" && r.row.crit === 35)).toBe(true);
  });
});
