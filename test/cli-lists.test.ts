import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildStructuralIndex, changedFilesOf, initializeProject } from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { projectLayout } from "../src/infrastructure/layout.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "strellis-lists-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
  await initializeProject(root);
  await buildStructuralIndex(root);
  return root;
}

async function cli(...args: string[]): Promise<{ code: number; out: string; error: string }> {
  const out: string[] = [];
  const error: string[] = [];
  const code = await runCli(args, { out: (line) => out.push(line), error: (line) => error.push(line) });
  return { code, out: out.join("\n"), error: error.join("\n") };
}

// PowerShell takes an unquoted `a,b` for two values, and the launcher that npm
// writes for it passes them on as the one argument `a b`.
describe("a list that PowerShell joined with spaces", () => {
  it("names the changed files that it was written with", async () => {
    const root = await project({
      "src/value.ts": "export function value() { return 1; }\n",
      "src/other.ts": "export function other() { return 2; }\n",
      "src/user.ts": "import { value } from \"./value.js\";\nimport { other } from \"./other.js\";\nexport const sum = () => value() + other();\n",
    });
    const joined = await cli("impact", "--files", "src/value.ts src/other.ts", root, "--agent");
    expect(joined.code).toBe(0);
    expect(joined.out).toBe((await cli("impact", "--files", "src/value.ts,src/other.ts", root, "--agent")).out);
    const report = JSON.parse(joined.out) as { changedFiles: string[]; upstreamCallers: Array<{ fromPath: string }> };
    expect(report.changedFiles).toEqual(["src/value.ts", "src/other.ts"]);
    expect(new Set(report.upstreamCallers.map((caller) => caller.fromPath))).toEqual(new Set(["src/user.ts"]));
  });

  it("takes a space for a part of the path where it can be one", async () => {
    const root = await project({
      "docs/old notes.md": "# Old\n",
      "docs/old": "a file\n",
      Makefile: "all:\n",
      "src/a.ts": "export const a = 1;\n",
    });
    const files = (list: string) => changedFilesOf(root, list);
    // On disk under the whole name, although one of its words is a file too.
    expect(await files("docs/old notes.md")).toEqual(["docs/old notes.md"]);
    // Deleted: neither word is a file, or looks like the name of one.
    expect(await files("Shared Assets/gone view.lua")).toEqual(["Shared Assets/gone view.lua"]);
    expect(await files("docs/v1.0 notes.md")).toEqual(["docs/v1.0 notes.md"]);
    // Two deleted files, and one without an extension that is on disk.
    expect(await files("src/gone.ts src/away.ts")).toEqual(["src/gone.ts", "src/away.ts"]);
    expect(await files("Makefile src/a.ts")).toEqual(["Makefile", "src/a.ts"]);
    // As a file list is printed, one path to a line.
    expect(await files("src/a.ts\r\nsrc/gone.ts\n")).toEqual(["src/a.ts", "src/gone.ts"]);
    expect(await files("docs/old notes.md, src/a.ts src/gone.ts,")).toEqual(["docs/old notes.md", "src/a.ts", "src/gone.ts"]);
    expect(await files(" , ")).toEqual([]);
    expect(await cli("impact", "--files", " , ", root)).toMatchObject({ code: 1, error: 'impact requires --files "<path>,<path>".' });
  });

  it("names kinds and extensions", async () => {
    const root = await project({
      "lua/net.lua": "local M = {}\nfunction M.Cast(id)\n  SendProto(\"CS_CAST\", id)\nend\nRegisterProto(\"SC_CAST\", M.Cast)\nreturn M\n",
      "src/value.ts": "export class Value { cast() { return 1; } }\nexport function cast() { return 2; }\n",
    });
    for (const [command, ...lists] of [
      ["bridges", "sends_proto,handles_proto", "sends_proto handles_proto", " sends_proto, handles_proto "],
      ["grep", "function,method", "function method"],
    ] as const) {
      const operands = command === "grep" ? ["cast", root] : [root];
      const [first, ...others] = await Promise.all(lists.map((kinds) => cli(command, ...operands, "--kinds", kinds, "--agent")));
      const untimed = (text: string | undefined) => text?.replace(/"queryDurationMs":[0-9.]+/, "");
      expect(first?.code, command).toBe(0);
      for (const other of others) expect(untimed(other.out), command).toBe(untimed(first?.out));
    }
    expect((await cli("bridges", root, "--kinds", "sends_proto handles_proto")).out).toContain("Bridges: 2 entries.");
    expect(await cli("bridges", root, "--kinds", "sends_proto hotfix")).toMatchObject({ error: "Unknown reference kind: hotfix" });

    const configFile = projectLayout(root).configFile;
    const config = JSON.parse(await readFile(configFile, "utf8")) as { source: { extensions: string[] } };
    config.source.extensions = [".ts"];
    await writeFile(configFile, JSON.stringify(config), "utf8");
    expect((await cli("init", root, "--add-extensions", ".erl .hrl")).out).toContain("added .erl, .hrl to source.extensions");
    expect(await cli("init", root, "--add-extensions", "")).toMatchObject({ code: 1 });
  });
});

