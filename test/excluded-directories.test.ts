import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentGrep,
  analyzeProjectImpact,
  buildStructuralIndex,
  getFileSymbols,
  grepStructure,
  initializeProject,
  projectStatus,
  withStoredStructuralIndex,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import {
  compileDirectoryExclusions,
  createDefaultConfig,
  directoryExcludedByName,
  isPathExcludedByDirectory,
} from "../src/domain/config.js";
import type { ProjectConfig } from "../src/domain/model.js";
import { projectLayout } from "../src/infrastructure/layout.js";
import { scanRepositoryDetailed } from "../src/infrastructure/repository-scanner.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
}

async function tree(files: Record<string, string>, options: { git: boolean }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "strellis-excluded-"));
  roots.push(root);
  if (options.git) await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  await put(root, files);
  return root;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** Rewrites the list of excluded directories as an editor would. */
async function exclude(root: string, change: (listed: string[]) => string[]): Promise<void> {
  const path = projectLayout(root).configFile;
  const config = JSON.parse(await readFile(path, "utf8")) as ProjectConfig;
  config.source.excludeDirectories = change(config.source.excludeDirectories);
  await writeFile(path, JSON.stringify(config, null, 2), "utf8");
}

async function indexedPaths(root: string): Promise<string[]> {
  await buildStructuralIndex(root);
  return withStoredStructuralIndex(root, (index) => index?.filePage(null, 100).map((file) => file.path) ?? []);
}

function console(): { lines: string[]; io: { out(line: string): void; error(line: string): void } } {
  const lines: string[] = [];
  return { lines, io: { out: (line) => lines.push(line), error: (line) => lines.push(line) } };
}

function type(name: string, body = ""): string {
  return `namespace Town { public class ${name} { ${body} } }\n`;
}

const CLOCK = type("Clock", "public static int Now() { return 1; }");
/** A game whose construction screens lie in directories that the default names exclude. */
const TOWN = {
  "src/Clock.cs": CLOCK,
  "src/Ui/Build/Panel.cs": type("Panel", "public int Opened() { return Clock.Now(); }"),
  "src/Ui/Build/Row.cs": type("Row"),
  "src/Ui/Build/Library/Page.cs": type("Page"),
  "src/Data/Build/Plan.cs": type("Plan"),
};
const TOWN_COUNTS = { "src/Ui/Build": 3, "src/Data/Build": 1 };

describe("the entries of source.excludeDirectories", () => {
  it.each([
    ["build", ["build/a.cs", "src/Build/a.cs", "src/build"], ["src/builder/a.cs"]],
    ["build/", ["build/a.cs", "src/Build/a.cs"], []],
    ["tools/build", ["tools/build/a.cs", "Tools/Build/b/c.cs"], ["build/a.cs", "src/tools/build/a.cs", "tools/builds/a.cs"]],
    // A slash at the start binds the entry to the root, where no other slash could.
    ["/build", ["build/a.cs", "Build/b/c.cs"], ["src/Build/a.cs", "builds/a.cs"]],
    ["./build", ["build/a.cs"], ["src/Build/a.cs"]],
    ["\\build\\", ["build/a.cs"], ["src/Build/a.cs"]],
  ])("reads %j as a name or as a path", (entry, excluded, kept) => {
    const rules = compileDirectoryExclusions([entry]);
    expect(excluded.filter((path) => !isPathExcludedByDirectory(path, rules))).toEqual([]);
    expect(kept.filter((path) => isPathExcludedByDirectory(path, rules))).toEqual([]);
  });

  it.each([
    // The outermost directory, as the path writes it.
    ["src/Ui/Build/Library/Page.cs", "src/Ui/Build"],
    ["Build/Page.cs", "Build"],
    ["src/Ui/Build/", "src/Ui/Build"],
    // A directory with a dot that is read like any other may hold one.
    [".agents/build/tool.py", ".agents/build"],
    // No name excludes these.
    ["src/Ui/Page.cs", null],
    ["src/Ui/Build", null],
    // A path excludes this one on purpose.
    ["tools/build/a.cs", null],
    ["src/build/kept-out/a.cs", null],
    // Only a tool makes these directories, here or further down.
    ["node_modules/x/index.js", null],
    [".cache/build/a.js", null],
    ["src/Build/node_modules/x/index.js", null],
    ["src/Build/.cache/a.js", null],
    ["src/__pycache__/a.py", null],
    // And a build writes these files, whatever holds them.
    ["src/obj/Release/Shop.AssemblyInfo.cs", null],
    ["src/obj/Release/.NETCoreApp,Version=v8.0.AssemblyAttributes.cs", null],
    ["src/obj/Release/Shop.GlobalUsings.g.cs", null],
    ["src/obj/AssemblyInfo.cs", "src/obj"],
  ])("finds the directory whose name alone keeps %s out", (path, directory) => {
    const rules = compileDirectoryExclusions([
      "build", "Library", "obj", "node_modules", "__pycache__", ".cache", "tools/build", "src/build/kept-out",
    ]);
    expect(directoryExcludedByName(path, rules)).toBe(directory);
  });
});

