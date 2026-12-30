/**
 * How configuration tables are named.
 *
 * A table goes by one name in its file, `shop_item.csv`, and by another in
 * the code that reads it, `Config.ShopItem`. The two are one name in two
 * spellings, so names of tables are compared without their letter case and
 * their underscores.
 */

/** Equal for two spellings of the name of one table. */
export function configTableKey(name: string): string {
  return name.toLowerCase().replaceAll("_", "");
}

/** What generators and code put around the name of a table to name a class after it. */
const CLASS_WORDS = new Set(["cfg", "conf", "config", "data", "table", "tb", "tbl"]);

/**
 * The words of the name of a table without those that only a class adds:
 * `shop` and `item` for `shop_item`, `ShopItemData`, and `CfgShopItem`.
 */
export function configTableWords(name: string): string[] {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split("_")
    .filter(Boolean);
  while (words.length > 1 && CLASS_WORDS.has(words[0] ?? "")) words.shift();
  while (words.length > 1 && CLASS_WORDS.has(words.at(-1) ?? "")) words.pop();
  return words;
}

/** The Lua tables that a project keeps its configuration tables in: `Config.ShopItem`. */
export const CONFIG_NAMESPACES = ["Cfg", "Config", "Tables"] as const;

/**
 * The configuration table that a dotted name leads into: `ShopItem` for
 * `Config.ShopItem.prices`, and null for a name of anything else.
 */
export function configTableIn(name: string): string | null {
  const [namespace, table] = name.split(".");
  return table !== undefined && (CONFIG_NAMESPACES as readonly string[]).includes(namespace ?? "")
    ? table
    : null;
}
