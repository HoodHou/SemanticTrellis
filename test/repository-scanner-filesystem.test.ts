import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const metadata = vi.hoisted(() => ({
  paths: [] as string[],
  vanished: null as string | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const stat = ((path: Parameters<typeof original.stat>[0]) => {
    const text = String(path);
    metadata.paths.push(text);
    if (metadata.vanished !== null && text.endsWith(metadata.vanished)) {
      return Promise.reject(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }));
    }
    return original.stat(path);
  }) as typeof original.stat;
  return { ...original, stat };
});

const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
const { createDefaultConfig } = await import("../src/domain/config.js");
const { scanRepositoryDetailed, scanRepositoryInventory } = await import(
  "../src/infrastructure/repository-scanner.js"
);

const temporaryRoots: string[] = [];
const PACKAGES = 40;

afterEach(async () => {
  metadata.vanished = null;
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function put(root: string, path: string, content = "value = 1\n"): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(join(absolute, ".."), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

/** A tree without Git: more directories than the walk lists at once. */
async function tree(): Promise<{ root: string; sources: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-walk-"));
  temporaryRoots.push(root);
  const sources: string[] = [];
  for (let index = 0; index < PACKAGES; index += 1) {
    const name = `pkg${String(index).padStart(2, "0")}`;
    await put(root, `${name}/mod.ts`, `export const value${index} = ${index};\n`);
    await put(root, `${name}/inner/deep.py`);
    await put(root, `${name}/notes.txt`, "not a source extension\n");
    sources.push(`${name}/mod.ts`, `${name}/inner/deep.py`);
  }
  await put(root, "top.md", "# Top\n");
  sources.push("top.md");
  // Version-control metadata and other excluded directories, at any depth and case.
  await put(root, ".svn/pristine/ab/copy.ts");
  await put(root, ".hg/store/data.py");
  await put(root, "node_modules/dependency/index.js");
  await put(root, "pkg00/Build/generated.ts");
  // An excluded name is skipped as a file as well.
  await put(root, "pkg00/dist", "a file named like an excluded directory\n");
  return { root, sources: sources.sort((left, right) => left.localeCompare(right)) };
}

function statted(root: string): string[] {
  return metadata.paths
    .map((path) => relative(root, path).replace(/\\/g, "/"))
    .filter((path) => path !== "")
    .sort((left, right) => left.localeCompare(right));
}

describe("repository scanner without Git", () => {
  it("walks every directory and returns the eligible files in path order", async () => {
    const { root, sources } = await tree();
    const policy = createDefaultConfig("walk").source;

    metadata.paths.length = 0;
    const scan = await scanRepositoryDetailed(root, policy);

    expect(scan.discoveryMode).toBe("filesystem");
    expect(scan.files.map((file) => file.path)).toEqual(sources);
    expect(scan.files.every((file) => file.hash.length === 64 && file.size > 0)).toBe(true);
    // Metadata is read for the eligible files and for nothing else.
    expect(statted(root)).toEqual(sources);

    const again = await scanRepositoryDetailed(root, policy, { previousFiles: scan.files });
    expect(again.files).toEqual(scan.files);
  });

  it("reads nothing of the files a caller does not include", async () => {
    const { root, sources } = await tree();
    const policy = createDefaultConfig("walk").source;
    const typescript = sources.filter((path) => path.endsWith(".ts"));

    metadata.paths.length = 0;
    const scan = await scanRepositoryDetailed(root, policy, {
      include: (path) => path.endsWith(".ts"),
    });

    expect(scan.files.map((file) => file.path)).toEqual(typescript);
    expect(statted(root)).toEqual(typescript);
  });

  it("treats a file deleted after its directory was listed as absent", async () => {
    const { root, sources } = await tree();
    metadata.vanished = join("pkg03", "mod.ts");

    const scan = await scanRepositoryDetailed(root, createDefaultConfig("walk").source);

    expect(scan.files.map((file) => file.path)).toEqual(
      sources.filter((path) => path !== "pkg03/mod.ts"),
    );
  });

  it("lists every artifact outside the excluded directories in an inventory", async () => {
    const { root, sources } = await tree();

    const inventory = await scanRepositoryInventory(root, createDefaultConfig("walk").source);

    expect(inventory.discoveryMode).toBe("filesystem");
    const eligible = inventory.artifacts.filter((artifact) => artifact.eligible);
    const other = inventory.artifacts.filter((artifact) => !artifact.eligible);
    expect(eligible.map((artifact) => artifact.path)).toEqual(sources);
    expect(other).toHaveLength(PACKAGES);
    expect(other.every((artifact) => artifact.path.endsWith("/notes.txt"))).toBe(true);
    expect(other[0]?.reasons).toEqual(["unsupported-extension"]);
  });
});
