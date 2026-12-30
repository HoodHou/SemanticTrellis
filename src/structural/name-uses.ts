import { CONFIG_NAMESPACES, configTableIn, configTableKey } from "../domain/config-tables.js";
import type { ConfigTableSummary, StructuralReference, StructuralSymbol } from "../domain/structural.js";
import type { IndexedFile, StructuralIndexReader } from "../ports/structural-index.js";
import {
  answersReference,
  declaredNamesOf,
  isGivenMember,
  isTypeSymbol,
  moduleNameOf,
  nameWritten,
  type WrittenName,
} from "./resolver.js";
import { isSourceWord } from "./source-evidence.js";

/** Files that are read for what names one file. */
const FILES_READ = 200;
/** Steps from a type to what it derives from that are followed. */
const BASES_FOLLOWED = 8;

/** Some of what names a file; more of it when `partial` is set. */
export interface NamedBy<T> {
  found: T[];
  partial: boolean;
}

/** The part of a name that the word index can be asked for. */
export function wordOf(name: string): string | null {
  return name.split(/[^A-Za-z0-9_]+/)
    .filter((part) => part.length > 0 && isSourceWord(part))
    .sort((left, right) => right.length - left.length)[0] ?? null;
}

/** In C# several files can declare one type, `Shop.cs` and `Shop.Items.cs`, and code names types and no files. */
const IS_CSHARP = /\.cs$/i;

/** The C# types of a name. A Lua table can have the name too, and C# code cannot mean it. */
function csharpTypes(reader: StructuralIndexReader, name: string): StructuralSymbol[] {
  return reader.symbolsByName(name).filter((symbol) => IS_CSHARP.test(symbol.path) && isTypeSymbol(symbol));
}

/** The C# files that declare something by its qualified name. */
function csharpFilesDeclaring(reader: StructuralIndexReader, qualifiedName: string): string[] {
  return reader.symbolsByQualifiedName(qualifiedName).map((symbol) => symbol.path)
    .filter((path) => IS_CSHARP.test(path));
}

/**
 * The names by which the code of other files knows a file. That of a C# file
 * stands for a type that the change may have removed or renamed, so it is
 * none once another file declares a type of that name.
 */
export function namesInCode(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
): string[] {
  const names = declaredNamesOf(path, symbols);
  const own = moduleNameOf(path);
  const isOwn = gone || !IS_CSHARP.test(path) ||
    symbols.some((symbol) => symbol.name === own && isTypeSymbol(symbol)) ||
    csharpTypes(reader, own).length === 0;
  return isOwn ? names : names.filter((name) => name !== own);
}

/** Keeps the answer for every name that is asked for. */
function once<T>(find: (name: string) => T): (name: string) => T {
  const known = new Map<string, T>();
  return (name) => {
    const answer = known.has(name) ? known.get(name) as T : find(name);
    known.set(name, answer);
    return answer;
  };
}

/**
 * Tells what is written for a C# file from what is written for another file
 * that declares a part of the same type. The first member behind the type
 * decides: one that this file declares, or one that no file does, because the
 * change may have removed it. `Shop.Items.Get()` means the file that declares
 * the type `Items`; the `Get` of `Shop.Current.Get()` belongs to whatever
 * `Current` is.
 */
function meansPartOf(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
): (written: WrittenName) => boolean {
  const own = new Map(symbols.map((symbol) => [symbol.qualifiedName, symbol]));
  const isElsewhere = once((qualifiedName) =>
    csharpFilesDeclaring(reader, qualifiedName).some((other) => other !== path));
  // The types of the file that a name can mean, or null when it is written
  // for one of another file: `Market.Shop` is no `Game.Shop`. Of a file that
  // is gone the index holds nothing but the other parts of its types.
  const typesMeant = once((whole): string[] | null => {
    const name = whole.slice(whole.lastIndexOf(".") + 1);
    const declared = csharpTypes(reader, name);
    const inFile = gone ? declared : symbols.filter((symbol) => symbol.name === name && isTypeSymbol(symbol));
    const writtenSo = (types: StructuralSymbol[]): string[] =>
      [...new Set(types.map((type) => type.qualifiedName))].filter((type) => `.${type}`.endsWith(`.${whole}`));
    const types = writtenSo(inFile);
    if (types.length > 0) return types;
    if (writtenSo(declared).length > 0) return null;
    return gone ? [] : [...new Set(inFile.map((type) => type.qualifiedName))];
  });
  return ({ name, whole, members }) => {
    if (name === null) return true;
    const types = typesMeant(whole);
    if (types === null) return false;
    // Nothing declares the type any more, so the file may be the one that did.
    if (types.length === 0) return true;
    const first = members[0];
    if (first === undefined) return !gone || !types.some(isElsewhere);
    if (members.length === 1 || gone) {
      const named = types.map((type) => `${type}.${first}`);
      return named.some((member) => own.has(member)) || !named.some(isElsewhere);
    }
    const holder = members.slice(0, -1).join(".");
    return types.map((type) => own.get(`${type}.${holder}`))
      .some((symbol) => symbol !== undefined && isTypeSymbol(symbol));
  };
}

