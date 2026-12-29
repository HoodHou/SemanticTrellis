import { execFile } from "node:child_process";
import { access, appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectConfig } from "../src/domain/model.js";

const scans = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/infrastructure/repository-scanner.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/repository-scanner.js")>();
  const scanRepositoryDetailed: typeof original.scanRepositoryDetailed = (...args) => {
    scans.count += 1;
    return original.scanRepositoryDetailed(...args);
  };
  return { ...original, scanRepositoryDetailed };
});

const {
  agentGrep,
  buildStructuralIndex,
  getFileSymbols,
  grepStructure,
  initializeProject,
  projectStatus,
  withStoredStructuralIndex,
} = await import("../src/application/index.js");
const { runCli } = await import("../src/cli/index.js");
const { createDefaultConfig } = await import("../src/domain/config.js");
const { projectLayout } = await import("../src/infrastructure/layout.js");
const { openSqliteDatabase } = await import("../src/infrastructure/sqlite.js");
const { createSemanticTrellisMcpServer } = await import("../src/mcp/server.js");
const { pathMayHaveStructure } = await import("../src/structural/freshness.js");
const { createDefaultLanguageRegistry } = await import("../src/structural/registry.js");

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

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "strellis-policy-"));
  roots.push(root);
  return root;
}

async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
}

async function git(root: string, ...args: string[]): Promise<void> {
  await execFileAsync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", ...args],
    { cwd: root, windowsHide: true },
  );
}

/** Rewrites the configuration as an editor would. */
async function configure(root: string, change: (config: ProjectConfig) => void): Promise<void> {
  const path = projectLayout(root).configFile;
  const config = JSON.parse(await readFile(path, "utf8")) as ProjectConfig;
  change(config);
  await writeFile(path, JSON.stringify(config, null, 2), "utf8");
}

const without = (...extensions: string[]) => (config: ProjectConfig): void => {
  config.source.extensions = config.source.extensions.filter((listed) => !extensions.includes(listed));
};

const ERLANG = "-module(battle).\n-export([start/0]).\nstart() -> battle_token.\n";
const ENTRY = "export function entry(): number { return 1; }\n";

/** A project whose configuration was written before an adapter read Erlang and CSV. */
async function olderProject(options: { git: boolean; files?: Record<string, string> }): Promise<string> {
  const root = await directory();
  if (options.git) await git(root, "init", "--quiet");
  await initializeProject(root);
  await configure(root, without(".erl", ".hrl", ".csv"));
  await put(root, { "src/entry.ts": ENTRY, "src/battle.erl": ERLANG, ...options.files });
  return root;
}

async function indexedPaths(root: string): Promise<string[]> {
  await buildStructuralIndex(root);
  return withStoredStructuralIndex(root, (index) => index?.filePage(null, 100).map((file) => file.path) ?? []);
}

async function scansOf(work: () => Promise<unknown>): Promise<number> {
  scans.count = 0;
  await work();
  return scans.count;
}

function console(): { lines: string[]; io: { out(line: string): void; error(line: string): void } } {
  const lines: string[] = [];
  return { lines, io: { out: (line) => lines.push(line), error: (line) => lines.push(line) } };
}

describe("a source policy that changed since the index was built", () => {
  it.each([true, false])("takes effect at the next read and only once, with Git: %s", async (withGit) => {
    const root = await olderProject({ git: withGit });
    expect(await indexedPaths(root)).toEqual(["src/entry.ts"]);
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(0);

    // A listed extension brings its files in, and a removed one takes them out.
    await configure(root, (config) => config.source.extensions.push(".erl"));
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(1);
    expect(await indexedPaths(root)).toEqual(["src/battle.erl", "src/entry.ts"]);
    await configure(root, without(".ts"));
    expect(await indexedPaths(root)).toEqual(["src/battle.erl"]);

    // So does an excluded directory, and a smaller size limit.
    await configure(root, (config) => config.source.extensions.push(".ts"));
    expect(await indexedPaths(root)).toEqual(["src/battle.erl", "src/entry.ts"]);
    await configure(root, (config) => config.source.excludeDirectories.push("src"));
    expect(await indexedPaths(root)).toEqual([]);
    await configure(root, (config) => config.source.excludeDirectories.pop());
    expect(await indexedPaths(root)).toEqual(["src/battle.erl", "src/entry.ts"]);
    await configure(root, (config) => {
      config.source.maxFileBytes = ENTRY.length;
    });
    expect(await indexedPaths(root)).toEqual(["src/entry.ts"]);
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(0);

    // The same policy, written in another order, asks for nothing.
    await configure(root, (config) => config.source.extensions.reverse());
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(0);
  });

  it("scans an index once that was stored without its source policy", async () => {
    const root = await olderProject({ git: false });
    await buildStructuralIndex(root);
    const database = openSqliteDatabase(projectLayout(root).structuralIndexFile);
    database.exec("DELETE FROM meta WHERE key IN ('source_policy', 'unlisted_files')");
    database.close();

    expect(await projectStatus(root)).not.toHaveProperty("unlistedFiles");
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(1);
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(0);
    expect((await projectStatus(root)).unlistedFiles).toEqual({ ".erl": 1 });
  });
});

