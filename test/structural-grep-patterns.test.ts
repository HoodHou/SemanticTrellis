import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grepStructure, initializeProject } from "../src/application/index.js";

const execFileAsync = promisify(execFile);

const FILES: Record<string, string> = {
  "src/alpha.ts": [
    "export function alpha(value: number): number {",
    "  const total   = value + 10;",
    "  if (total > 1) return 1;",
    "  return total; // the end",
    "}",
    "",
    "export const foo = alpha(2);",
    "",
  ].join("\n"),
  // Windows line endings: a line ends before the carriage return.
  "src/beta.ts": [
    "export function beta(): string {",
    "  const value\t= \"bar\";",
    "  return value + \"x\";",
    "}",
    "",
    "",
    "export const xend = beta();",
    "const tail = 3; // trailing end",
    "",
  ].join("\r\n"),
  "src/gamma.ts": [
    "export const gamma = [1, 22, 333];",
    "// no value here, only foo and BAR",
    "export function last(): number { return 2; }",
  ].join("\n"),
};

// Patterns that can be tested against the whole text, and patterns that have
// to be tried line by line because they can match or look across a line break.
const PATTERNS: Array<[string, boolean]> = [
  ["^export", false],
  ["\\);$", false],
  ["foo|bar", false],
  ["foo|bar", true],
  ["\\bvalue\\b", false],
  ["\\d+", false],
  ["x$", false],
  ["^$", false],
  ["end$", false],
  ["value\\s+=", false],
  ["[^a-z]end$", false],
  ["return (?!1)", false],
  ["end(?!\\s)", false],
  ["(?<=const )\\w+", false],
  ["nothing-matches-this", false],
];

interface Hit {
  path: string;
  line: number;
  column: number;
  length: number;
}

function expectedHits(pattern: string, ignoreCase: boolean): Hit[] {
  const hits: Hit[] = [];
  for (const path of Object.keys(FILES).sort()) {
    const lines = (FILES[path] ?? "").split(/\r?\n/);
    lines.forEach((text, index) => {
      const expression = new RegExp(pattern, ignoreCase ? "gi" : "g");
      let match: RegExpExecArray | null;
      while ((match = expression.exec(text)) !== null) {
        hits.push({ path, line: index + 1, column: match.index + 1, length: match[0].length });
        if (match[0] === "") expression.lastIndex += 1;
      }
    });
  }
  return hits;
}

const key = (hit: Hit): string => `${hit.path}:${hit.line}:${hit.column}:${hit.length}`;

let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-grep-patterns-"));
  await mkdir(join(root, "src"));
  await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  for (const [path, content] of Object.entries(FILES)) {
    await writeFile(join(root, ...path.split("/")), content, "utf8");
  }
  await initializeProject(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("regular-expression grep", () => {
  it("reports the lines present in budgeted CRLF excerpts for a body and for a hit", async () => {
    const first = "export function beta(): string {";
    const budget = first.length + 5;
    const expected = { startLine: 1, endLine: 2, text: first + "\n  co", truncated: true };
    const body = await grepStructure(root, "function beta", {
      fixed: true, includeBody: true, maxSourceCharacters: budget,
    });
    expect(body.groups[0]?.sourceContext).toEqual(expected);
    const hit = await grepStructure(root, "function beta", {
      fixed: true, contextLines: 3, maxSourceCharacters: budget,
    });
    expect(hit.groups[0]?.hits[0]?.context).toEqual(expected);
  });

  it.each(PATTERNS)("finds exactly the per-line matches of %s (ignore case: %s)", async (pattern, ignoreCase) => {
    const result = await grepStructure(root, pattern, {
      fixed: false,
      ignoreCase,
      limit: 5_000,
      maxHitsPerGroup: 500,
    });

    const expected = expectedHits(pattern, ignoreCase);
    const actual: Hit[] = result.groups.flatMap((group) =>
      group.hits.map((hit) => ({
        path: group.path,
        line: hit.line,
        column: hit.column,
        length: hit.matchLength,
      })));

    expect(result.filesSearched).toBe(3);
    expect(result.totalHits).toBe(expected.length);
    expect(actual.map(key).sort()).toEqual(expected.map(key).sort());
  });

  it("keeps finding literal text exactly", async () => {
    const result = await grepStructure(root, "value +", { fixed: true });
    expect(result.totalHits).toBe(2);
  });
});
