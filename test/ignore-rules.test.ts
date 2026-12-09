import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
} from "../src/application/index.js";
import { createDefaultConfig } from "../src/domain/config.js";
import {
  ignoredBy,
  ignoredWithAncestors,
  parseIgnoreRules,
  type IgnoreScope,
} from "../src/domain/ignore-rules.js";
import { classifyChange } from "../src/infrastructure/change-watch.js";
import {
  scanRepositoryDetailed,
  scanRepositoryInventory,
} from "../src/infrastructure/repository-scanner.js";
import { walkSourceTree } from "../src/infrastructure/source-tree-stamp.js";
import { pathMayHaveStructure } from "../src/structural/freshness.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-ignore-"));
  temporaryRoots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  return root;
}

const scope = (text: string, base = "", parent: IgnoreScope | null = null): IgnoreScope =>
  ({ base, rules: parseIgnoreRules(text), parent });

describe("the rules of an ignore file", () => {
  it("reads comments, blank lines, and spaces at the end of a line as nothing", () => {
    expect(parseIgnoreRules("# a comment\n\n   \n")).toEqual([]);
    const rules = scope("build   \r\n\\#notes\n");
    expect(ignoredBy(rules, "build", true)).toBe(true);
    expect(ignoredBy(rules, "#notes", false)).toBe(true);
    // A file that starts with a byte order mark still gives its first rule.
    expect(ignoredBy(scope("\uFEFFlogs/\n"), "logs", true)).toBe(true);
  });

  it("matches a rule without a slash at any depth and a rule with one from its directory", () => {
    const rules = scope("__pycache__/\n/workspace/\nclient/Logs/\n*.min.js\n");
    expect(ignoredBy(rules, "__pycache__", true)).toBe(true);
    expect(ignoredBy(rules, "tools/gen/__pycache__", true)).toBe(true);
    expect(ignoredBy(rules, "workspace", true)).toBe(true);
    expect(ignoredBy(rules, "client/workspace", true)).toBe(false);
    expect(ignoredBy(rules, "client/Logs", true)).toBe(true);
    expect(ignoredBy(rules, "mirror/client/Logs", true)).toBe(false);
    expect(ignoredBy(rules, "web/app.min.js", false)).toBe(true);
    expect(ignoredBy(rules, "web/app.js", false)).toBe(false);
  });

  it("matches a rule that ends in a slash against directories only", () => {
    const rules = scope("cache/\nnotes\n");
    expect(ignoredBy(rules, "cache", true)).toBe(true);
    expect(ignoredBy(rules, "cache", false)).toBe(false);
    expect(ignoredBy(rules, "notes", true)).toBe(true);
    expect(ignoredBy(rules, "notes", false)).toBe(true);
  });

  it("reads `*`, `?`, a set, and `**` as Git does", () => {
    const rules = scope("gen/*.cs\ndata/table?.lua\nlib[0-9]/\n[!a-c]x.md\n**/Temp/\ndocs/**/draft.md\nout/**\n");
    expect(ignoredBy(rules, "gen/Api.cs", false)).toBe(true);
    // A star does not cross a slash.
    expect(ignoredBy(rules, "gen/deep/Api.cs", false)).toBe(false);
    expect(ignoredBy(rules, "data/table1.lua", false)).toBe(true);
    expect(ignoredBy(rules, "data/table12.lua", false)).toBe(false);
    expect(ignoredBy(rules, "lib7", true)).toBe(true);
    expect(ignoredBy(rules, "libx", true)).toBe(false);
    expect(ignoredBy(rules, "dx.md", false)).toBe(true);
    expect(ignoredBy(rules, "bx.md", false)).toBe(false);
    expect(ignoredBy(rules, "Temp", true)).toBe(true);
    expect(ignoredBy(rules, "a/b/Temp", true)).toBe(true);
    expect(ignoredBy(rules, "docs/draft.md", false)).toBe(true);
    expect(ignoredBy(rules, "docs/a/b/draft.md", false)).toBe(true);
    expect(ignoredBy(rules, "out/any/thing.ts", false)).toBe(true);
    expect(ignoredBy(rules, "out", true)).toBe(false);
    // A name is matched as it is written.
    expect(ignoredBy(rules, "temp", true)).toBe(false);
    // What cannot be read as a set is the character itself.
    expect(ignoredBy(scope("a[b\n"), "a[b", false)).toBe(true);
    expect(ignoredBy(scope("a+b(1).ts\n"), "a+b(1).ts", false)).toBe(true);
  });

  it("lets the last rule that matches decide, and the nearest file before a file above it", () => {
    const rules = scope("*.lua\n!keep.lua\n");
    expect(ignoredBy(rules, "drop.lua", false)).toBe(true);
    expect(ignoredBy(rules, "keep.lua", false)).toBe(false);
    expect(ignoredBy(scope("!keep.lua\n*.lua\n"), "keep.lua", false)).toBe(true);

    const root = scope("*.gen.cs\n/vendor/\n");
    const nested = scope("!Api.gen.cs\n/local/\n", "tools", root);
    expect(ignoredBy(nested, "tools/Api.gen.cs", false)).toBe(false);
    expect(ignoredBy(nested, "tools/Other.gen.cs", false)).toBe(true);
    // A rule with a slash is bound to the directory of its own file.
    expect(ignoredBy(nested, "tools/local", true)).toBe(true);
    expect(ignoredBy(nested, "local", true)).toBe(false);
    expect(ignoredBy(nested, "vendor", true)).toBe(true);
    // The rules of a directory say nothing about its siblings.
    expect(ignoredBy(nested, "other/Api.gen.cs", false)).toBe(true);
  });

  it("says of a bare path whether it or a directory above it is ignored", () => {
    const rules = scope("/scratch/\n*.tmp\n/keep/file.cs\n");
    expect(ignoredWithAncestors(rules, "scratch/run/a.cs")).toBe(true);
    expect(ignoredWithAncestors(rules, "src/scratch/a.cs")).toBe(false);
    expect(ignoredWithAncestors(rules, "src/a.tmp")).toBe(true);
    expect(ignoredWithAncestors(rules, "keep/file.cs")).toBe(true);
    // `scratch` itself may be a file, which the rule does not ignore.
    expect(ignoredWithAncestors(rules, "scratch")).toBe(false);
    expect(ignoredWithAncestors(null, "scratch/run/a.cs")).toBe(false);
  });
});