/**
 * The references that name a file and lead nowhere: to a file that is gone,
 * to a declaration that was removed from it, or to one that is reached in a
 * way the index cannot follow, such as an inherited method.
 *
 * The word index tells which files hold a name, and the references of those
 * say whether they mean this file.
 */
export function openReferencesNaming(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
  leaveOut: ReadonlySet<string>,
): NamedBy<StructuralReference> {
  const declared = namesInCode(reader, path, symbols, gone);
  // An import names a file by its path, and one that is on disk is resolved.
  const names = gone ? [moduleNameOf(path), ...declared] : declared;
  const words = [...new Set(names.map(wordOf))].filter((word) => word !== null);
  if (words.length === 0) return { found: [], partial: false };
  const holding = reader.sourceTermFilePage(words, null, FILES_READ);
  const isMeant = IS_CSHARP.test(path)
    ? meansPartOf(reader, path, symbols, gone)
    : ({ members }: WrittenName): boolean => members.length <= 1;
  return {
    found: reader
      .openReferences(holding.map((file) => file.path).filter((other) => !leaveOut.has(other)))
      .filter((reference) => {
        const written = nameWritten(reference, path, declared);
        return written !== null && isMeant(written);
      }),
    partial: holding.length === FILES_READ,
  };
}

/** A type that other files declare too, and what one file declares of it. */
export interface TypePart {
  type: string;
  members: string[];
  /** Those of the members that only this file declares. */
  ownMembers: string[];
  /** The files of the other parts. Their code names a member without anything in front of it. */
  otherParts: ReadonlySet<string>;
}

/**
 * The types that a file declares only a part of, without the one that it is
 * called after: what `Shop.Items.cs` holds of `Shop`. Code that names such a
 * type uses this file only when it names one of the members too.
 */
export function partsDeclaredBy(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
): TypePart[] {
  if (!IS_CSHARP.test(path)) return [];
  const fileName = path.slice(path.lastIndexOf("/") + 1).replace(IS_CSHARP, "");
  const declaredElsewhere = (qualifiedName: string): string[] =>
    csharpFilesDeclaring(reader, qualifiedName).filter((other) => other !== path);
  const parts: TypePart[] = [];
  const split = new Map(symbols
    .filter((symbol) => isTypeSymbol(symbol) && symbol.partial && symbol.name !== fileName)
    .map((type) => [type.qualifiedName, type]));
  for (const type of split.values()) {
    const others = declaredElsewhere(type.qualifiedName);
    const members = [...new Set(symbols
      .filter((symbol) => symbol.qualifiedName === `${type.qualifiedName}.${symbol.name}` &&
        isSourceWord(symbol.name) && symbol.kind !== "constructor" && symbol.kind !== "destructor")
      .map((symbol) => symbol.name))];
    if (others.length === 0 || members.length === 0) continue;
    parts.push({
      type: type.name,
      members,
      ownMembers: members.filter((name) => declaredElsewhere(`${type.qualifiedName}.${name}`).length === 0),
      otherParts: new Set(others),
    });
  }
  return parts;
}

/** A type that other files still declare after one that declared a part of it is gone. */
export interface LostPart {
  type: string;
  declaredIn: string[];
  /** Whether a type of that name still has a member of this name. */
  has: (member: string) => boolean;
}

/**
 * The types by whose names other code knows a file that is gone, where the
 * other parts of them are still there: `Shop` for `Shop.Items.cs`. What was
 * in the file is what nobody declares any more. `missing` are the files that
 * went with it, which an index that was not refreshed still holds.
 */
