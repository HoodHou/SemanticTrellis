import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentGrep,
  buildStructuralIndex,
  grepStructure,
  initializeProject,
} from "../src/application/index.js";
import {
  NEAREST_UNINDEXED_BYTES,
  NEAREST_UNINDEXED_FILES,
} from "../src/application/structural-grep.js";
import { runCli } from "../src/cli/index.js";
import { createDefaultConfig } from "../src/domain/config.js";
import {
  listRepositoryFiles,
  scanRepositoryDetailed,
} from "../src/infrastructure/repository-scanner.js";
import { pathMayHaveStructure } from "../src/structural/freshness.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const policy = createDefaultConfig("unindexed").source;
const include = (path: string): boolean => !pathMayHaveStructure(path);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "strellis-unindexed-"));
  roots.push(root);
  return root;
}

async function write(root: string, files: Record<string, string>): Promise<void> {
  await Promise.all(Object.entries(files).map(async ([path, text]) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }));
}

async function git(root: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd: root, windowsHide: true });
}

/** A project whose index is built, so that a search that does not refresh can answer. */
async function project(files: Record<string, string>): Promise<string> {
  const root = await directory();
  await initializeProject(root);
  await write(root, { "src/entry.ts": "export const entry = 1;\n", ...files });
  await buildStructuralIndex(root);
  return root;
}

describe("listing the files outside the index", () => {
  const tree = {
    "zeta.json": "{}\n",
    "alpha.yaml": "a: 1\n",
    "src/entry.ts": "export const entry = 1;\n",
    "b/config.json": "{}\n",
    "a/deep/er/one.json": "{}\n",
    "a/deep/two.toml": "x = 1\n",
    "a-b/three.json": "{}\n",
    "a/logo.png": "no source extension\n",
    "node_modules/pkg/package.json": "{}\n",
    "generated/out.json": "{}\n",
    ".ignore": "generated/\n*.skip.json\n",
    "b/large.skip.json": "{}\n",
  };

  it("lists what a scan reads, the nearest to the root first", async () => {
    const root = await directory();
    await write(root, tree);

    const listed = await listRepositoryFiles(root, policy, { include });
    expect(listed).toEqual({
      paths: [
        "alpha.yaml",
        "zeta.json",
        "a-b/three.json",
        "b/config.json",
        "a/deep/two.toml",
        "a/deep/er/one.json",
      ],
      complete: true,
    });
    const scanned = await scanRepositoryDetailed(root, policy, { include });
    expect(scanned.discoveryMode).toBe("filesystem");
    expect([...listed.paths].sort()).toEqual(scanned.files.map((file) => file.path).sort());
  });

  it("gives the same order when Git names the files", async () => {
    const root = await directory();
    await write(root, tree);
    const walked = await listRepositoryFiles(root, policy, { include });
    // Git reads its own rules and knows nothing of an `.ignore`.
    await rm(join(root, ".ignore"));
    await write(root, { ".gitignore": "generated/\n*.skip.json\n" });
    await git(root, "init", "--quiet");

    expect(await listRepositoryFiles(root, policy, { include })).toEqual(walked);
    const scanned = await scanRepositoryDetailed(root, policy, { include });
    expect(scanned.discoveryMode).toBe("git");
    expect([...walked.paths].sort()).toEqual(scanned.files.map((file) => file.path).sort());
  });

  it.each([true, false])("stops at a limit and says so, with Git: %s", async (withGit) => {
    const root = await directory();
    await write(root, { "a.json": "{}\n", "b/b.json": "{}\n", "b/c/c.json": "{}\n" });
    if (withGit) await git(root, "init", "--quiet");

    expect(await listRepositoryFiles(root, policy, { include, limit: 2 }))
      .toEqual({ paths: ["a.json", "b/b.json"], complete: false });
    expect(await listRepositoryFiles(root, policy, { include, limit: 3 }))
      .toEqual({ paths: ["a.json", "b/b.json", "b/c/c.json"], complete: true });
  });

  it.each([true, false])("looks only below a path prefix, with Git: %s", async (withGit) => {
    const root = await directory();
    await write(root, {
      "top.json": "{}\n",
      "app/one.json": "{}\n",
      "app/config/two.json": "{}\n",
      "app-other/three.json": "{}\n",
    });
    if (withGit) await git(root, "init", "--quiet");

    const below = async (pathPrefix: string): Promise<string[]> =>
      (await listRepositoryFiles(root, policy, { include, pathPrefix })).paths;
    expect(await below("app")).toEqual(["app/one.json", "app/config/two.json"]);
    expect(await below("app/config")).toEqual(["app/config/two.json"]);
    expect(await below("app/one.json")).toEqual(["app/one.json"]);
    expect(await below("missing")).toEqual([]);
  });
});