describe("a list that does not hold everything", () => {
  it("counts the bridges it leaves out and goes on after them", async () => {
    const root = await project({
      "lua/net.lua": Array.from({ length: 7 }, (_, index) => `SendProto(${100 + index})\n`).join(""),
      "lua/other.lua": "RegisterProto(200, function() end)\n",
    });
    const page = async (...options: string[]) => JSON.parse(
      (await cli("bridges", root, "--kinds", "sends_proto", ...options, "--agent")).out,
    ) as { omittedEntries?: number; nextOffset?: number; entries: Array<{ targetName: string }> };
    const sent: string[] = [];
    let next: number | undefined = 0;
    const left: Array<number | undefined> = [];
    while (next !== undefined) {
      const found = await page("--limit", "3", "--offset", String(next));
      sent.push(...found.entries.map((entry) => entry.targetName));
      left.push(found.omittedEntries);
      next = found.nextOffset;
    }
    expect(sent).toEqual(["100", "101", "102", "103", "104", "105", "106"]);
    expect(left).toEqual([4, 1, undefined]);
    // A whole list says nothing of it, and neither does an empty one.
    expect(Object.keys(await page())).toEqual(["kinds", "targetFilter", "entries"]);
    expect(await page("--offset", "50")).toEqual({ kinds: ["sends_proto"], targetFilter: null, entries: [] });

    const text = (await cli("bridges", root, "--limit", "3", "--offset", "3")).out.split("\n");
    expect(text[0]).toBe("Bridges: 8 entries (5 not listed).");
    expect(text.at(-1)).toBe("  To go on: --offset 6");
    expect((await cli("bridges", root)).out).toContain("Bridges: 8 entries.");
    // An offset past the end passes over what there is, and no more.
    expect((await cli("bridges", root, "--offset", "50")).out).toBe("Bridges: 8 entries (8 not listed).");
    expect(await cli("bridges", root, "--offset", "-1")).toMatchObject({ code: 1 });
  });

  it("lists the tables of the rows a search found, and no others", async () => {
    const rows = (name: string, count: number) =>
      `id,name\n${Array.from({ length: count }, (_, index) => `${index + 1},${name} ${index + 1}\n`).join("")}`;
    const root = await project({
      "design/shop_item.goods.csv": rows("good", 30),
      "design/shop_item.boxes.csv": rows("box", 3),
      "design/weather.csv": rows("rain", 2),
      "lua/shop.lua": [
        "local M = {}",
        "function M.Buy(id)",
        "  return ConfigMgr.Get(\"ShopItem\", id)",
        "end",
        "function M.Sell(id)",
        "  return Config.ShopItem.goods[id]",
        "end",
        "return M",
      ].join("\n"),
    });
    const readers = [{ ownerName: "M.Buy", reads: "ShopItem" }, { ownerName: "M.Sell", reads: "Config.ShopItem.goods" }];
    interface Found {
      omittedTables?: number;
      omittedRows?: number;
      tables: Array<{ tableName: string; rowCount: number }>;
      rows: Array<{ rowId: string }>;
      codeReaders: Array<{ ownerName: string; reads: string }>;
    }
    const query = async (...options: string[]) =>
      JSON.parse((await cli("query-config", root, ...options, "--agent")).out) as Found;
    const names = (found: Found) => found.tables.map((table) => table.tableName);

    // Every row of the search is listed, so nothing is left out.
    const byText = await query("--query", "rain");
    expect(names(byText)).toEqual(["weather"]);
    expect(byText.rows).toHaveLength(2);
    expect(Object.keys(byText)).toEqual(["table", "rowId", "query", "tables", "rows", "codeReaders"]);
    // Two tables hold the id "3"; one row is asked for.
    const byId = await query("--id", "3", "--limit", "1");
    expect(names(byId)).toEqual(["shop_item.boxes"]);
    expect(byId).toMatchObject({ omittedTables: 1, omittedRows: 1 });
    // Nothing found: no table is named, unless the search was for one.
    expect(await query("--query", "snow")).toMatchObject({ tables: [], rows: [] });
    expect(await query("--table", "weather", "--query", "snow")).toMatchObject({ tables: [{ rowCount: 2 }], rows: [] });

    // Asked for by its name in either spelling, a table comes with its readers.
    for (const table of ["shop_item", "ShopItem"]) {
      const named = await query("--table", table);
      expect(names(named)).toEqual(["shop_item.boxes", "shop_item.goods"]);
      expect(named).toMatchObject({ omittedRows: 13, codeReaders: readers });
    }
    // A sheet is read through the module of its workbook.
    expect(await query("--table", "goods")).toMatchObject({ codeReaders: readers });
    expect(await query("--table", "weather")).toMatchObject({ codeReaders: [] });
    expect(JSON.parse((await cli("bridges", root, "--target", "shop_item.goods", "--agent")).out))
      .toMatchObject({ entries: [{ kind: "reads_config", targetName: "ShopItem" }, { targetName: "ShopItem" }] });
    // The name of a data set, as the code writes it, finds the code that reads this one.
    expect(JSON.parse((await cli("bridges", root, "--target", "ShopItem.goods", "--agent")).out))
      .toMatchObject({ entries: [{ ownerName: "M.Sell", targetQualifier: "config::Config.ShopItem.goods" }] });
    expect(JSON.parse((await cli("bridges", root, "--target", "shop_item.goods", "--kinds", "sends_proto", "--agent")).out))
      .toMatchObject({ entries: [] });

    const text = (await cli("query-config", root, "--table", "goods", "--limit", "1")).out;
    expect(text).toContain("Config tables: 1, matched rows: 30 (29 not listed).");
    expect(text).toContain(
      "Places in code that read them: 2.\n  M.Buy · lua/shop.lua:L3 · ShopItem\n  M.Sell · lua/shop.lua:L6 · Config.ShopItem.goods",
    );
  });
});