export function partsLostWith(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  missing: ReadonlySet<string>,
): LostPart[] {
  if (!IS_CSHARP.test(path)) return [];
  return declaredNamesOf(path, symbols).flatMap((name) => {
    const types = csharpTypes(reader, name).filter((symbol) => !missing.has(symbol.path));
    // Another type of the same name that is whole is no rest of this one.
    const rest = types.filter((type) => type.partial);
    if (rest.length === 0) return [];
    const owners = [...new Set(types.map((type) => type.qualifiedName))];
    return [{
      type: name,
      declaredIn: [...new Set(rest.map((type) => type.path))].sort(),
      has: once((member) => isGivenMember(path, member) || owners.some((owner) =>
        csharpFilesDeclaring(reader, `${owner}.${member}`).some((other) => !missing.has(other)))),
    }];
  });
}

/**
 * Those of the references to a file that name what neither it declares, nor
 * another part of its types, nor what they derive from: a declaration that a
 * change removed, or one that takes other arguments. The rest lead nowhere
 * only because more than one declaration answers them.
 */
export function referencesWithoutAnswer(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  references: readonly StructuralReference[],
): Set<StructuralReference> {
  const open = references.filter((reference) =>
    !isGivenMember(path, reference.targetName) &&
    !symbols.some((symbol) => answersReference(reference, symbol)));
  if (open.length === 0) return new Set();
  const types = new Map(symbols.filter(isTypeSymbol).map((type) => [type.id, type]));
  let step = [...types.keys()];
  for (let depth = 0; step.length > 0 && depth < BASES_FOLLOWED; depth += 1) {
    const bases = reader.edgesFrom(step).filter((edge) => edge.kind === "extends" || edge.kind === "implements");
    const found = [...reader.symbolsById(bases.map((edge) => edge.to)).values()]
      .filter((base) => !types.has(base.id));
    for (const base of found) types.set(base.id, base);
    step = found.map((base) => base.id);
  }
  const owners = new Set([...types.values()].map((type) => type.qualifiedName));
  const answers = new Map<string, readonly StructuralSymbol[]>();
  const membersNamed = (name: string): readonly StructuralSymbol[] => {
    const known = answers.get(name) ??
      [...owners].flatMap((owner) => reader.symbolsByQualifiedName(`${owner}.${name}`));
    answers.set(name, known);
    return known;
  };
  return new Set(open.filter((reference) =>
    !membersNamed(reference.targetName).some((symbol) => answersReference(reference, symbol))));
}

/**
 * The files whose text holds one of the names as a word, at most `limit` of
 * them. A name that is no word is not looked for.
 */
export function filesHoldingNames(
  reader: StructuralIndexReader,
  names: readonly string[],
  leaveOut: ReadonlySet<string>,
  limit: number = FILES_READ,
): NamedBy<IndexedFile> {
  const words = names.filter(isSourceWord);
  const found: IndexedFile[] = [];
  let after: string | null = null;
  while (words.length > 0) {
    const page = reader.sourceTermFilePage(words, after, FILES_READ);
    for (const file of page) {
      if (leaveOut.has(file.path)) continue;
      if (found.length === limit) return { found, partial: true };
      found.push(file);
    }
    if (page.length < FILES_READ) break;
    after = page.at(-1)?.path ?? null;
  }
  return { found, partial: false };
}

/**
 * The configuration tables that a file declares: its sheets, or those that a
 * Lua file puts into the table of the project, `Config.ShopItem = {}`.
 */
export function tablesDeclaredBy(symbols: readonly StructuralSymbol[]): string[] {
  return [...new Set(symbols.flatMap(({ kind, name, qualifiedName }) => {
    if (kind === "sheet" || kind === "table") return [name];
    return kind === "field" && configTableIn(qualifiedName) === name ? [name] : [];
  }))];
}

/** Whether a Lua file of the index still puts a table of this name into the table of the project. */
export function isTableDeclared(reader: StructuralIndexReader, table: string): boolean {
  return CONFIG_NAMESPACES.some((namespace) =>
    reader.symbolsByQualifiedName(`${namespace}.${table}`).some((symbol) => symbol.kind === "field"));
}

/**
 * The keys of the names that code reads a configuration table by: its own,
 * and that of its file, because the sheets of a workbook are often read
 * through one module that is called after the workbook.
 */
export function tableKeysOf(table: Pick<ConfigTableSummary, "path" | "tableName">): string[] {
  return [...new Set([table.tableName, moduleNameOf(table.path)].map(configTableKey))].filter(Boolean);
}
