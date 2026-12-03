import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildStructuralIndex, initializeProject } from "../src/application/index.js";
import { projectLayout } from "../src/infrastructure/layout.js";
import { openSqliteDatabase } from "../src/infrastructure/sqlite.js";
import { INDEX_FINGERPRINT, RESOLVER_VERSION } from "../src/structural/freshness.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-resolver-version-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "helper.ts"), "export function helper(): number { return 1; }\n", "utf8");
  await writeFile(
    join(root, "src", "caller.ts"),
    'import { helper } from "./helper.js";\nexport function caller(): number { return helper(); }\n',
    "utf8",
  );
  await initializeProject(root);
  return root;
}

/** Runs statements against the index file of a repository, as an older release would have left it. */
function rewrite(root: string, statements: string[]): void {
  const database = openSqliteDatabase(projectLayout(root).structuralIndexFile);
  try {
    for (const statement of statements) database.exec(statement);
  } finally {
    database.close();
  }
}

/** How many references of the index have a target. */
function resolvedReferences(root: string): number {
  const database = openSqliteDatabase(projectLayout(root).structuralIndexFile);
  try {
    const row = database.prepare("SELECT count(*) AS total FROM refs WHERE target_key IS NOT NULL").get();
    return Number((row as { total: number }).total);
  } finally {
    database.close();
  }
}

describe("version of the rules of resolution", () => {
  it("is part of what an index was built with", () => {
    expect(INDEX_FINGERPRINT.split("\n").at(-1)).toBe(`resolver:${RESOLVER_VERSION}`);
  });

  it("resolves every file again, without parsing any, when the index was resolved by other rules", async () => {
    const root = await repository();
    const built = await buildStructuralIndex(root);
    expect(built.metrics.parsedFiles).toBe(2);
    const edges = resolvedReferences(root);
    expect(edges).toBeGreaterThan(0);

    // Targets as other rules would have left them: none.
    rewrite(root, ["UPDATE refs SET target_key = NULL"]);
    // With the same rules nothing says that the targets are out of date.
    const same = await buildStructuralIndex(root);
    expect(same.metrics).toMatchObject({ parsedFiles: 0, resolvedFiles: 0 });
    expect(resolvedReferences(root)).toBe(0);

    // The same index, stored by a release with earlier rules.
    const earlier = JSON.stringify(INDEX_FINGERPRINT.replace(/resolver:\d+$/, "resolver:1"));
    rewrite(root, [
      `UPDATE meta SET value = '${earlier.replace(/'/g, "''")}' WHERE key = 'extractor_fingerprint'`,
    ]);
    const upgraded = await buildStructuralIndex(root);
    expect(upgraded.metrics).toMatchObject({ parsedFiles: 0, reusedFiles: 2, resolvedFiles: 2 });
    expect(resolvedReferences(root)).toBe(edges);

    // It is stored with the current rules afterwards and left alone.
    const again = await buildStructuralIndex(root);
    expect(again.metrics).toMatchObject({ parsedFiles: 0, resolvedFiles: 0 });
    expect(resolvedReferences(root)).toBe(edges);
  });
});