describe("source files in directories that their name excludes", () => {
  it.each([true, false])("are counted wherever someone would miss them, with Git: %s", async (git) => {
    const root = await tree({
      ...TOWN,
      // None of these is missed: no adapter reads it, a tool made it, or the tree says to skip it.
      "src/Ui/Build/icon.png": "png\n",
      "src/Ui/Build/legacy.vue": "vue\n",
      "node_modules/x/index.js": "module.exports = 1;\n",
      "tools/obj/Tool.AssemblyInfo.cs": "// written by a build\n",
      "skipped/Build/Copy.cs": type("Copy"),
      [git ? ".gitignore" : ".ignore"]: "/skipped/\n",
    }, { git });

    const initialized = await initializeProject(root);
    expect(initialized.excludedFiles).toEqual(TOWN_COUNTS);
    // Those with the most files come first.
    expect(Object.keys(initialized.excludedFiles ?? {})).toEqual(Object.keys(TOWN_COUNTS));
    expect(initialized).not.toHaveProperty("excludedFilesTruncated");

    const built = await buildStructuralIndex(root);
    expect(built.metrics).toMatchObject({ filesSupported: 1, excludedFiles: TOWN_COUNTS });
    expect(built.metrics).not.toHaveProperty("excludedFilesTruncated");
    // An unchanged index still says so.
    expect((await buildStructuralIndex(root)).metrics.excludedFiles).toEqual(TOWN_COUNTS);
    expect((await projectStatus(root)).excludedFiles).toEqual(TOWN_COUNTS);

    await expect(getFileSymbols(root, "src/Ui/Build/Panel.cs")).rejects.toThrow(
      "No indexed file matches src/Ui/Build/Panel.cs. No file in src/Ui/Build is indexed: " +
        "source.excludeDirectories in .semantic-trellis/config.json excludes every directory of that name.",
    );
    await expect(getFileSymbols(root, "src/Ui/Panel.cs")).rejects.toThrow(/^No indexed file matches src\/Ui\/Panel\.cs\.$/);
    const files = ["src/Ui/Build/Library/Page.cs", "src/Data/Build/Plan.cs"];
    expect((await analyzeProjectImpact(root, { files })).reasons).toContain(
      `2 changed file(s) are not in the index, so what depends on them is not known: ${files.join(", ")}. ` +
        "The project configuration excludes src/Ui/Build, src/Data/Build in source.excludeDirectories.",
    );
  });

  it("are named by a search only when it finds nothing, and only near the searched path", async () => {
    const root = await tree(TOWN, { git: false });
    await initializeProject(root);

    expect((await grepStructure(root, "Panel")).excludedFiles).toEqual(TOWN_COUNTS);
    expect(await agentGrep(root, "Panel")).toMatchObject({ groups: [], excludedFiles: TOWN_COUNTS });
    expect(await grepStructure(root, "Clock")).not.toHaveProperty("excludedFiles");
    expect(await agentGrep(root, "Clock")).not.toHaveProperty("excludedFiles");

    const near = async (pathPrefix: string) => (await agentGrep(root, "Panel", { pathPrefix })).excludedFiles;
    expect(await near("src")).toEqual(TOWN_COUNTS);
    expect(await near("src/Data/")).toEqual({ "src/Data/Build": 1 });
    expect(await near("src/Ui/Build/Library")).toEqual({ "src/Ui/Build": 3 });
    expect(await near("src/Ui/Bui")).toBeUndefined();
    expect(await near("docs")).toBeUndefined();
  });

  it("enter the index once the name is off the list, and the next name is reported", async () => {
    const root = await tree({ ...TOWN, "build/generated.ts": "export const made = 1;\n" }, { git: false });
    await initializeProject(root);
    expect(await indexedPaths(root)).toEqual(["src/Clock.cs"]);
    // What a tool made is named as the list names it, so it comes last.
    expect(Object.entries((await projectStatus(root)).excludedFiles ?? {})).toEqual([
      ["src/Ui/Build", 3],
      ["src/Data/Build", 1],
      ["build", 1],
    ]);

    // As the notice says: without the name, and with the path of the one that stays out.
    await exclude(root, (listed) => [...listed.filter((name) => name !== "build"), "/build"]);
    expect(await indexedPaths(root)).toEqual([
      "src/Clock.cs",
      "src/Data/Build/Plan.cs",
      "src/Ui/Build/Panel.cs",
      "src/Ui/Build/Row.cs",
    ]);
    expect((await projectStatus(root)).excludedFiles).toEqual({ "src/Ui/Build/Library": 1 });

    // A directory that is listed by its path is meant to stay out, also beside its name.
    await exclude(root, (listed) => [...listed, "src/Ui/Build/Library"]);
    await buildStructuralIndex(root);
    expect(await projectStatus(root)).not.toHaveProperty("excludedFiles");
  });

  it("are listed for twenty directories, those that nobody took from a tool first", async () => {
    const files = Object.fromEntries(Array.from({ length: 15 }, (_, index) => {
      const part = String(index).padStart(2, "0");
      return [[`part${part}/Build/A.cs`, type(`A${part}`)], [`part${part}/build/a.ts`, "export {};\n"]];
    }).flat());
    // One file system knows both names of a part, another only the first.
    const root = await tree(Object.fromEntries(Object.entries(files).map(([path, text], index) =>
      [index % 2 === 0 ? path : `tool-${path}`, text])), { git: false });
    const scan = await scanRepositoryDetailed(root, createDefaultConfig("many").source, { countExcluded: true });

    const listed = Object.keys(scan.excluded?.files ?? {});
    expect(listed).toHaveLength(20);
    expect(listed.slice(0, 15).every((path) => /^part\d\d\/Build$/.test(path))).toBe(true);
    expect(listed.slice(15).every((path) => /^tool-part\d\d\/build$/.test(path))).toBe(true);
    expect(scan.excluded?.truncated).toBe(true);
  });

  it("are not looked for to the end of a large directory without Git", async () => {
    const root = await tree({ "src/Clock.cs": CLOCK, "src/Build/Plan.cs": type("Plan") }, { git: false });
    // A cache with more directories than are read, and its source behind them all.
    for (let index = 0; index < 120; index += 1) {
      await mkdir(join(root, "Library", `a${String(index).padStart(3, "0")}`), { recursive: true });
    }
    await put(root, { "Library/z/Cached.cs": type("Cached") });
    const source = createDefaultConfig("large").source;

    const scan = await scanRepositoryDetailed(root, source, { countExcluded: true });
    expect(scan.excluded).toEqual({ files: { "src/Build": 1 }, truncated: true });
    // Without anything to report there is nothing to be unsure about.
    await rm(join(root, "src/Build"), { recursive: true });
    expect((await scanRepositoryDetailed(root, source, { countExcluded: true })).excluded)
      .toEqual({ files: {}, truncated: false });
    // A caller that does not ask pays nothing.
    expect(await scanRepositoryDetailed(root, source)).not.toHaveProperty("excluded");
  });

  it("are named by the commands together with the way to index them", async () => {
    const root = await tree(TOWN, { git: false });
    const notice = "Not indexed: 4 file(s) of an indexed type in directories that source.excludeDirectories " +
      "excludes by name, in any letter case: src/Ui/Build (3), src/Data/Build (1).\n" +
      `To index them, remove the name from that list in "${projectLayout(root).configFile}", and list by path, ` +
      'such as "/build" or "tools/build", each directory of that name that should stay out.';
    for (const command of [["init", root], ["structure", root], ["status", root], ["grep", "Panel", root]]) {
      const { lines, io } = console();
      expect(await runCli(command, io)).toBe(0);
      expect(lines.at(-1)).toBe(notice);
    }
    const found = console();
    expect(await runCli(["grep", "Clock", root], found.io)).toBe(0);
    expect(found.lines.join("\n")).not.toContain("Not indexed");
  });

  it("are named by the MCP tools in the shape that their schemas declare", async () => {
    const root = await tree(TOWN, { git: false });
    await initializeProject(root);
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "excluded-directories-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    // Listing the tools gives the client the schemas it checks results against.
    await client.listTools();

    for (const [name, args] of [
      ["semantic_trellis_structure", {}],
      ["semantic_trellis_status", {}],
      ["semantic_trellis_grep", { pattern: "Panel" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ excludedFiles: TOWN_COUNTS });
    }
  });
});

describe("the entry that keeps the local state out of Git", () => {
  const entry = "/.semantic-trellis/local/";

  it("is not written where there is no Git", async () => {
    const root = await tree({ "src/Clock.cs": CLOCK }, { git: false });
    const { lines, io } = console();
    expect(await runCli(["init", root], io)).toBe(0);
    expect(await exists(join(root, ".gitignore"))).toBe(false);
    expect(lines.join("\n")).toContain("This tree is not in Git, so no .gitignore was written.");
    expect((await initializeProject(root)).localStateIgnored).toBe(false);
    // One that is there for another reason stays as it is.
    await put(root, { ".gitignore": "*.log\n" });
    await initializeProject(root);
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("*.log\n");
  });

  it("is written once in a Git repository, also after it became one", async () => {
    const root = await tree({ "src/Clock.cs": CLOCK, ".gitignore": "*.log\n" }, { git: false });
    await initializeProject(root);
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });

    const { lines, io } = console();
    expect(await runCli(["init", root], io)).toBe(0);
    expect(lines.join("\n")).not.toContain(".gitignore");
    expect((await initializeProject(root)).localStateIgnored).toBe(true);
    const text = await readFile(join(root, ".gitignore"), "utf8");
    expect(text.startsWith("*.log\n")).toBe(true);
    expect(text.split("\n").filter((line) => line === entry)).toHaveLength(1);
  });

  it.each([
    ["below the root of a repository", async (root: string) => {
      await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
    }],
    // A linked worktree and a submodule hold a file that says where the repository is.
    ["where .git is a file", (root: string) => put(root, { ".git": "gitdir: ../elsewhere\n" })],
  ] as const)("is written %s", async (_place, prepare) => {
    const above = await tree({ "game/src/Clock.cs": CLOCK }, { git: false });
    await prepare(above);
    const root = join(above, "game");
    expect((await initializeProject(root)).localStateIgnored).toBe(true);
    expect(await readFile(join(root, ".gitignore"), "utf8")).toContain(`${entry}\n`);
    expect(await exists(join(above, ".gitignore"))).toBe(false);
  });
});
