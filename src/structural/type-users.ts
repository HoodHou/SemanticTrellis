import { isLowerCaseTestPath, type StructuralEdge, type StructuralSymbol } from "../domain/structural.js";
import type { IndexedFile, StructuralIndexReader } from "../ports/structural-index.js";
import { structuralReader, type StructuralIndexSource } from "./memory-index.js";
import { filesHoldingNames } from "./name-uses.js";
import { holdsMembers, isCallableKind } from "./queries.js";
import { isPlainWord, isTypeSymbol, nameReaches, nameScopeOf } from "./resolver.js";
import { isSourceWord } from "./source-evidence.js";

/** Types that one focus is answered for. A bare name can stand for dozens of nested ones. */
const TYPES_ANSWERED = 8;
/**
 * What is read of a type: its members with those of the types in it, and how
 * many such types. A generated class of text keys has thousands of members.
 */
const MEMBERS_READ = 20_000;
const NESTED_TYPES_READ = 1_000;
/** Files that are listed when the caller names no number: all of a few, and the first ones of many. */
const WHOLE_LIST = 20;
const FIRST_OF_MANY = 8;
/** What one file lists: symbols that use the type, fewer of them the more files are listed. */
const USES_OF_A_FILE = 4;
const USES_LISTED = 24;

/** One symbol that references a type, or one of its members. */
export interface TypeUse {
  /** The member as it is named inside the type, `Items.Get`; the name of the type for a reference to it. */
  member: string;
  from: StructuralSymbol;
  /** The lines of these references, each once and in order. */
  lines: number[];
}

export interface TypeUserFile {
  path: string;
  /** The references in the file to the type and to its members, listed or not. */
  references: number;
  /** The first uses in the file, by their lines. */
  uses: TypeUse[];
}

/** Who uses one type, class, or table, as far as the index knows. */
export interface TypeUsers {
  /** The declaration that was asked for, one of them when the type has several parts. */
  type: StructuralSymbol;
  /** Resolved references to it and to its members from outside it, and the files that hold them. */
  totalReferences: number;
  totalFiles: number;
  /** The listed files: production code before tests, the most references first. */
  files: TypeUserFile[];
  /** The other files that name it; null when the name stands for another type as well. */
  naming: TypeNaming | null;
}

/** The files that name a type and hold no reference to it: a field of the type, a constant that is read. */
export interface TypeNaming {
  /** The files whose text holds one of the names, in comments too, production code before tests. */
  files: IndexedFile[];
  /** What code writes for the type. */
  names: string[];
  /**
   * Set when a member of another type carries a name too. Behind a dot the
   * name then means the type only after this one, the last in front of it.
   */
  onlyBehind: string | null;
}

/** Whether a symbol is the type, or is declared in it. */
function isWithin(type: StructuralSymbol, symbol: StructuralSymbol): boolean {
  return nameScopeOf(symbol.path) === nameScopeOf(type.path) &&
    `${symbol.qualifiedName}.`.startsWith(`${type.qualifiedName}.`);
}

/** Whether a field, property, or event is declared with the type, so that its declaration names the type. */
function holdsValueOf(type: StructuralSymbol, symbol: StructuralSymbol): boolean {
  return symbol.valueType !== undefined && `.${type.qualifiedName}`.endsWith(`.${symbol.valueType}`);
}

function productionFirst(left: string, right: string): number {
  return Number(isLowerCaseTestPath(left.toLowerCase())) - Number(isLowerCaseTestPath(right.toLowerCase()));
}

/**
 * The types, classes, and tables among the symbols, each once and with all of
 * its declarations: who asks for one part of a partial class asks for the
 * class. A module or a variable is one when it declares a function: a
 * namespace is a module too, and what uses all of its types is no answer to
 * anything.
 */
function usedTypes(reader: StructuralIndexReader, focus: readonly StructuralSymbol[]): StructuralSymbol[][] {
  const types = new Map<string, StructuralSymbol>();
  for (const symbol of focus) {
    if (!isTypeSymbol(symbol) && !holdsMembers(symbol)) continue;
    const key = `${nameScopeOf(symbol.path)}\n${symbol.qualifiedName}`;
    if (!types.has(key)) types.set(key, symbol);
  }
  return [...types.values()]
    .map((type) => [
      type,
      ...reader.symbolsByQualifiedName(type.qualifiedName).filter((symbol) =>
        symbol.id !== type.id && isWithin(type, symbol) && (isTypeSymbol(symbol) || holdsMembers(symbol))),
    ])
    .filter((declarations) => declarations.some(isTypeSymbol) ||
      reader.membersOf(declarations, ["function", "method"], 1).symbols.some((member) => isCallableKind(member.kind)));
}

