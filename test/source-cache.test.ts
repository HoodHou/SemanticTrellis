import { createHash } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearSourceCache,
  DEFAULT_SOURCE_CACHE_CHARACTERS,
  readVerifiedSource,
  rememberVerifiedSource,
  setSourceCacheLimit,
  sourceCacheUsage,
  SourceHashMismatchError,
} from "../src/infrastructure/source-cache.js";

const temporaryRoots: string[] = [];
const FIXED_TIME = new Date(1_700_000_000_000);

function hashOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// A fixed modification time lets a test replace content without changing the
// stat signature, which distinguishes a cached read from a verified reread.
async function writeSource(root: string, name: string, text: string): Promise<void> {
  const path = join(root, name);
  await writeFile(path, text, "utf8");
  await utimes(path, FIXED_TIME, FIXED_TIME);
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-source-cache-"));
  temporaryRoots.push(root);
  await writeSource(root, "a.txt", "aaaaaa");
  await writeSource(root, "b.txt", "bbbbbb");
  await writeSource(root, "c.txt", "cccccc");
  return root;
}

afterEach(async () => {
  clearSourceCache();
  setSourceCacheLimit(DEFAULT_SOURCE_CACHE_CHARACTERS);
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("verified source cache", () => {
  it("evicts the least recently used source once the budget is exceeded", async () => {
    const root = await fixture();
    setSourceCacheLimit(12);

    await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"));
    await readVerifiedSource(root, "b.txt", hashOf("bbbbbb"));
    expect(sourceCacheUsage()).toMatchObject({ entries: 2, characters: 12, maxCharacters: 12 });

    // Reading a again makes b the least recently used entry.
    await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"));
    await readVerifiedSource(root, "c.txt", hashOf("cccccc"));
    expect(sourceCacheUsage()).toMatchObject({ entries: 2, characters: 12 });

    await writeSource(root, "a.txt", "AAAAAA");
    await writeSource(root, "b.txt", "BBBBBB");
    expect(await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"))).toBe("aaaaaa");
    await expect(readVerifiedSource(root, "b.txt", hashOf("bbbbbb")))
      .rejects.toBeInstanceOf(SourceHashMismatchError);
  });

  it("shrinks immediately when the budget is lowered", async () => {
    const root = await fixture();
    await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"));
    await readVerifiedSource(root, "b.txt", hashOf("bbbbbb"));
    rememberVerifiedSource(root, "c.txt", hashOf("cccccc"), 6, FIXED_TIME.getTime(), "cccccc");
    expect(sourceCacheUsage()).toMatchObject({ entries: 3, characters: 18 });

    setSourceCacheLimit(6);

    expect(sourceCacheUsage()).toMatchObject({ entries: 1, characters: 6 });
  });

  it("returns but does not retain a source larger than the budget", async () => {
    const root = await fixture();
    setSourceCacheLimit(3);

    expect(await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"))).toBe("aaaaaa");
    expect(sourceCacheUsage()).toMatchObject({ entries: 0, characters: 0 });
  });

  it("keeps the cache through a sweep that is larger than the budget", async () => {
    const root = await fixture();
    setSourceCacheLimit(12);
    const sweep = async (): Promise<void> => {
      for (const [name, text] of [["a.txt", "aaaaaa"], ["b.txt", "bbbbbb"], ["c.txt", "cccccc"]]) {
        await readVerifiedSource(root, name as string, hashOf(text as string), { sweep: true });
      }
    };

    // Three files of six characters against a budget of twelve: the sweep
    // fills the free room with the first two and leaves them there.
    await sweep();
    await sweep();
    expect(sourceCacheUsage()).toMatchObject({ entries: 2, characters: 12 });

    // Replacing content without changing the stat signature shows which reads
    // come from the cache: a and b still answer, c is read from disk again.
    await writeSource(root, "a.txt", "AAAAAA");
    await writeSource(root, "b.txt", "BBBBBB");
    await writeSource(root, "c.txt", "CCCCCC");
    expect(await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"), { sweep: true })).toBe("aaaaaa");
    expect(await readVerifiedSource(root, "b.txt", hashOf("bbbbbb"), { sweep: true })).toBe("bbbbbb");
    await expect(readVerifiedSource(root, "c.txt", hashOf("cccccc"), { sweep: true }))
      .rejects.toBeInstanceOf(SourceHashMismatchError);
  });

  it("does not let a sweep count as a recent use", async () => {
    const root = await fixture();
    setSourceCacheLimit(12);
    await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"));
    await readVerifiedSource(root, "b.txt", hashOf("bbbbbb"));

    // The sweep reads a, the least recently used entry, and c, which has no room.
    await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"), { sweep: true });
    await readVerifiedSource(root, "c.txt", hashOf("cccccc"), { sweep: true });
    expect(sourceCacheUsage()).toMatchObject({ entries: 2, characters: 12 });

    // An ordinary read of c still evicts a, not b.
    await readVerifiedSource(root, "c.txt", hashOf("cccccc"));
    await writeSource(root, "a.txt", "AAAAAA");
    await writeSource(root, "b.txt", "BBBBBB");
    await expect(readVerifiedSource(root, "a.txt", hashOf("aaaaaa")))
      .rejects.toBeInstanceOf(SourceHashMismatchError);
    expect(await readVerifiedSource(root, "b.txt", hashOf("bbbbbb"))).toBe("bbbbbb");
  });

  it("forgets a cached source when its file disappears", async () => {
    const root = await fixture();
    await readVerifiedSource(root, "a.txt", hashOf("aaaaaa"));
    expect(sourceCacheUsage().entries).toBe(1);

    await rm(join(root, "a.txt"));

    await expect(readVerifiedSource(root, "a.txt", hashOf("aaaaaa")))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(sourceCacheUsage()).toMatchObject({ entries: 0, characters: 0 });
  });
});
