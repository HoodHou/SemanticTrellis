import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Records the source files that are read, which is what a search of the text costs.
const reads = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = ((...parameters: Parameters<typeof original.readFile>) => {
    reads.paths.push(String(parameters[0]));
    return original.readFile(...parameters);
  }) as typeof original.readFile;
  return { ...original, readFile };
});

const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
const {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
  withStructuralIndex,
} = await import("../src/application/index.js");
const { clearSourceCache } = await import("../src/infrastructure/source-cache.js");
const { createMemoryIndexReader } = await import("../src/structural/memory-index.js");
const {
  MAX_SOURCE_WORD_CHARACTERS,
  SOURCE_LONG_RUN_TERM,
  isSourceWord,
  sourceWordsOf,
} = await import("../src/structural/source-evidence.js");

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-words-"));
  temporaryRoots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  await initializeProject(root);
  await buildStructuralIndex(root);
  return root;
}

const LONG = `Handle${"Very".repeat(16)}LongName`;

describe("the words of a text", () => {
  it("are its longest runs of letters, digits, and underscores", () => {
    expect(sourceWordsOf("local view = HintView:New(_id2, x)\n").sort())
      .toEqual(["HintView", "New", "_id2", "local", "view", "x"]);
    // A run is cut by any other character, also by a letter outside ASCII.
    expect(sourceWordsOf("naïve_Run 开始Start结束 a-b").sort())
      .toEqual(["Start", "a", "b", "na", "ve_Run"]);
    expect(sourceWordsOf("")).toEqual([]);
    expect(sourceWordsOf("Run Run\tRun")).toEqual(["Run"]);
  });

  it("are numbers and runs that start with a digit as much as names", () => {
    // A search for `40404` or for `0xFF` is a search for a word too.
    expect(sourceWordsOf("2x + 0xFF + x2 = 40404; rate = 0.5f").sort())
      .toEqual(["0", "0xFF", "2x", "40404", "5f", "rate", "x2"]);
  });

  it("stand for a run too long to be a word with one term that says so", () => {
    expect(LONG.length).toBeGreaterThan(MAX_SOURCE_WORD_CHARACTERS);
    expect(sourceWordsOf(`${LONG} short ${"a".repeat(MAX_SOURCE_WORD_CHARACTERS)}`).sort())
      .toEqual([SOURCE_LONG_RUN_TERM, "a".repeat(MAX_SOURCE_WORD_CHARACTERS), "short"].sort());
    expect(sourceWordsOf(`${LONG} ${LONG}x`)).toEqual([SOURCE_LONG_RUN_TERM]);
    // The term is no word, so no text can hold it as one.
    expect(isSourceWord(SOURCE_LONG_RUN_TERM)).toBe(false);
    expect(sourceWordsOf("short")).not.toContain(SOURCE_LONG_RUN_TERM);
  });

  it("are what an index of them can be asked for", () => {
    expect(isSourceWord("OnEnable")).toBe(true);
    expect(isSourceWord("_private2")).toBe(true);
    expect(isSourceWord("a".repeat(MAX_SOURCE_WORD_CHARACTERS))).toBe(true);
    expect(isSourceWord(LONG)).toBe(false);
    expect(isSourceWord("2fast")).toBe(true);
    expect(isSourceWord("40404")).toBe(true);
    expect(isSourceWord("with space")).toBe(false);
    expect(isSourceWord("Owner.Name")).toBe(false);
    expect(isSourceWord("")).toBe(false);
  });
});

const FILES: Record<string, string> = {
  "src/Entry.cs": [
    "namespace Game {",
    "  public class Entry {",
    "    public void BootGame() { }",
    `    public void ${LONG}() { }`,
    "  }",
    "}",
    "",
  ].join("\n"),
  // Names the method in a string, as a reflection call does.
  "src/Launcher.cs": [
    "namespace Game {",
    "  public class Launcher {",
    '    public void Go(object host) { host.SendMessage("BootGame"); }',
    `    public void Long(object host) { host.SendMessage("${LONG}"); }`,
    "  }",
    "}",
    "",
  ].join("\n"),
  // Holds the name only inside longer words.
  "src/Longer.cs": [
    "namespace Game {",
    "  public class Longer {",
    "    public void BootGameLater() { }",
    "    public int PreBootGame;",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/Other.cs": "namespace Game { public class Other { public void Idle() { } } }\n",
  "lua/boot.lua": "-- BootGame is called by the host when the scene is ready.\nlocal ready = true\n",
  "docs/notes.md": "# Notes\n\nNothing about the entry point here.\n",
};

/** The source files a trace read, by repository-relative path. */
async function readBy(root: string, id: string): Promise<{ read: string[]; mentioned: string[] }> {
  clearSourceCache();
  reads.paths.length = 0;
  const result = await traceProjectStructure(root, id, "incoming", 1);
  const read = [...new Set(reads.paths
    .map((path) => relative(root, path).replace(/\\/g, "/"))
    .filter((path) => /\.(?:cs|lua|md)$/.test(path)))].sort();
  const mentioned = (result.mentions?.groups ?? []).map((group) => group.path).sort();
  return { read, mentioned };
}

describe("a search for the lines that name a symbol", () => {
  it("reads only the files whose indexed text holds the name as a word", async () => {
    const root = await project(FILES);

    const found = await readBy(root, "src/Entry.cs#method:Game.Entry.BootGame");
    expect(found.mentioned).toEqual(["lua/boot.lua", "src/Launcher.cs"]);
    // The file of the method holds the name too. A longer word is another name.
    expect(found.read).toEqual(["lua/boot.lua", "src/Entry.cs", "src/Launcher.cs"]);
  });

  it("reads every file for a name too long to be stored, and still finds it", async () => {
    const root = await project(FILES);

    const found = await readBy(root, `src/Entry.cs#method:Game.Entry.${LONG}`);
    expect(found.mentioned).toEqual(["src/Launcher.cs"]);
    expect(found.read).toEqual(Object.keys(FILES).sort());
  });

  it("is told by the index which files hold a word, and by a reader in memory that any may", async () => {
    const root = await project(FILES);
    const paths = (reader: { sourceTermFilePage: (terms: string[], after: null, limit: number) => Array<{ path: string }> }, word: string): string[] =>
      reader.sourceTermFilePage([word], null, 100).map((file) => file.path);

    await withStructuralIndex(root, { repairStale: false }, (reader) => {
      expect(paths(reader, "BootGame")).toEqual(["lua/boot.lua", "src/Entry.cs", "src/Launcher.cs"]);
      expect(paths(reader, "BootGameLater")).toEqual(["src/Longer.cs"]);
      // The letter case is part of the word.
      expect(paths(reader, "bootgame")).toEqual([]);
      expect(paths(reader, "Boot")).toEqual([]);
    });

    const memory = createMemoryIndexReader((await buildStructuralIndex(root)).index);
    expect(paths(memory, "BootGame")).toEqual(Object.keys(FILES).sort());
  });
});