/** What the declarations of a type declare, and what the types in it do. */
function membersWithin(
  reader: StructuralIndexReader,
  declarations: readonly StructuralSymbol[],
): StructuralSymbol[] {
  const found = new Map<string, StructuralSymbol>();
  let level: Array<readonly StructuralSymbol[]> = [declarations];
  let types = 0;
  while (level.length > 0) {
    const nested = new Map<string, StructuralSymbol[]>();
    for (const parents of level) {
      const { symbols } = reader.membersOf(parents, ["function", "method"], MEMBERS_READ - found.size);
      for (const member of symbols) {
        if (found.has(member.id)) continue;
        found.set(member.id, member);
        if (!isTypeSymbol(member)) continue;
        nested.set(member.qualifiedName, [...nested.get(member.qualifiedName) ?? [], member]);
      }
    }
    level = [...nested.values()].slice(0, NESTED_TYPES_READ - types);
    types += level.length;
  }
  return [...found.values()];
}

/** One reference to a type or to a member of it, from outside the type. */
interface OuterReference {
  edge: StructuralEdge;
  from: StructuralSymbol;
  member: string;
}

/**
 * How many of so many files are listed for one of several types: its share of
 * `max`, rounded up. When undefined, a list of a few is given whole. One that
 * would be cut is a sample however long it is, so it is kept short.
 */
export function listLength(total: number, max: number | undefined, whole: number, few: number, types: number): number {
  if (max !== undefined) return Math.max(0, Math.ceil(max / types));
  return Math.ceil((total <= Math.ceil(whole / types) ? whole : few) / types);
}

/**
 * The uses of a type in one file, by symbol and member, in the order of their
 * first lines. An import only names the type, so what does more comes first.
 */
function usesIn(references: readonly OuterReference[]): TypeUse[] {
  const uses = new Map<string, TypeUse>();
  const ordered = [...references].sort((left, right) =>
    Number(left.edge.kind === "import") - Number(right.edge.kind === "import") ||
    left.edge.line - right.edge.line);
  for (const { edge, from, member } of ordered) {
    const key = `${from.id}\n${member}`;
    const use = uses.get(key) ?? { member, from, lines: [] };
    if (!use.lines.includes(edge.line)) use.lines.push(edge.line);
    uses.set(key, use);
  }
  return [...uses.values()];
}

const IS_CSHARP = /\.cs$/i;

/** The names that code writes for a type: in C# `Entry` stands for `EntryAttribute` as well. */
function namesOf(type: StructuralSymbol): string[] {
  const short = IS_CSHARP.test(type.path) ? type.name.replace(/(?<=.)Attribute$/, "") : type.name;
  return [...new Set([type.name, short])];
}

/**
 * The files outside `known` that name the type, or null when another type has
 * the name too: the text does not say which of them it means. The member of
 * another C# type is told from it by the dot in front of it, or lies in the
 * file that declares it, and that file is left out.
 */
function namingOf(
  reader: StructuralIndexReader,
  type: StructuralSymbol,
  declarations: readonly StructuralSymbol[],
  known: Iterable<string>,
): TypeNaming | null {
  const names = namesOf(type);
  if (names.some((name) => !isSourceWord(name) || (!isTypeSymbol(type) && isPlainWord(name)))) return null;
  const others = names.flatMap((name) => reader.symbolsByName(name))
    .filter((symbol) => !isWithin(type, symbol) && !holdsValueOf(type, symbol));
  const members = others.filter((symbol) => IS_CSHARP.test(symbol.path) && !isTypeSymbol(symbol));
  const types = others.filter((symbol) => !members.includes(symbol));
  if (types.some((other) => nameReaches(type.path, other.path))) return null;
  const leaveOut = new Set([...known, ...[...declarations, ...members].map((symbol) => symbol.path)]);
  const files = filesHoldingNames(reader, names, leaveOut, Infinity).found
    .filter((file) => nameReaches(file.path, type.path) &&
      !types.some((other) => nameReaches(file.path, other.path)))
    .sort((left, right) => productionFirst(left.path, right.path));
  const around = type.qualifiedName.split(".").at(-2) ?? "";
  return { files, names, onlyBehind: members.length > 0 ? around : null };
}

