import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  askProject,
  initializeProject,
  searchProjectSymbols,
} from "../src/application/index.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-ask-cjk-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "src"));
  await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  await writeFile(
    join(root, "src", "orders.ts"),
    [
      "/** 计算订单总价，包含运费和折扣。 */",
      "export function computeTotal(items: number[]): number {",
      "  return applyDiscount(items.reduce((sum, item) => sum + item, 0));",
      "}",
      "",
      "export function applyDiscount(total: number): number {",
      "  // 满一百减十的促销规则",
      "  return total >= 100 ? total - 10 : total;",
      "}",
      "",
      "/** 发送欢迎邮件给新注册的用户。 */",
      "export function sendWelcome(address: string): string {",
      "  return address;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(root, "src", "Inventory.cs"),
    [
      "namespace Shop",
      "{",
      "    public class Inventory",
      "    {",
      "        /// <summary>",
      "        /// 库存不足时自动补货。",
      "        /// </summary>",
      "        public void Restock(int count) { }",
      "",
      "        public void Remove(int count) { }",
      "    }",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await initializeProject(root);
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

describe("ask with Chinese questions", () => {
  it("ranks the symbol whose documentation comment states the question", async () => {
    const root = await fixture();

    const total = await askProject(root, "订单总价是怎么计算的");
    expect(total.hits[0]?.symbol.name).toBe("computeTotal");
    expect(total.hits[0]?.matchedFields).toContain("source");

    const restock = await askProject(root, "库存不足怎么补货");
    expect(restock.hits[0]?.symbol.name).toBe("Restock");
    expect(restock.hits[0]?.symbol.path).toBe("src/Inventory.cs");
  });

  it("uses comments inside a body and shows them in the crux", async () => {
    const root = await fixture();

    const result = await askProject(root, "促销规则 满一百减十");

    expect(result.hits[0]?.symbol.name).toBe("applyDiscount");
    expect(result.sourceContexts[0]?.context.text).toContain("满一百减十的促销规则");
  });

  it("applies to symbol search and to mixed-language questions", async () => {
    const root = await fixture();

    const search = await searchProjectSymbols(root, "欢迎邮件");
    expect(search.hits[0]?.symbol.name).toBe("sendWelcome");

    const scoped = await searchProjectSymbols(root, "欢迎邮件", 20, false, true, "src/Inventory.cs");
    expect(scoped.hits.every((hit) => !hit.matchedFields.includes("source"))).toBe(true);

    const mixed = await askProject(root, "discount 的促销规则");
    expect(mixed.hits[0]?.symbol.name).toBe("applyDiscount");
  });

  it("leaves questions without CJK text ranked by identifiers only", async () => {
    const root = await fixture();

    const result = await askProject(root, "apply discount");

    expect(result.hits[0]?.symbol.name).toBe("applyDiscount");
    expect(result.hits.every((hit) => !hit.matchedFields.includes("source"))).toBe(true);
  });
});
