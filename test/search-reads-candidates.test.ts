import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

const { appendFile, mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
const {
  buildStructuralIndex,
  grepStructure,
  initializeProject,
  withStructuralIndex,
} = await import("../src/application/index.js");
const { clearSourceCache } = await import("../src/infrastructure/source-cache.js");
const { createMemoryIndexReader } = await import("../src/structural/memory-index.js");

// A run of name characters longer than a word can be, with a name inside it.
const LONG_RUN = `${"a".repeat(40)}SaveScore${"b".repeat(40)}`;
// More words that hold `gen` than a search looks up.
const GENERATED_WORDS = 1_100;
const FILLERS = 8;

const FILES: Record<string, string> = {
  "src/Score.cs": [
    "namespace Game {",
    "  public class Score {",
    "    public const int Code = 40404;",
    "    public const int Mask = 0x1F;",
    "    public float Rate = 0.5f;",
    "    public void SaveScore() { }",
    "    public void OnSaveScoreDone() { this.SaveScore(); }",
    "  }",
    "}",
    "",
  ].join("\n"),
  // Holds the name only in a run that starts with a digit, and the number
  // only inside a longer number.
  "src/Other.cs": [
    "namespace Game {",
    "  public class Other {",
    '    public string Icon = "ui/2SaveScore.png";',
    "    public int Serial = 940404;",
    "    public void Idle() { }",
    "  }",
    "}",
    "",
  ].join("\n"),
  // Holds the name only inside a run too long to be a word.
  "src/Long.cs": [
    "namespace Game {",
    "  public class Long {",
    `    public string Blob = "${LONG_RUN}";`,
    "  }",
    "}",
    "",
  ].join("\n"),
  "lua/score.lua": [
    "-- savescore in lower case, and 播放视频后领取奖励",
    "local function save_score()",
    "  return 1",
    "end",
    "",
  ].join("\n"),
  "lua/plain.lua": "local ready = true\nreturn ready\n",
  "docs/notes.md": "# Notes\n\nThe host calls SaveScore when 视频 ends.\n",
  "gen/words.lua": `${Array.from(
    { length: GENERATED_WORDS },
    (_, index) => `local gen${String(index).padStart(4, "0")}x = ${index}`,
  ).join("\n")}\n`,
  ...Object.fromEntries(Array.from({ length: FILLERS }, (_, index) => [
    `src/filler/Filler${index}.cs`,
    `namespace Game { public class Filler${index} { public void Run${index}() { } } }\n`,
  ])),
};

let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-search-candidates-"));
  for (const [path, text] of Object.entries(FILES)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  await initializeProject(root);
  await buildStructuralIndex(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Search {
  pattern: string;
  fixed?: boolean;
  ignoreCase?: boolean;
}

/** What a reading of every file finds: the hits of each file that has any. */
function expected(search: Search, files: Record<string, string> = FILES): Record<string, number> {
  const source = search.fixed === false
    ? search.pattern
    : search.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hits: Record<string, number> = {};
  for (const [path, text] of Object.entries(files)) {
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      count += [...line.matchAll(new RegExp(source, search.ignoreCase === true ? "gi" : "g"))].length;
    }
    if (count > 0) hits[path] = count;
  }
  return hits;
}

/** What the search finds, and the source files it read to find it. */
async function searched(search: Search): Promise<{ hits: Record<string, number>; read: string[]; files: number }> {
  clearSourceCache();
  reads.paths.length = 0;
  const result = await grepStructure(root, search.pattern, {
    ...(search.fixed === undefined ? {} : { fixed: search.fixed }),
    ...(search.ignoreCase === undefined ? {} : { ignoreCase: search.ignoreCase }),
    limit: 5_000,
    maxHitsPerGroup: 500,
    maxHitCharacters: 400_000,
  });
  const hits: Record<string, number> = {};
  for (const group of result.groups) hits[group.path] = (hits[group.path] ?? 0) + group.totalHits;
  const read = [...new Set(reads.paths
    .map((path) => relative(root, path).replace(/\\/g, "/"))
    .filter((path) => /\.(?:cs|lua|md)$/.test(path)))].sort();
  return { hits, read, files: result.filesSearched };
}

const ALL = Object.keys(FILES).sort();

describe("a search of the source", () => {
  it("reads only the files that hold a word with the text in it, and finds what a reading of all finds", async () => {
    const found = await searched({ pattern: "SaveScore" });
    expect(found.hits).toEqual(expected({ pattern: "SaveScore" }));
    expect(Object.keys(found.hits).sort()).toEqual(["docs/notes.md", "src/Long.cs", "src/Other.cs", "src/Score.cs"]);
    // The lower-case word of the Lua file holds another text.
    expect(found.read).toEqual(["docs/notes.md", "src/Long.cs", "src/Other.cs", "src/Score.cs"]);
    // The files that were not read are answered for by the index.
    expect(found.files).toBe(ALL.length);
  });

  it("finds a text in a run that starts with a digit and in a run too long to be a word", async () => {
    const found = await searched({ pattern: "2SaveScore" });
    expect(found.hits).toEqual({ "src/Other.cs": 1 });
    // The file with the long run may hold the text; nothing else can.
    expect(found.read).toEqual(["src/Long.cs", "src/Other.cs"]);

    const inLong = await searched({ pattern: "aaaSaveScorebbb" });
    expect(inLong.hits).toEqual({ "src/Long.cs": 1 });
    expect(inLong.read).toEqual(["src/Long.cs"]);
  });

  it("finds a number as a word and inside a longer number", async () => {
    const found = await searched({ pattern: "40404" });
    expect(found.hits).toEqual({ "src/Other.cs": 1, "src/Score.cs": 1 });
    expect(found.read).toEqual(["src/Long.cs", "src/Other.cs", "src/Score.cs"]);

    const hex = await searched({ pattern: "0x1F" });
    expect(hex.hits).toEqual({ "src/Score.cs": 1 });
    const float = await searched({ pattern: " 0.5f;" });
    expect(float.hits).toEqual({ "src/Score.cs": 1 });
    // `5f` is a whole word here: only the files that hold it are read.
    expect(float.read).toEqual(["src/Score.cs"]);
  });

  it("reads the words in any letter case when the search ignores case", async () => {
    const found = await searched({ pattern: "savescore", ignoreCase: true });
    expect(found.hits).toEqual(expected({ pattern: "savescore", ignoreCase: true }));
    expect(found.read).toEqual(["docs/notes.md", "lua/score.lua", "src/Long.cs", "src/Other.cs", "src/Score.cs"]);

    const exact = await searched({ pattern: "savescore" });
    expect(exact.hits).toEqual({ "lua/score.lua": 1 });
    expect(exact.read).toEqual(["lua/score.lua", "src/Long.cs"]);

    const word = await searched({ pattern: "\\bsavescore\\b", fixed: false, ignoreCase: true });
    expect(word.hits).toEqual(expected({ pattern: "\\bsavescore\\b", fixed: false, ignoreCase: true }));
    // A whole word is in no long run, so that file is not read.
    expect(word.read).toEqual(["docs/notes.md", "lua/score.lua", "src/Score.cs"]);
  });

  it("reads only the files that hold a whole word when the pattern names one", async () => {
    const call = await searched({ pattern: ".SaveScore(" });
    expect(call.hits).toEqual({ "src/Score.cs": 1 });
    expect(call.read).toEqual(["docs/notes.md", "src/Score.cs"]);

    const word = await searched({ pattern: "\\bSaveScore\\b", fixed: false });
    expect(word.hits).toEqual(expected({ pattern: "\\bSaveScore\\b", fixed: false }));
    expect(word.read).toEqual(["docs/notes.md", "src/Score.cs"]);
  });

  it("reads the files of every alternative of a regular expression", async () => {
    for (const pattern of ["Idle|save_score", "On\\w+Done|40404", "(?:Save|save_)[Ss]core", "视频|Idle\\("]) {
      const found = await searched({ pattern, fixed: false });
      expect(found.hits, pattern).toEqual(expected({ pattern, fixed: false }));
      expect(found.read.length, pattern).toBeLessThan(ALL.length);
      for (const path of Object.keys(found.hits)) expect(found.read, pattern).toContain(path);
    }
    const both = await searched({ pattern: "Idle|save_score", fixed: false });
    expect(both.read).toEqual(["lua/score.lua", "src/Long.cs", "src/Other.cs"]);
  });

  it("reads only the files that hold two adjacent CJK characters of the text", async () => {
    const found = await searched({ pattern: "视频" });
    expect(found.hits).toEqual({ "docs/notes.md": 1, "lua/score.lua": 1 });
    expect(found.read).toEqual(["docs/notes.md", "lua/score.lua"]);

    const longer = await searched({ pattern: "领取奖励" });
    expect(longer.hits).toEqual({ "lua/score.lua": 1 });
    expect(longer.read).toEqual(["lua/score.lua"]);
  });

  it("reads every file when the pattern names no text the index can be asked for", async () => {
    for (const search of [
      { pattern: "ab" },
      { pattern: "->" },
      // One alternative that names no text is enough.
      { pattern: "Save.*|[0-9]{5}", fixed: false },
      { pattern: "[Ss]", fixed: false },
    ]) {
      const found = await searched(search);
      expect(found.hits, search.pattern).toEqual(expected(search));
      expect(found.read, search.pattern).toEqual(ALL);
    }
  });

  it("reads every file when too many words hold the text", async () => {
    const found = await searched({ pattern: "gen" });
    expect(found.hits).toEqual(expected({ pattern: "gen" }));
    expect(found.read).toEqual(ALL);

    // One of those words as a whole word: only its file is read.
    const one = await searched({ pattern: " gen0007x " });
    expect(one.hits).toEqual({ "gen/words.lua": 1 });
    expect(one.read).toEqual(["gen/words.lua"]);
    // At the start of the text it may be the end of a longer word.
    const end = await searched({ pattern: "gen0007x " });
    expect(end.hits).toEqual({ "gen/words.lua": 1 });
    expect(end.read).toEqual(["gen/words.lua", "src/Long.cs"]);
  });

  it("finds nothing without reading a file when no word holds the text", async () => {
    const found = await searched({ pattern: "\\bNoSuchWordAnywhere\\b", fixed: false });
    expect(found.hits).toEqual({});
    expect(found.read).toEqual([]);
    expect(found.files).toBe(ALL.length);
    // A part that no word holds can still be in a long run.
    const part = await searched({ pattern: "NoSuchWordAnywhere" });
    expect(part.hits).toEqual({});
    expect(part.read).toEqual(["src/Long.cs"]);
  });

  it("is told by the index which words hold a text", async () => {
    await withStructuralIndex(root, { repairStale: false }, (reader) => {
      expect(reader.sourceWordsHolding("aveSco", 100)?.sort())
        .toEqual(["2SaveScore", "OnSaveScoreDone", "SaveScore", "savescore"]);
      expect(reader.sourceWordsHolding("40404", 100)?.sort()).toEqual(["40404", "940404"]);
      expect(reader.sourceWordsHolding("NoSuchWord", 100)).toEqual([]);
      // Too short for the index, and too many words to list.
      expect(reader.sourceWordsHolding("ic", 100)).toBeNull();
      expect(reader.sourceWordsHolding("gen", 100)).toBeNull();
      expect(reader.sourceWordsHolding("gen", GENERATED_WORDS + 10)).toHaveLength(GENERATED_WORDS);
      // A run too long to be a word is in no vocabulary.
      expect(reader.sourceWordsHolding("aaaSaveScorebbb", 100)).toEqual([]);
    });
    const memory = createMemoryIndexReader((await buildStructuralIndex(root)).index);
    expect(memory.sourceWordsHolding("aveSco", 100)).toBeNull();
  });

  it("finds a word that a file gained after the index was built", async () => {
    await appendFile(join(root, "lua", "plain.lua"), "local FreshlyAddedName = 2\n", "utf8");
    try {
      const found = await searched({ pattern: "FreshlyAdded" });
      expect(found.hits).toEqual({ "lua/plain.lua": 1 });
      expect(found.read).toContain("lua/plain.lua");
      expect(found.read).not.toContain("src/Score.cs");
    } finally {
      await writeFile(join(root, "lua", "plain.lua"), FILES["lua/plain.lua"] ?? "", "utf8");
    }
  });
});
