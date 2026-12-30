import { CONFIG_NAMESPACES, configTableKey, configTableWords } from "../domain/config-tables.js";
import type { StructuralSymbol } from "../domain/structural.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import { isTypeSymbol, nameScopeOf } from "./resolver.js";

/** The extension of a table that is asked for by its file. */
const TABLE_FILE = /\.(?:bytes|csv|json|lua|tsv|txt|xlsx?|xml)$/i;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** One part of a written table name, `data_goods` of `Config.Shop.data_goods`, in the forms it is compared in. */
interface TableNamePart {
  /** The whole name: equal for `ShopItem` and `shop_item`. */
  key: string;
  /** The same without the words that a class adds: equal for `ShopItemData` too. */
  stem: string;
  /** The lower-cased forms that the name of a class can hold it in. */
  needles: string[];
}

function partOf(name: string): TableNamePart {
  const words = configTableWords(name);
  return { key: configTableKey(name), stem: words.join(""), needles: [words.join(""), words.join("_")] };
}

/** The parts of a written name, without the Lua table that holds all tables of a project and without an extension. */
function partsOf(written: string): TableNamePart[] {
  const names = written.replace(TABLE_FILE, "").split(/[^\p{L}\p{N}_]+/u);
  if (names.length > 1 && (CONFIG_NAMESPACES as readonly string[]).includes(names[0] ?? "")) names.shift();
  return names.map(partOf).filter((part) => part.stem.length > 0);
}

/**
 * How much of a written name a type answers to: how many parts in a row, and
 * which part is the last of them. `Shop.Goods` answers to both parts of
 * `shop/goods`, and `Shop` to the first one alone.
 */
function answeredBy(type: StructuralSymbol, parts: readonly TableNamePart[]): [depth: number, end: number] {
  const names = type.qualifiedName.split(".").reverse().map(partOf);
  let best: [number, number] = [0, 0];
  for (let end = parts.length; end > 0; end -= 1) {
    let depth = 0;
    while (depth < end) {
      const [name, part] = [names[depth], parts[end - 1 - depth]];
      if (name === undefined || part === undefined || (name.key !== part.key && name.stem !== part.stem)) break;
      depth += 1;
    }
    if (depth > best[0]) best = [depth, end];
  }
  return best;
}

/** The types that carry the name of a table. */
export interface TableNamedTypes {
  /** Each by one of its declarations, those whose name says that they are a table first. */
  types: StructuralSymbol[];
  /** Further types that lie inside another one, where some of the types do not. */
  omitted: number;
}

/**
 * The types that carry the name of a configuration table, as a class does
 * that a generator made from it: `ShopItemData`, or `Goods` in `ShopData` for
 * one sheet, `shop/goods`. Code reads such a table through the class, which
 * is no reference to the table. Of a name in parts, the types that answer to
 * the most of them are returned.
 */
export function typesNamedAfterTable(reader: StructuralIndexReader, written: string): TableNamedTypes {
  const parts = partsOf(written);
  if (parts.length === 0) return { types: [], omitted: 0 };
  let [depth, end] = [0, 0];
  let found: StructuralSymbol[] = [];
  for (const { symbol } of reader.searchCandidates([...new Set(parts.flatMap((part) => part.needles))], null, false)) {
    if (!isTypeSymbol(symbol) || symbol.kind === "enum" || symbol.kind === "delegate") continue;
    const [ownDepth, ownEnd] = answeredBy(symbol, parts);
    if (ownDepth === 0 || ownDepth < depth || (ownDepth === depth && ownEnd < end)) continue;
    if (ownDepth > depth || ownEnd > end) found = [];
    [depth, end] = [ownDepth, ownEnd];
    found.push(symbol);
  }
  const asked = parts[end - 1];
  if (asked === undefined) return { types: [], omitted: 0 };
  // A bare name is as often that of something else in the project.
  const order = (symbol: StructuralSymbol): number => {
    const { key, stem } = partOf(symbol.name);
    return key === stem ? 2 : Number(key !== asked.key);
  };
  // The parts of a partial class are one type.
  const distinct = new Map<string, StructuralSymbol>();
  for (const symbol of found.sort((left, right) =>
    order(left) - order(right) ||
    compareText(left.qualifiedName, right.qualifiedName) ||
    compareText(left.path, right.path))) {
    const type = `${nameScopeOf(symbol.path)}\n${symbol.qualifiedName}`;
    if (!distinct.has(type)) distinct.set(type, symbol);
  }
  const types = [...distinct.values()];
  const parents = reader.symbolsById([...new Set(types.map((symbol) => symbol.parentId ?? ""))]);
  const outer = types.filter((symbol) => {
    const parent = parents.get(symbol.parentId ?? "");
    return parent === undefined || !isTypeSymbol(parent);
  });
  return outer.length > 0 ? { types: outer, omitted: types.length - outer.length } : { types, omitted: 0 };
}