const FILES: Record<string, string> = {
  ".rgignore": "# copies and scratch\n/mirror/src/\n/scratch/\n*.gen.ts\n",
  "src/main.ts": "export const main = 1;\n",
  "src/api.gen.ts": "export const generated = 1;\n",
  "src/tools/.ignore": "/fixtures/\n!keep.gen.ts\n",
  "src/tools/keep.gen.ts": "export const kept = 1;\n",
  "src/tools/fixtures/sample.ts": "export const sample = 1;\n",
  "src/tools/fixtures/deep/more.ts": "export const more = 1;\n",
  "mirror/src/main.ts": "export const main = 1;\n",
  "mirror/own.ts": "export const own = 1;\n",
  "scratch/run.ts": "export const run = 1;\n",
  "fixtures/top.ts": "export const top = 1;\n",
};

const SEEN = ["fixtures/top.ts", "mirror/own.ts", "src/main.ts", "src/tools/keep.gen.ts"];

async function walked(root: string, ignoreFiles: boolean): Promise<{ files: string[]; digest: string; directories: number }> {
  const files: string[] = [];
  const stamp = await walkSourceTree(root, {
    excludeDirectories: [],
    indexable: (name) => name.endsWith(".ts"),
    ignoreFiles,
    onFile: ({ relativePath }) => {
      if (relativePath.endsWith(".ts")) files.push(relativePath);
    },
  });
  if (stamp === null) throw new Error("The tree was not walked.");
  return { files: files.sort(), digest: stamp.digest, directories: stamp.directories };
}

describe("a walk that follows the ignore files of a tree", () => {
  it("does not enter an ignored directory and does not see an ignored file", async () => {
    const root = await tree(FILES);
    const followed = await walked(root, true);
    expect(followed.files).toEqual(SEEN);
    // The root, fixtures, mirror, src, and src/tools.
    expect(followed.directories).toBe(5);

    // A walk that is not asked to follow them sees every file, as before.
    const plain = await walked(root, false);
    expect(plain.files).toEqual(Object.keys(FILES).filter((path) => path.endsWith(".ts")).sort());
    expect(plain.directories).toBe(9);
    expect(plain.digest).not.toBe(followed.digest);
  });

  it("stamps the ignore files, and nothing that they ignore", async () => {
    const root = await tree(FILES);
    const before = (await walked(root, true)).digest;

    // A source file in an ignored directory, and an ignored file, change nothing.
    await writeFile(join(root, "scratch", "later.ts"), "export const later = 1;\n", "utf8");
    await writeFile(join(root, "src", "other.gen.ts"), "export const other = 1;\n", "utf8");
    expect((await walked(root, true)).digest).toBe(before);

    // A source file that is seen changes the stamp.
    await writeFile(join(root, "src", "seen.ts"), "export const seen = 1;\n", "utf8");
    const withSeen = (await walked(root, true)).digest;
    expect(withSeen).not.toBe(before);

    // New rules change it too, whether or not they hide a file.
    await writeFile(join(root, ".rgignore"), "/mirror/src/\n/scratch/\n*.gen.ts\n/nothing-here/\n", "utf8");
    expect((await walked(root, true)).digest).not.toBe(withSeen);
  });
});

