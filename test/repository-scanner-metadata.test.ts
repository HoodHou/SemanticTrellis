import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const metadata = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = ((path: Parameters<typeof original.lstat>[0]) => {
    metadata.paths.push(String(path));
    return original.lstat(path);
  }) as typeof original.lstat;
  return { ...original, lstat };
});

const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
const { createDefaultConfig } = await import("../src/domain/config.js");
const { scanRepositoryDetailed, scanRepositoryInventory } = await import(
  "../src/infrastructure/repository-scanner.js"
);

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

describe("repository scanner metadata reads", () => {
  it("reads metadata only for eligible extensions in a source scan", async () => {
    const root = await mkdtemp(join(tmpdir(), "semantic-trellis-scanner-metadata-"));
    temporaryRoots.push(root);
    await mkdir(join(root, "src"));
    await mkdir(join(root, "assets"));
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
    await writeFile(join(root, "src", "entry.ts"), "export const entry = true;\n", "utf8");
    await writeFile(join(root, "assets", "one.png"), "not really an image", "utf8");
    await writeFile(join(root, "assets", "two.png"), "not really an image", "utf8");
    await writeFile(join(root, "notes.bin"), "binary", "utf8");
    const policy = createDefaultConfig("scanner").source;

    metadata.paths.length = 0;
    const scan = await scanRepositoryDetailed(root, policy);
    expect(scan.files.map((file) => file.path)).toEqual(["src/entry.ts"]);
    expect(metadata.paths.map((path) => basename(path))).toEqual(["entry.ts"]);

    // An inventory still describes every artifact, so it reads them all.
    metadata.paths.length = 0;
    const inventory = await scanRepositoryInventory(root, policy);
    expect(inventory.artifacts.map((artifact) => `${artifact.path}:${artifact.eligible}`)).toEqual([
      "assets/one.png:false",
      "assets/two.png:false",
      "notes.bin:false",
      "src/entry.ts:true",
    ]);
    expect(metadata.paths.map((path) => basename(path)).sort()).toEqual([
      "entry.ts",
      "notes.bin",
      "one.png",
      "two.png",
    ]);
  });

  it("reads no metadata of eligible files the caller does not include", async () => {
    const root = await mkdtemp(join(tmpdir(), "semantic-trellis-scanner-include-"));
    temporaryRoots.push(root);
    await mkdir(join(root, "src"));
    await mkdir(join(root, "data"));
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
    await writeFile(join(root, "src", "entry.ts"), "export const entry = true;\n", "utf8");
    await writeFile(join(root, "data", "settings.json"), '{ "value": 1 }\n', "utf8");
    await writeFile(join(root, "data", "pipeline.yaml"), "steps: []\n", "utf8");
    const policy = createDefaultConfig("scanner").source;

    metadata.paths.length = 0;
    const everything = await scanRepositoryDetailed(root, policy);
    expect(everything.files.map((file) => file.path)).toEqual([
      "data/pipeline.yaml",
      "data/settings.json",
      "src/entry.ts",
    ]);

    metadata.paths.length = 0;
    const included = await scanRepositoryDetailed(root, policy, {
      include: (path) => path.endsWith(".ts"),
    });
    expect(included.discoveryMode).toBe("git");
    expect(included.files.map((file) => file.path)).toEqual(["src/entry.ts"]);
    expect(metadata.paths.map((path) => basename(path))).toEqual(["entry.ts"]);
  });
});