describe("a changed file in a Git repository", () => {
  const large = `export const large = "${"x".repeat(createDefaultConfig("limit").source.maxFileBytes)}";\n`;

  it.each([
    ["was deleted", (root: string) => rm(join(root, "src/other.ts")), ["src/entry.ts"]],
    ["grew over the size limit", (root: string) => put(root, { "src/other.ts": large }), ["src/entry.ts"]],
    ["is new and over the size limit", (root: string) => put(root, { "src/new.ts": large }), ["src/entry.ts", "src/other.ts"]],
  ] as const)("does not keep the index stale when it %s", async (_change, change, indexed) => {
    const root = await olderProject({ git: true, files: { "src/other.ts": "export const other = 1;\n" } });
    await git(root, "add", "-A");
    await git(root, "commit", "--quiet", "-m", "one");
    await buildStructuralIndex(root);

    await change(root);
    expect(await indexedPaths(root)).toEqual(indexed);
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(0);
    // Once it is a file that a scan takes, the next read finds it.
    const path = _change === "is new and over the size limit" ? "src/new.ts" : "src/other.ts";
    await put(root, { [path]: "export const back = 1;\n" });
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(1);
    expect(await indexedPaths(root)).toContain(path);
  });

  it("does not keep the index stale when only its extension keeps it out", async () => {
    const root = await olderProject({ git: true });
    await git(root, "add", "-A");
    await git(root, "commit", "--quiet", "-m", "one");
    await buildStructuralIndex(root);
    const threeReads = async (): Promise<void> => {
      for (let read = 0; read < 3; read += 1) await buildStructuralIndex(root);
    };

    await appendFile(join(root, "src/battle.erl"), "stop() -> ok.\n");
    expect(await scansOf(threeReads)).toBe(0);
    await put(root, { "src/fresh.erl": "-module(fresh).\n" });
    expect(await scansOf(threeReads)).toBe(0);
    // A file that is indexed is still noticed beside them.
    await appendFile(join(root, "src/entry.ts"), "export const more = 2;\n");
    expect(await scansOf(threeReads)).toBe(1);
  });

  it("does not keep the index stale in a project with structural settings", async () => {
    const root = await olderProject({ git: true, files: { "lua/a.lua": "local M = {}\nreturn M\n" } });
    await configure(root, (config) => {
      config.structural = { configReaders: ["GetCfg"] };
    });
    await git(root, "add", "-A");
    await git(root, "commit", "--quiet", "-m", "one");
    await buildStructuralIndex(root);

    await put(root, { "lua/a.lua": "local M = {}\nfunction M.Run() end\nreturn M\n" });
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(1);
    expect(await scansOf(() => buildStructuralIndex(root))).toBe(0);
  });
});