describe("a scan of a tree without Git", () => {
  it("leaves out what the ignore files ignore, in the files and in the inventory", async () => {
    const root = await tree(FILES);
    const policy = createDefaultConfig("fixture").source;

    const scan = await scanRepositoryDetailed(root, policy);
    expect(scan.discoveryMode).toBe("filesystem");
    expect(scan.files.map((file) => file.path).sort()).toEqual(SEEN);

    const inventory = await scanRepositoryInventory(root, policy);
    const listed = inventory.artifacts.map((artifact) => artifact.path).sort();
    expect(listed).toEqual([".rgignore", ...SEEN, "src/tools/.ignore"].sort());
  });

  it("is the scan Git answers where Git names the files", async () => {
    const root = await tree(FILES);
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });

    const scan = await scanRepositoryDetailed(root, createDefaultConfig("fixture").source);
    expect(scan.discoveryMode).toBe("git");
    // Git decides, and it does not read these files.
    expect(scan.files.map((file) => file.path).sort()).toEqual(
      Object.keys(FILES).filter((path) => path.endsWith(".ts")).sort(),
    );
  });
});

describe("a reported change in a tree whose scan follows ignore files", () => {
  const excluded = new Set(["library"]);
  const rules = scope("/scratch/\n/workspace/\n*.gen.ts\n");
  const kind = (type: string, name: string | null): string =>
    classifyChange(type, name, excluded, pathMayHaveStructure, rules);

  it("does not count below an ignored directory", () => {
    expect(kind("rename", "scratch\\run\\new.ts")).toBe("none");
    expect(kind("change", "workspace\\notes\\draft.md")).toBe("none");
    expect(kind("change", "src\\api.gen.ts")).toBe("none");
    // The same names elsewhere are not what the rules name.
    expect(kind("rename", "src\\scratch\\new.ts")).toBe("shape");
    expect(kind("change", "src\\main.ts")).toBe("content");
    // A lost event still means that anything may have changed.
    expect(kind("change", null)).toBe("shape");
  });

  it("counts new rules as a change of the file set", () => {
    expect(kind("change", ".rgignore")).toBe("shape");
    expect(kind("change", "src\\tools\\.ignore")).toBe("shape");
    expect(kind("change", "src\\.gitignore")).toBe("shape");
  });
});

// The caller is as far from one copy as from the other, so only the rules decide.
const COPIES: Record<string, string> = {
  "client/Util.cs": "namespace Game { public static class Util { public static int Twice(int value) { return value * 2; } } }\n",
  "tools/Caller.cs":"namespace Game { public class Caller { public int Run() { return Util.Twice(2); } } }\n",
  "mirror/Util.cs": "namespace Game { public static class Util { public static int Twice(int value) { return value * 2; } } }\n",
};

const TWICE = "client/Util.cs#method:Game.Util.Twice";

describe("an index of a tree without Git that holds a copy of its own source", () => {
  it("resolves a call once the copy is ignored", async () => {
    const root = await tree(COPIES);
    await initializeProject(root);

    // Two declarations answer the call, so it has no target.
    const ambiguous = await traceProjectStructure(root, TWICE, "incoming", 1);
    expect(ambiguous.trace.found).toBe(true);
    expect(ambiguous.trace.edges).toEqual([]);

    // The next read sees the new rules, drops the copy, and resolves the call.
    await writeFile(join(root, ".rgignore"), "/mirror/\n", "utf8");
    const resolved = await traceProjectStructure(root, TWICE, "incoming", 1);
    expect(resolved.trace.edges.map((edge) => [edge.from, edge.to])).toEqual([
      ["tools/Caller.cs#method:Game.Caller.Run", TWICE],
    ]);
    const copy = await traceProjectStructure(root, "mirror/Util.cs#method:Game.Util.Twice", "incoming", 1);
    expect(copy.trace.found).toBe(false);

    // Without the rules the copy is indexed again.
    await rm(join(root, ".rgignore"));
    const metrics = (await buildStructuralIndex(root)).metrics;
    expect(metrics.filesSupported).toBe(3);
    expect((await traceProjectStructure(root, TWICE, "incoming", 1)).trace.edges).toEqual([]);
  });
});
