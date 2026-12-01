import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  stampSourceTree,
  type SourceTreeStampOptions,
} from "../src/infrastructure/source-tree-stamp.js";

const temporaryRoots: string[] = [];

const OPTIONS: SourceTreeStampOptions = {
  excludeDirectories: ["node_modules", "Dist"],
  indexable: (name) => name.endsWith(".ts"),
  maxDirectories: 100,
};

async function write(root: string, path: string, content = "x\n"): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

async function tree(files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-stamp-"));
  temporaryRoots.push(root);
  for (const path of files) await write(root, path);
  return root;
}

const stamp = (root: string, options: Partial<SourceTreeStampOptions> = {}): Promise<string | null> =>
  stampSourceTree(root, { ...OPTIONS, ...options });

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("source tree stamp", () => {
  it("is repeatable while the tree does not change", async () => {
    const root = await tree(["src/a.ts", "src/core/b.ts", "assets/logo.png", "docs/deep/er/notes.txt"]);

    const first = await stamp(root);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await stamp(root)).toBe(first);
  });

  it("changes when an indexable file appears in a directory that held none", async () => {
    const root = await tree(["src/core/b.ts", "assets/logo.png"]);
    await mkdir(join(root, "empty"));
    const before = await stamp(root);

    await write(root, "assets/tool.ts");
    const besideOtherFiles = await stamp(root);
    await write(root, "src/a.ts");
    const besideSubdirectory = await stamp(root);
    await write(root, "empty/c.ts");
    const inEmptyDirectory = await stamp(root);

    expect(new Set([before, besideOtherFiles, besideSubdirectory, inEmptyDirectory]).size).toBe(4);
  });

  it("changes when a directory appears or an indexable file is renamed or removed", async () => {
    const root = await tree(["src/a.ts", "src/b.ts"]);
    const before = await stamp(root);

    await mkdir(join(root, "src", "new"));
    const withDirectory = await stamp(root);
    await rm(join(root, "src", "b.ts"));
    const withoutFile = await stamp(root);

    expect(withDirectory).not.toBe(before);
    expect(withoutFile).not.toBe(withDirectory);
  });

  it("ignores files that cannot be indexed", async () => {
    const root = await tree(["src/a.ts", "assets/logo.png"]);
    const before = await stamp(root);

    await write(root, "assets/more.png");
    await write(root, "src/readme.txt");

    expect(await stamp(root)).toBe(before);
  });

  it("does not enter excluded directories or the Git directory", async () => {
    const root = await tree(["src/a.ts", "node_modules/pkg/index.ts", "dist/out.ts", ".git/hooks/x.ts"]);
    const before = await stamp(root);

    // Excluded names are compared without case, as in a source scan.
    await write(root, "node_modules/pkg/added.ts");
    await write(root, "dist/added.ts");
    await write(root, ".git/hooks/added.ts");

    expect(await stamp(root)).toBe(before);
    // Only the root and src count toward the limit.
    expect(await stamp(root, { maxDirectories: 2 })).toBe(before);
  });

  it("changes when a .gitignore is rewritten in place", async () => {
    const root = await tree(["src/a.ts"]);
    await write(root, ".gitignore", "a\n");
    const before = await stamp(root);

    await write(root, ".gitignore", "a\nbb\n");

    expect(await stamp(root)).not.toBe(before);
  });

  it("returns null when the tree has more directories than the limit", async () => {
    const root = await tree(["one/a.ts", "two/b.ts", "three/deep/c.ts"]);

    // The root, one, two, three, and three/deep are five directories.
    expect(await stamp(root, { maxDirectories: 5 })).not.toBeNull();
    expect(await stamp(root, { maxDirectories: 4 })).toBeNull();
    expect(await stamp(root, { maxDirectories: 1 })).toBeNull();
  });

  it("returns null when the root cannot be read", async () => {
    const root = await tree([]);

    expect(await stamp(join(root, "missing"))).toBeNull();
  });
});