describe("a search that does not refresh", () => {
  it("includes the unindexed files and marks no truncation when it read them all", async () => {
    const root = await project({
      "config/sys.json": "{ \"token\": \"needle_here\" }\n",
      // One large file is not left out while the rest is small.
      "package-lock.json": `{ "pad": "${"x".repeat(900_000)}", "last": "needle_here" }\n`,
    });

    const result = await grepStructure(root, "needle_here", {
      repairStale: false,
      includeUnindexed: "nearest",
    });
    expect(result.groups.map((group) => group.path).sort()).toEqual(["config/sys.json", "package-lock.json"]);
    expect(result.filesSearched).toBe(3);
    expect(result).not.toHaveProperty("unindexedTruncated");
  });

  it("reads a bounded number of files, says so, and reaches the rest below a prefix", async () => {
    const many = Object.fromEntries(Array.from({ length: NEAREST_UNINDEXED_FILES + 20 }, (_, index) => [
      `data/${String(index).padStart(5, "0")}.json`,
      "{}\n",
    ]));
    const root = await project({
      ...many,
      "near.json": "{ \"token\": \"needle_near\" }\n",
      "data/deep/far.json": "{ \"token\": \"needle_far\" }\n",
    });
    const search = (pattern: string, options: Parameters<typeof grepStructure>[2]) =>
      grepStructure(root, pattern, { repairStale: false, ...options });

    const near = await search("needle_near", { includeUnindexed: "nearest" });
    expect(near.groups.map((group) => group.path)).toEqual(["near.json"]);
    expect(near.unindexedTruncated).toBe(true);
    expect(near.filesSearched).toBe(NEAREST_UNINDEXED_FILES + 1);

    const far = await search("needle_far", { includeUnindexed: "nearest" });
    expect(far.groups).toEqual([]);
    expect(far.unindexedTruncated).toBe(true);

    const below = await search("needle_far", { includeUnindexed: "nearest", pathPrefix: "data/deep" });
    expect(below.groups.map((group) => group.path)).toEqual(["data/deep/far.json"]);
    expect(below).not.toHaveProperty("unindexedTruncated");

    const all = await search("needle_far", { includeUnindexed: true });
    expect(all.groups.map((group) => group.path)).toEqual(["data/deep/far.json"]);
    expect(all).not.toHaveProperty("unindexedTruncated");

    // The command line and the agent view say it too, and the flag reads all.
    const agent = await agentGrep(root, "needle_far", { repairStale: false });
    expect(agent).toMatchObject({ groups: [], unindexedTruncated: true });
    const agentAll = await agentGrep(root, "needle_far", { repairStale: false, includeUnindexed: true });
    expect(agentAll.groups).toHaveLength(1);
    expect(agentAll).not.toHaveProperty("unindexedTruncated");
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
    expect(await runCli(["grep", "needle_far", root, "--no-refresh"], io)).toBe(0);
    expect(lines.join("\n")).toContain("Not every text file outside the index was searched.");
    lines.length = 0;
    expect(await runCli(["grep", "needle_far", root, "--no-refresh", "--include-unindexed"], io)).toBe(0);
    expect(lines.join("\n")).toContain("data/deep/far.json");
    expect(lines.join("\n")).not.toContain("Not every text file");
  }, 60_000);

  it("spends its bytes on the smallest files first", async () => {
    const megabyte = 1_000_000;
    const large = Math.floor(NEAREST_UNINDEXED_BYTES / megabyte) + 2;
    const files: Record<string, string> = { "z/deep/small.json": "{ \"token\": \"needle_small\" }\n" };
    for (let index = 0; index < large; index += 1) {
      files[`export-${index}.json`] = `"needle_large ${"x".repeat(megabyte - 100)}"\n`;
    }
    const root = await project(files);

    const small = await grepStructure(root, "needle_small", {
      repairStale: false,
      includeUnindexed: "nearest",
    });
    expect(small.groups.map((group) => group.path)).toEqual(["z/deep/small.json"]);
    expect(small.unindexedTruncated).toBe(true);
    const found = await grepStructure(root, "needle_large", {
      repairStale: false,
      includeUnindexed: "nearest",
    });
    expect(found.groups.length).toBeGreaterThan(0);
    expect(found.groups.length).toBeLessThan(large);
  }, 60_000);

  it("does not follow a symbolic link that Git tracks", async (context) => {
    const outside = await directory();
    await write(outside, { "secret.json": "{ \"token\": \"needle_outside\" }\n" });
    const root = await directory();
    await initializeProject(root);
    await write(root, { "src/entry.ts": "export const entry = 1;\n", "inside.json": "{ \"token\": \"needle_inside\" }\n" });
    try {
      await symlink(join(outside, "secret.json"), join(root, "link.json"), "file");
    } catch (error) {
      // Windows lets only some accounts create a link.
      if ((error as NodeJS.ErrnoException).code === "EPERM") return context.skip();
      throw error;
    }
    await git(root, "init", "--quiet");
    await git(root, "-c", "core.symlinks=true", "add", "link.json", "inside.json");
    await buildStructuralIndex(root);

    for (const includeUnindexed of ["nearest", true] as const) {
      const result = await grepStructure(root, "needle_", { repairStale: false, includeUnindexed });
      expect(result.groups.map((group) => basename(group.path))).toEqual(["inside.json"]);
    }
  });
});