/** What the index knows of the users of one type, before a list is cut from it. */
interface FoundUsers {
  type: StructuralSymbol;
  byFile: ReadonlyMap<string, OuterReference[]>;
  totalReferences: number;
  naming: TypeNaming | null;
}

function findUsers(reader: StructuralIndexReader, declarations: readonly StructuralSymbol[]): FoundUsers[] {
  const type = declarations[0];
  if (type === undefined) return [];
  const targets = new Map([...declarations, ...membersWithin(reader, declarations)]
    .map((symbol) => [symbol.id, symbol]));
  const edges = reader.edgesTo([...targets.keys()]);
  const owners = reader.symbolsById([...new Set(edges.map((edge) => edge.from))]);
  const byFile = new Map<string, OuterReference[]>();
  let totalReferences = 0;
  for (const edge of edges) {
    const from = owners.get(edge.from);
    const to = targets.get(edge.to);
    if (from === undefined || to === undefined || isWithin(type, from)) continue;
    totalReferences += 1;
    const member = to.qualifiedName.slice(type.qualifiedName.length + 1) || type.name;
    const held = byFile.get(from.path) ?? [];
    held.push({ edge, from, member });
    byFile.set(from.path, held);
  }
  return [{ type, byFile, totalReferences, naming: namingOf(reader, type, declarations, byFile.keys()) }];
}

/** The users of several types, and how many further types were asked for. */
export interface TypeUsersFound {
  users: TypeUsers[];
  omittedTypes: number;
}

/** Whether a file is known to use the type. */
function isUsed({ byFile, naming }: FoundUsers): boolean {
  return byFile.size > 0 || (naming?.files.length ?? 0) > 0;
}

function listUsers(
  { type, byFile, totalReferences, naming }: FoundUsers,
  maxFiles: number | undefined,
  types: number,
): TypeUsers {
  const listed = [...byFile]
    .sort(([left, leftEdges], [right, rightEdges]) =>
      productionFirst(left, right) || rightEdges.length - leftEdges.length || (left < right ? -1 : 1))
    .slice(0, listLength(byFile.size, maxFiles, WHOLE_LIST, FIRST_OF_MANY, types));
  const usesOfAFile = Math.max(1, Math.min(USES_OF_A_FILE, Math.floor(USES_LISTED / Math.max(1, listed.length))));
  return {
    type,
    totalReferences,
    totalFiles: byFile.size,
    files: listed.map(([path, held]) =>
      ({ path, references: held.length, uses: usesIn(held).slice(0, usesOfAFile) })),
    naming,
  };
}

/**
 * Who uses the types, classes, and tables among the symbols: which files
 * reference one or what it declares, and which others only name it.
 *
 * A type is seldom referenced itself. What code calls are its methods, and a
 * value of it is declared, read, or handed on without any reference. The type
 * of 300 files can so have one caller of its own, or none. The types share a
 * list of `maxFiles` files; when undefined, it holds all of up to 20 and the
 * first 8 of more. The totals count every one.
 *
 * With `preferUsed`, types that no file is known to use are left out where
 * others are used: they carry a name that was looked for, and that is all.
 */
export function typeUsers(
  source: StructuralIndexSource,
  focus: readonly StructuralSymbol[],
  { maxFiles, preferUsed = false }: { maxFiles?: number | undefined; preferUsed?: boolean } = {},
): TypeUsersFound {
  const reader = structuralReader(source);
  return reader.snapshot(() => {
    const types = usedTypes(reader, focus);
    const found = types.slice(0, TYPES_ANSWERED).flatMap((declarations) => findUsers(reader, declarations));
    const used = preferUsed ? found.filter(isUsed) : [];
    const listed = used.length > 0 ? used : found;
    return {
      users: listed.map((users) => listUsers(users, maxFiles, listed.length)),
      omittedTypes: types.length - listed.length,
    };
  });
}
