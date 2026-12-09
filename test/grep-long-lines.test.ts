import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grepStructure, initializeProject } from "../src/application/index.js";
import { HIT_TEXT_CHARACTERS } from "../src/application/structural-grep.js";
import { runCli } from "../src/cli/index.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

const filler = (count: number, prefix: string): string =>
  Array.from({ length: count }, (_, index) => `"${prefix}${index}"`).join(", ");

// One line of generated source, as a bundler or an exporter writes it: the
// match is deep inside it.
const MIDDLE = `export const table = [${filler(300, "a")}, "needle", ${filler(300, "b")}];`;
// The same with a match at each end and one in the middle.
const ENDS = `  export const needleFirst = [${filler(200, "c")}, "needle", ${filler(200, "d")}, "needleLast"];  `;

const FILES: Record<string, string> = {
  "gen/middle.js": `${MIDDLE}\n`,
  "gen/ends.js": `${ENDS}\n`,
  "src/short.ts": [
    "export function near(): string {",
    '  const first = "needle";',
    '  const second = "needle";',
    '  return first + second + "needle";',
    "}",
    "",
    "export function far(): string {",
    '  return "needle";',
    "}",
    "",
  ].join("\n"),
};

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-grep-lines-"));
  for (const [path, text] of Object.entries(FILES)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  await initializeProject(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("a hit on a line that is longer than a hit carries", () => {
  it("carries the part of the line around the match", async () => {
    expect(MIDDLE.length).toBeGreaterThan(4_000);
    const result = await grepStructure(root, "needle");
    const hits = (path: string) => result.groups.filter((group) => group.path === path).flatMap((group) => group.hits);

    const [middle] = hits("gen/middle.js");
    expect(middle?.text).toHaveLength(HIT_TEXT_CHARACTERS);
    expect(middle?.truncated).toBe(true);
    // The column is that of the line, and the match is in the middle of the text.
    expect(middle?.column).toBe(MIDDLE.indexOf("needle") + 1);
    expect(MIDDLE).toContain(middle?.text);
    expect(middle?.text.indexOf("needle")).toBe((HIT_TEXT_CHARACTERS - "needle".length) / 2);

    // Every match of one line is a hit with its own part of the line.
    const trimmed = ENDS.trim();
    const ends = hits("gen/ends.js");
    expect(ends.map((hit) => hit.column)).toEqual(
      [...ENDS.matchAll(/needle/g)].map((match) => match.index + 1),
    );
    expect(ends.every((hit) => hit.truncated === true && hit.text.length === HIT_TEXT_CHARACTERS)).toBe(true);
    // A match near an end of the line is shown with that end.
    expect(ends[0]?.text).toBe(trimmed.slice(0, HIT_TEXT_CHARACTERS));
    expect(ends[2]?.text).toBe(trimmed.slice(-HIT_TEXT_CHARACTERS));
    expect(ends[1]?.text).toContain('"needle"');

    // A line that fits is whole, as before.
    const short = hits("src/short.ts");
    expect(short.map((hit) => hit.text)).toEqual([
      'const first = "needle";',
      'const second = "needle";',
      'return first + second + "needle";',
      'return "needle";',
    ]);
    expect(short.every((hit) => hit.truncated === undefined)).toBe(true);

    // The whole result is a few lines, where it was every long line once for each match.
    const listed = result.groups.flatMap((group) => group.hits).reduce((sum, hit) => sum + hit.text.length, 0);
    expect(listed).toBeLessThan(5 * HIT_TEXT_CHARACTERS);
  });

  it("says so in the compact view and in the output of the CLI", async () => {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-grep-lines-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({
        name: "semantic_trellis_grep",
        arguments: { pattern: "needle", pathPrefix: "gen/middle.js" },
      });
      expect(result.isError).not.toBe(true);
      const first = (result.content as Array<{ type: string; text?: string }>)[0];
      const compact = JSON.parse(first?.text ?? "") as {
        groups: Array<{ hits: Array<{ line: number; text: string; truncated?: true }> }>;
      };
      expect(compact.groups[0]?.hits).toEqual([{
        line: 1,
        text: MIDDLE.slice(
          MIDDLE.indexOf("needle") - (HIT_TEXT_CHARACTERS - 6) / 2,
          MIDDLE.indexOf("needle") + (HIT_TEXT_CHARACTERS + 6) / 2,
        ),
        truncated: true,
      }]);
      expect((first?.text ?? "").length).toBeLessThan(1_000);

      const whole = await client.callTool({
        name: "semantic_trellis_grep",
        arguments: { pattern: "needle", pathPrefix: "src" },
      });
      expect((whole.content as Array<{ text?: string }>)[0]?.text).not.toContain("truncated\":true");
    } finally {
      await client.close();
    }

    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
    expect(await runCli(["grep", "needle", root, "--in", "gen/middle.js"], io)).toBe(0);
    const printed = lines.find((line) => line.startsWith("  L1:"));
    expect(printed).toMatch(new RegExp(`^  L1:C${MIDDLE.indexOf("needle") + 1} ….*"needle".*…$`));
    expect(printed?.length).toBeLessThan(HIT_TEXT_CHARACTERS + 20);
  });
});

describe("the budget for what a grep result lists", () => {
  it("lists the best groups until it is spent and counts the rest", async () => {
    const all = await grepStructure(root, "needle", { pathPrefix: "src" });
    expect(all.groups.map((group) => [group.symbolName, group.hits.length])).toEqual([["near", 3], ["far", 1]]);
    expect(all.truncatedHits).toBe(0);

    const near = all.groups[0];
    const cost = (near?.symbolId.length ?? 0) + (near?.hits.reduce((sum, hit) => sum + hit.text.length, 0) ?? 0);

    // Room for the first group and not for the id of the second.
    const one = await grepStructure(root, "needle", { pathPrefix: "src", maxHitCharacters: cost });
    expect(one.groups.map((group) => [group.symbolName, group.hits.length])).toEqual([["near", 3]]);
    expect(one.totalHits).toBe(4);
    expect(one.totalGroups).toBe(2);
    expect(one.truncatedHits).toBe(1);

    // Room for the id and two lines of the first group.
    const part = await grepStructure(root, "needle", { pathPrefix: "src", maxHitCharacters: cost - 1 });
    expect(part.groups.map((group) => [group.symbolName, group.hits.length])).toEqual([["near", 2]]);
    expect(part.groups[0]?.truncatedHits).toBe(1);
    expect(part.truncatedHits).toBe(2);

    // A match is never answered with nothing.
    const none = await grepStructure(root, "needle", { pathPrefix: "src", maxHitCharacters: 0 });
    expect(none.groups.map((group) => [group.symbolName, group.hits.length])).toEqual([["near", 1]]);
    expect(none.truncatedHits).toBe(3);
  });

  it("is taken by the tool and by the CLI", async () => {
    const server = createSemanticTrellisMcpServer(root);
    const client = new Client({ name: "semantic-trellis-grep-budget-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({
        name: "semantic_trellis_grep",
        arguments: { pattern: "needle", pathPrefix: "src", maxHitCharacters: 0 },
      });
      const compact = JSON.parse((result.content as Array<{ text?: string }>)[0]?.text ?? "") as {
        totalHits: number;
        truncatedHits: number;
        groups: Array<{ hits: unknown[]; totalHits?: number; truncatedHits?: number }>;
      };
      expect(compact.totalHits).toBe(4);
      expect(compact.truncatedHits).toBe(3);
      expect(compact.groups).toHaveLength(1);
      expect(compact.groups[0]).toMatchObject({ totalHits: 3, truncatedHits: 2 });
    } finally {
      await client.close();
    }

    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
    expect(await runCli(["grep", "needle", root, "--in", "src", "--max-hit-characters", "0"], io)).toBe(0);
    expect(lines.filter((line) => line.startsWith("  L"))).toHaveLength(1);
  });
});
