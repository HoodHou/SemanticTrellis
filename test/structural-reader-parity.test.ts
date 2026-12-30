import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  initializeProject,
  withStructuralIndex,
} from "../src/application/index.js";
import { collectSourceEvidence } from "../src/application/source-evidence.js";
import { reviewStructureFromIndex } from "../src/domain/review.js";
import type { StructuralIndex, StructuralReferenceKind, TraceDirection } from "../src/domain/structural.js";
import type { ReferenceTarget, StructuralIndexReader } from "../src/ports/structural-index.js";
import { createMemoryIndexReader } from "../src/structural/memory-index.js";
import {
  followStructuralChain,
  resolveSymbolQuery,
  searchStructuralSymbols,
  selectCalleeCruxSymbols,
  suggestStructuralSymbols,
  symbolsForFile,
  traceStructuralGraph,
  traceStructuralSymbols,
} from "../src/structural/queries.js";
import { collectReviewStructure } from "../src/structural/review-structure.js";

const execFileAsync = promisify(execFile);

const FILES: Record<string, string> = {
  "src/domain/order.ts": [
    "export interface Order { id: string; total: number }",
    "export class OrderBook {",
    "  private readonly orders: Order[] = [];",
    "  add(order: Order): void { this.orders.push(order); }",
    "  total(): number { return sumTotals(this.orders); }",
    "}",
    "export function sumTotals(orders: Order[]): number {",
    "  return orders.reduce((total, order) => total + order.total, 0);",
    "}",
    "",
  ].join("\n"),
  "src/domain/pricing.ts": [
    'import { sumTotals, type Order } from "./order.js";',
    "export function applyDiscount(orders: Order[], rate: number): number {",
    "  return sumTotals(orders) * (1 - rate);",
    "}",
    "export function validateRate(rate: number): boolean {",
    "  return rate >= 0 && rate <= 1;",
    "}",
    "",
  ].join("\n"),
  "src/application/checkout.ts": [
    'import { OrderBook } from "../domain/order.js";',
    'import { applyDiscount, validateRate } from "../domain/pricing.js";',
    'import { saveReceipt } from "../infrastructure/receipts.js";',
    "export function checkout(book: OrderBook, rate: number): number {",
    '  if (!validateRate(rate)) throw new Error("docs/pricing.md");',
    "  const total = applyDiscount([], rate) + book.total();",
    "  saveReceipt(total);",
    "  return total;",
    "}",
    "export function checkoutAll(books: OrderBook[], rate: number): number {",
    "  return books.reduce((total, book) => total + checkout(book, rate), 0);",
    "}",
    "",
  ].join("\n"),
  "src/infrastructure/receipts.ts": [
    "export function saveReceipt(total: number): void {",
    "  void total;",
    "}",
    "export function loadReceipts(): number[] {",
    "  return [];",
    "}",
    "",
  ].join("\n"),
  "src/domain/refund.ts": [
    "/** \u8ba1\u7b97\u9000\u6b3e\u91d1\u989d\u5e76\u6821\u9a8c\u8ba2\u5355\u72b6\u6001\u3002 */",
    "export function computeRefund(total: number): number {",
    "  // \u9000\u6b3e\u91d1\u989d\u4e0d\u80fd\u8d85\u8fc7\u8ba2\u5355\u603b\u989d",
    "  return Math.max(0, total);",
    "}",
    "",
    "/** \u53d1\u9001\u9000\u6b3e\u901a\u77e5\u3002 */",
    "export function notifyRefund(): void {}",
    "",
  ].join("\n"),
  "test/checkout.test.ts": [
    'import { checkout } from "../src/application/checkout.js";',
    'import { OrderBook } from "../src/domain/order.js";',
    "export function verifyCheckout(): number {",
    "  return checkout(new OrderBook(), 0);",
    "}",
    "",
  ].join("\n"),
  "docs/pricing.md": [
    "# Pricing",
    "",
    "## Discount rules",
    "",
    "See [orders](../src/domain/order.ts).",
    "",
  ].join("\n"),
  "design/shop_item.goods.csv": "id,name,price_id\n1,Apple,10\n2,Pear,11\n3,Plum,10\n",
  "design/shop_item.boxes.csv": "id,name\n1,Apple box\n2,Crate\n",
  "design/Price.csv": "id,name\n10,cheap\n11,dear\n",
  "lua/shop.lua": [
    "local M = {}",
    "function M.Buy(id)",
    '  local item, price = ConfigMgr.Get("ShopItem", id), ConfigMgr.Get("price")',
    '  SendProto("CS_BUY", id)',
    '  return ConfigMgr.Get("shop_item")',
    "end",
    'RegisterProto("SC_BUY", M.Buy)',
    "return M",
    "",
  ].join("\n"),
};

