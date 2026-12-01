import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  gitState: 0,
  forceHash: [] as unknown[],
  include: [] as unknown[],
  literalPaths: [] as string[],
}));

vi.mock("../src/infrastructure/repository-state.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/repository-state.js")>();
  return {
    ...original,
    readGitRepositoryState: async (root: string) => {
      calls.gitState += 1;
      return original.readGitRepositoryState(root);
    },
  };
});

vi.mock("../src/infrastructure/repository-scanner.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/infrastructure/repository-scanner.js")>();
  const scanRepositoryDetailed: typeof original.scanRepositoryDetailed = (root, policy, options = {}) => {
    calls.forceHash.push(options.forceHash);
    calls.include.push(options.include);
    return original.scanRepositoryDetailed(root, policy, options);
  };
  return { ...original, scanRepositoryDetailed };
});

vi.mock("../src/structural/cross-layer.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/structural/cross-layer.js")>();
  const withCrossLayerReferences: typeof original.withCrossLayerReferences = (contribution, source, catalog) => {
    calls.literalPaths.push(contribution.path);
    return original.withCrossLayerReferences(contribution, source, catalog);
  };
  return { ...original, withCrossLayerReferences };
});

const {
  buildStructuralIndex,
  grepStructure,
  initializeProject,
  materializeStructuralIndex,
} = await import("../src/application/index.js");

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function git(root: string, ...args: string[]): Promise<void> {
  await execFileAsync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: root, windowsHide: true },
  );
}

async function writeRepoFile(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

async function repository(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-refresh-"));
  temporaryRoots.push(root);
  await git(root, "init", "--quiet");
  for (const [path, content] of Object.entries(files)) await writeRepoFile(root, path, content);
  await initializeProject(root);
  return root;
}

const CODE = {
  "src/helper.ts": "export function helper(): number { return 1; }\n",
  "src/main.ts": 'import { helper } from "./helper.js";\nexport function main(): number { return helper(); }\n',
  "src/extra.ts": 'import { main } from "./main.js";\nexport const extra = main();\n',
};

function literalTargets(root: string): Record<string, string[]> {
  const index = materializeStructuralIndex(root);
  const targets: Record<string, string[]> = {};
  for (const contribution of Object.values(index.contributions)) {
    if (!contribution.path.endsWith(".ts")) continue;
    targets[contribution.path] = contribution.references
      .filter((reference) => reference.kind === "references")
      .map((reference) => reference.targetName)
      .sort();
  }
  return targets;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("structural refresh", () => {
  it("asks Git once when a read finds the index stale", async () => {
    const root = await repository(CODE);
    await buildStructuralIndex(root);
    // A clean read records the state the next probe compares against.
    await grepStructure(root, "helper", { repairStale: true });

    await writeRepoFile(root, "src/added.ts", "export const added = 1;\n");
    calls.gitState = 0;
    const result = await grepStructure(root, "added", { repairStale: true });

    expect(result.filesSearched).toBe(4);
    expect(result.totalHits).toBeGreaterThan(0);
    // The probe that found the new file passes its Git state on to the build.
    expect(calls.gitState).toBe(1);
  });

  it("scans only the files a language adapter reads", async () => {
    const root = await repository({
      ...CODE,
      "docs/guide.md": "# Guide\n",
      "data/settings.json": '{ "value": 1 }\n',
      "data/pipeline.yaml": "steps: []\n",
      "native/driver.c": "int main(void) { return 0; }\n",
    });

    calls.include.length = 0;
    const built = await buildStructuralIndex(root);

    // Seven files match the source policy; four of them have an adapter.
    expect(built.metrics).toMatchObject({ filesDiscovered: 4, filesSupported: 4, parsedFiles: 4 });
    const include = calls.include.at(-1) as (path: string) => boolean;
    expect(include("src/main.ts")).toBe(true);
    expect(include("docs/guide.md")).toBe(true);
    expect(include("data/table.strellis.json")).toBe(true);
    expect(include("data/settings.json")).toBe(false);
    expect(include("data/pipeline.yaml")).toBe(false);
    expect(include("native/driver.c")).toBe(false);
  });

  it("hashes only the paths that differ after another commit", async () => {
    const root = await repository(CODE);
    await git(root, "add", "-A");
    await git(root, "commit", "--quiet", "-m", "first");

    calls.forceHash.length = 0;
    const first = await buildStructuralIndex(root);
    expect(first.metrics.parsedFiles).toBe(3);
    // Nothing was indexed before, so there is no earlier commit to compare with.
    expect(calls.forceHash.at(-1)).toBe(true);

    await writeRepoFile(
      root,
      "src/main.ts",
      'import { helper } from "./helper.js";\nexport function main(): number { return helper() + 1; }\n',
    );
    await git(root, "add", "-A");
    await git(root, "commit", "--quiet", "-m", "second");

    calls.forceHash.length = 0;
    const second = await buildStructuralIndex(root);
    expect(second.metrics.parsedFiles).toBe(1);
    const forced = calls.forceHash.at(-1);
    expect(forced).toBeInstanceOf(Set);
    const paths = forced as Set<string>;
    expect(paths.has("src/main.ts")).toBe(true);
    expect(paths.has("src/helper.ts")).toBe(false);
    expect(paths.has("src/extra.ts")).toBe(false);
  });

  it("rewrites only the code files a document change affects", async () => {
    const guide = (second: string): string =>
      `# Guide\n\n## Alpha Section\n\nFirst.\n\n## ${second}\n\nSecond.\n`;
    const files = {
      "docs/guide.md": guide("Beta Section"),
      "src/a.ts": 'export const a = "Alpha Section";\n',
      "src/b.ts": 'export const b = "Beta Section";\n',
      "src/c.ts": 'export const c = "Delta Section";\n',
      "src/d.ts": 'export const d = "./docs/guide.md";\n',
      "src/e.ts": "export const e = 1;\n",
    };
    const root = await repository(files);
    await buildStructuralIndex(root);
    const before = literalTargets(root);
    expect(before["src/a.ts"]).toHaveLength(1);
    expect(before["src/b.ts"]).toHaveLength(1);
    expect(before["src/c.ts"]).toEqual([]);

    // Renaming one heading removes a name b.ts uses and adds one c.ts uses.
    await writeRepoFile(root, "docs/guide.md", guide("Delta Section"));
    calls.literalPaths.length = 0;
    const renamed = await buildStructuralIndex(root);
    expect(renamed.metrics.parsedFiles).toBe(1);
    expect([...calls.literalPaths].sort()).toEqual(["src/b.ts", "src/c.ts"]);
    const after = literalTargets(root);
    expect(after["src/a.ts"]).toEqual(before["src/a.ts"]);
    expect(after["src/b.ts"]).toEqual([]);
    expect(after["src/c.ts"]).toHaveLength(1);
    expect(after["src/d.ts"]).toEqual(before["src/d.ts"]);

    // The incremental result equals an index built from the final files.
    const fresh = await repository({ ...files, "docs/guide.md": guide("Delta Section") });
    await buildStructuralIndex(fresh);
    expect(after).toEqual(literalTargets(fresh));

    // A document edit that changes no catalog name loads no code file.
    await writeRepoFile(root, "docs/guide.md", `${guide("Delta Section")}\nMore text.\n`);
    calls.literalPaths.length = 0;
    await buildStructuralIndex(root);
    expect(calls.literalPaths).toEqual([]);
    expect(literalTargets(root)).toEqual(after);
  });
});
