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