const SEARCHES = [
  "checkout",
  "sum totals",
  "apply discount rate",
  "orders",
  "OrderBook.total",
  "receipt",
  "verify checkout",
  "test",
  "pricing",
  "zzz-nothing-matches",
  "a",
  "+",
  "validate rates and discounts for every order book total",
  // More distinct terms than one statement carries inline.
  `${Array.from({ length: 70 }, (_, index) => `word${index}`).join(" ")} checkout total`,
];

let root: string;
let index: StructuralIndex;
let memory: StructuralIndexReader;

function withStore<T>(read: (reader: StructuralIndexReader) => T): Promise<T> {
  return withStructuralIndex(root, { repairStale: false }, (reader) => read(reader));
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-parity-"));
  for (const [path, content] of Object.entries(FILES)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  await initializeProject(root);
  index = (await buildStructuralIndex(root)).index;
  memory = createMemoryIndexReader(index);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("structural readers", () => {
  it("builds an index with cross-file and cross-layer edges", () => {
    expect(Object.keys(index.contributions).sort()).toEqual(Object.keys(FILES).sort());
    expect(index.edges.some((edge) => edge.kind === "call")).toBe(true);
    expect(index.edges.some((edge) => edge.kind === "import")).toBe(true);
    expect(index.edges.some((edge) => edge.kind === "references")).toBe(true);
  });

  it("returns the same search hits from memory and from the database", async () => {
    const curated = new Map([["src/domain/order.ts", ["orders-node"]]]);
    await withStore((reader) => {
      for (const query of SEARCHES) {
        for (const limit of [1, 3, 20, 200]) {
          for (const prefix of [null, "src", "src/domain", "test", "src/domain/order.ts"]) {
            expect(
              searchStructuralSymbols(reader, query, limit, curated, prefix),
              `${query} | ${limit} | ${prefix}`,
            ).toEqual(searchStructuralSymbols(memory, query, limit, curated, prefix));
          }
        }
      }
    });
  });

  it("fills the hit list with callables and types when nothing matches", async () => {
    const hits = await withStore((reader) =>
      searchStructuralSymbols(reader, "zzz-nothing-matches", 200),
    );
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.matchedFields.length === 0)).toBe(true);
    expect(new Set(hits.map((hit) => hit.score))).toEqual(new Set([8, 4, 2]));
    expect(hits).toEqual(searchStructuralSymbols(index, "zzz-nothing-matches", 200));
  });

  it("returns the same traces, suggestions, and symbol lookups", async () => {
    const directions: TraceDirection[] = ["incoming", "outgoing", "both"];
    const queries = [
      "sumTotals",
      "checkout",
      "OrderBook.total",
      "src/domain/order.ts#function:sumTotals",
      "Pricing",
      "total",
      "sumTotal",
      "nothing here",
      "",
    ];
    await withStore((reader) => {
      for (const query of queries) {
        expect(resolveSymbolQuery(reader, query), query)
          .toEqual(resolveSymbolQuery(memory, query));
        expect(suggestStructuralSymbols(reader, query, 5), query)
          .toEqual(suggestStructuralSymbols(memory, query, 5));
        for (const direction of directions) {
          for (const depth of [0, 1, 3]) {
            expect(
              traceStructuralGraph(reader, query, direction, depth),
              `${query} | ${direction} | ${depth}`,
            ).toEqual(traceStructuralGraph(memory, query, direction, depth));
          }
          for (const room of [1, 30]) {
            expect(
              followStructuralChain(reader, query, direction, room, 2),
              `${query} | ${direction} | followed ${room}`,
            ).toEqual(followStructuralChain(memory, query, direction, room, 2));
          }
          // A walk from given symbols, as a trace that starts from a text makes.
          const given = [...resolveSymbolQuery(memory, "checkout"), ...resolveSymbolQuery(memory, "sumTotals")]
            .map((symbol) => symbol.id);
          expect(
            traceStructuralSymbols(reader, query, [...given, "absent"], direction, 1),
            `${query} | ${direction} | given`,
          ).toEqual(traceStructuralSymbols(memory, query, [...given, "absent"], direction, 1));
        }
      }
    });
  });

  it("resolves grouped trace names in the same order with either reader", async () => {
    const request = {
      query: "checkout",
      also: ["missing", "OrderBook:total", "sumTotals", "src/domain/order.ts#function:sumTotals"],
      limit: 6,
    };
    await withStore((reader) => {
      for (const direction of ["incoming", "outgoing", "both"] as const) {
        expect(traceStructuralGraph(reader, request, direction, 2))
          .toEqual(traceStructuralGraph(memory, request, direction, 2));
      }
    });
  });

  it("returns the same callee cruxes and file symbols", async () => {
    await withStore((reader) => {
      for (const query of ["checkout", "apply discount", "verify checkout"]) {
        const hits = searchStructuralSymbols(memory, query, 4);
        expect(selectCalleeCruxSymbols(reader, hits, query, 2), query)
          .toEqual(selectCalleeCruxSymbols(memory, hits, query, 2));
      }
      for (const file of ["src/domain/order.ts", "pricing.ts", "docs/pricing.md"]) {
        expect(symbolsForFile(reader, file), file).toEqual(symbolsForFile(memory, file));
      }
    });
    await expect(withStore((reader) => symbolsForFile(reader, "absent.ts")))
      .rejects.toThrow("No indexed file matches absent.ts.");
  });

  it("reads the same primitives through both readers", async () => {
    const ids = Object.values(index.contributions)
      .flatMap((contribution) => contribution.symbols)
      .map((symbol) => symbol.id);
    const sortEdges = <T extends { id: string }>(edges: T[]): T[] =>
      [...edges].sort((left, right) => left.id.localeCompare(right.id));
    await withStore((reader) => {
      // The store also records the source policy of the scan that filled it.
      expect(reader.header().sourcePolicy).toMatch(/^[0-9a-f]{12}$/);
      expect({ ...reader.header(), sourcePolicy: null }).toEqual(memory.header());
      expect(reader.totals()).toEqual(memory.totals());
      expect(reader.fileCount()).toBe(memory.fileCount());
      expect(reader.fileCount("src/domain")).toBe(3);
      expect(reader.filePage(null, 100)).toEqual(memory.filePage(null, 100));
      expect(reader.filePage("src/domain/order.ts", 2, "src")).toEqual(
        memory.filePage("src/domain/order.ts", 2, "src"),
      );
      expect(reader.directoryPage(null, 100)).toEqual(memory.directoryPage(null, 100));
      expect(reader.symbolsById(ids)).toEqual(memory.symbolsById(ids));
      expect(sortEdges(reader.edgesFrom(ids))).toEqual(sortEdges(memory.edgesFrom(ids)));
      expect(sortEdges(reader.edgesTo(ids))).toEqual(sortEdges(index.edges));
      expect(reader.inDegrees(ids)).toEqual(memory.inDegrees(ids));
      const paths = ["src/absent.ts", ...Object.keys(FILES)];
      expect(memory.openReferences(paths).length).toBeGreaterThan(0);
      expect(reader.openReferences(paths)).toEqual(memory.openReferences(paths));
      expect(reader.openReferences([])).toEqual([]);
      expect(reader.termFrequencies(["total", "order", "zzz"], null)).toEqual(
        memory.termFrequencies(["total", "order", "zzz"], null),
      );
      expect(reader.termFrequencies(["total"], "src/domain")).toEqual(
        memory.termFrequencies(["total"], "src/domain"),
      );
      for (const path of Object.keys(FILES)) {
        expect(reader.contribution(path)).toEqual(index.contributions[path]);
        expect(reader.symbolsInFile(path)).toEqual(memory.symbolsInFile(path));
        expect(reader.symbolOutlines(path)).toEqual(memory.symbolOutlines(path));
      }
      expect(reader.symbolOutlines("src/absent.ts")).toEqual([]);
    });
  });

  it("lists the same references, tables, and rows, and counts what it leaves out", async () => {
    const targets: ReferenceTarget[] = [
      {},
      { text: "" },
      { text: "buy" },
      { text: "proto::" },
      { text: "SHOP_item" },
      { text: "_" },
      { tables: ["shopitem", "absent"] },
      { tables: [] },
      { text: "price", tables: ["shopitem"] },
    ];
    const kinds: StructuralReferenceKind[][] = [
      ["reads_config"],
      ["sends_proto", "handles_proto", "reads_config"],
      ["call", "import"],
      [],
    ];
    await withStore((reader) => {
      for (const target of targets) {
        for (const wanted of kinds) {
          for (const [limit, offset] of [[100, 0], [1, 0], [2, 1], [1, 2], [5, 50]] as const) {
            const name = `${JSON.stringify(target)} | ${wanted.join()} | ${limit} | ${offset}`;
            const page = reader.referencesByKind(wanted, target, limit, offset);
            expect(page, name).toEqual(memory.referencesByKind(wanted, target, limit, offset));
          }
        }
      }
      // Two spellings of one table, and no other table.
      expect(reader.referencesByKind(["reads_config"], { text: "shop_item" }).references.map((reference) => reference.targetName))
        .toEqual(["ShopItem", "shop_item"]);
      expect(reader.referencesByKind(["reads_config"], { tables: ["shopitem"] }, 1)).toMatchObject({ total: 2 });

      for (const text of [null, "", "item", "SHOPITEM.B", "_", "absent"]) {
        for (const limit of [1, 100]) {
          expect(reader.configTables(text, limit), `${text} | ${limit}`).toEqual(memory.configTables(text, limit));
        }
      }
      expect(reader.configTables("ShopItem", 1)).toMatchObject({ tables: [{ tableName: "shop_item.boxes" }], total: 2 });

      for (const options of [
        {},
        { table: "ShopItem" },
        { rowId: "1" },
        { query: "apple" },
        { query: "ap" },
        { table: "price", query: "dear" },
        { query: "apple absent" },
      ]) {
        for (const limit of [1, 2, 3, 100]) {
          const name = `${JSON.stringify(options)} | ${limit}`;
          const page = reader.queryConfigRows({ ...options, limit });
          expect(page, name).toEqual(memory.queryConfigRows({ ...options, limit }));
          expect(reader.configTablesOf(page.rows), name).toEqual(memory.configTablesOf(page.rows));
        }
      }
      expect(reader.queryConfigRows({ query: "apple", limit: 1 })).toMatchObject({
        rows: [{ tableName: "shop_item.boxes", rowId: "1" }], total: 2, tables: 2,
      });
    });
  });

  it("scores source evidence the same way from memory and from the database", async () => {
    // "refund amount", "validate order status", and "refund notice refund".
    const queries = [
      "\u9000\u6b3e\u91d1\u989d",
      "\u8ba2\u5355\u72b6\u6001 \u6821\u9a8c",
      "\u9000\u6b3e\u901a\u77e5 refund",
    ];
    for (const query of queries) {
      for (const prefix of [null, "src/domain", "src/application"]) {
        const expected = await collectSourceEvidence(root, index, query, prefix);
        const actual = await withStore((reader) =>
          collectSourceEvidence(root, reader, query, prefix),
        );
        expect([...actual].sort(), `${query} | ${prefix}`).toEqual([...expected].sort());
        await withStore((reader) => {
          for (const limit of [1, 3, 20]) {
            expect(
              searchStructuralSymbols(reader, query, limit, new Map(), prefix, actual),
              `${query} | ${prefix} | ${limit}`,
            ).toEqual(searchStructuralSymbols(memory, query, limit, new Map(), prefix, expected));
          }
        });
      }
    }

    // The first query shares no text with any identifier, so its best hit is
    // found through source evidence alone.
    const evidence = await withStore((reader) =>
      collectSourceEvidence(root, reader, queries[0]!, null),
    );
    const hits = await withStore((reader) =>
      searchStructuralSymbols(reader, queries[0]!, 3, new Map(), null, evidence),
    );
    expect(hits[0]?.symbol.name).toBe("computeRefund");
    expect(hits[0]?.matchedFields).toEqual(["source"]);
    expect(await collectSourceEvidence(root, index, "refund amount", null)).toEqual(new Map());
  });

  it("derives the same review facts as the complete index", async () => {
    const paths = [...Object.keys(FILES), "src/absent.ts"];
    const expected = reviewStructureFromIndex(index, paths);
    const actual = await withStore((reader) => collectReviewStructure(reader, paths));
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [path, facts] of expected) {
      expect(actual.get(path)?.symbols, path).toEqual(facts.symbols);
      expect([...(actual.get(path)?.crossReferences ?? [])], path)
        .toEqual([...facts.crossReferences]);
    }
    expect([...(expected.get("src/domain/order.ts")?.crossReferences ?? [])].length)
      .toBeGreaterThan(0);
  });
});