describe("files that the configuration keeps out of the index", () => {
  it("are counted by type wherever someone would miss them", async () => {
    const root = await olderProject({
      git: false,
      files: {
        "src/util.erl": "-module(util).\n",
        "include/defs.hrl": "-define(A, 1).\n",
        // No adapter reads these, and excluded ones are no one's loss.
        "assets/logo.png": "png\n",
        "node_modules/x/x.erl": "-module(x).\n",
      },
    });
    const unlistedFiles = { ".erl": 2, ".hrl": 1 };

    const built = await buildStructuralIndex(root);
    expect(built.metrics.unlistedFiles).toEqual(unlistedFiles);
    // An unchanged index still says so.
    expect((await buildStructuralIndex(root)).metrics.unlistedFiles).toEqual(unlistedFiles);
    expect((await projectStatus(root)).unlistedFiles).toEqual(unlistedFiles);

    await expect(getFileSymbols(root, "src/battle.erl")).rejects.toThrow(
      "No indexed file matches src/battle.erl. No .erl file is indexed: source.extensions in " +
        ".semantic-trellis/config.json does not list the extension.",
    );
    await expect(getFileSymbols(root, "src/absent.ts")).rejects.toThrow(/^No indexed file matches src\/absent\.ts\.$/);

    // A search says it only when it found nothing.
    expect((await grepStructure(root, "battle_token")).unlistedFiles).toEqual(unlistedFiles);
    expect(await agentGrep(root, "battle_token")).toMatchObject({ groups: [], unlistedFiles });
    expect(await grepStructure(root, "entry")).not.toHaveProperty("unlistedFiles");
    expect(await agentGrep(root, "entry")).not.toHaveProperty("unlistedFiles");

    const notice = "Not indexed: 3 file(s) whose type source.extensions does not list: .erl (2), .hrl (1).\n" +
      `To index them: strellis init --add-extensions ".erl,.hrl" "${root}"`;
    for (const command of [["structure", root], ["status", root], ["grep", "battle_token", root]]) {
      const { lines, io } = console();
      expect(await runCli(command, io)).toBe(0);
      expect(lines.at(-1)).toBe(notice);
    }
  });

  it("are named by the MCP tools in the shape that their schemas declare", async () => {
    const root = await olderProject({ git: false });
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "source-policy-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    // Listing the tools gives the client the schemas it checks results against.
    await client.listTools();

    for (const [name, args] of [
      ["semantic_trellis_structure", {}],
      ["semantic_trellis_status", {}],
      ["semantic_trellis_grep", { pattern: "battle_token" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ unlistedFiles: { ".erl": 1 } });
    }
  });
});

describe("adding extensions to a configuration", () => {
  it("lists the new ones, keeps the rest, and indexes their files at the next read", async () => {
    const root = await olderProject({ git: false });
    await buildStructuralIndex(root);
    const path = projectLayout(root).configFile;
    const before = JSON.parse(await readFile(path, "utf8")) as ProjectConfig;
    await writeFile(path, JSON.stringify({ ...before, laterSetting: { kept: true } }), "utf8");

    const result = await initializeProject(root, { addExtensions: ["erl", " .HRL ", ".ts", ".erl"] });
    expect(result).toMatchObject({ createdConfig: false, addedExtensions: [".erl", ".hrl"] });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ...before,
      source: { ...before.source, extensions: [...before.source.extensions, ".erl", ".hrl"] },
      laterSetting: { kept: true },
    });
    expect((await getFileSymbols(root, "src/battle.erl")).symbols.map((symbol) => symbol.name)).toContain("start");
    expect(await projectStatus(root)).not.toHaveProperty("unlistedFiles");

    expect((await initializeProject(root, { addExtensions: [".erl"] })).addedExtensions).toEqual([]);
  });

  it("does it from the command line, for an existing and for a new project", async () => {
    const existing = await olderProject({ git: false });
    const first = console();
    expect(await runCli(["init", "--add-extensions", ".erl,.hrl", existing], first.io)).toBe(0);
    expect(first.lines).toContain("Config: added .erl, .hrl to source.extensions");
    const again = console();
    expect(await runCli(["init", existing, "--add-extensions", ".erl"], again.io)).toBe(0);
    expect(again.lines).toContain("Config: unchanged");

    const fresh = console();
    expect(await runCli(["init", await directory(), "--add-extensions", ".vue"], fresh.io)).toBe(0);
    expect(fresh.lines).toContain("Config: created, added .vue to source.extensions");
  });

  it.each(["src/*.erl", "tar.gz", "", "a b"])("refuses %j before it writes anything", async (extension) => {
    const root = await directory();
    await expect(initializeProject(root, { addExtensions: [".erl", extension] })).rejects.toThrow("Not a file extension");
    await expect(access(join(root, ".semantic-trellis"))).rejects.toThrow("ENOENT");
  });
});

describe("the default source policy", () => {
  it("lists every extension that an adapter reads", () => {
    const { extensions } = createDefaultConfig("defaults").source;
    const read = createDefaultLanguageRegistry().extensions();
    expect(read.filter((extension) => !extensions.includes(extension))).toEqual([]);
    // The freshness checks keep a list of their own, so as not to load the adapters.
    const file = (extension: string): string => extension === ".json" ? "a.strellis.json" : `a${extension}`;
    expect(read.filter((extension) => !pathMayHaveStructure(file(extension)))).toEqual([]);
  });
});
