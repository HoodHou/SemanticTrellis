import { dirname, posix } from "node:path";
import { configTableIn } from "../domain/config-tables.js";
import {
  receiverPath,
  type FileContribution,
  type ReceiverPath,
  type StructuralEdge,
  type StructuralReference,
  type StructuralResolutionMetrics,
  type StructuralSymbol,
} from "../domain/structural.js";
import type { ResolutionLookupKeys, SymbolLookup } from "../ports/structural-index.js";

const CALL_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "method",
  "function",
  "operator",
  "delegate",
]);
const INVOKE_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  ...CALL_TARGET_KINDS,
  "class",
]);
const CONSTRUCT_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "class",
  "struct",
  "record",
  "delegate",
]);
const TYPE_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "class",
  "interface",
  "struct",
  "record",
  "type",
]);
const IMPORT_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "file",
  "module",
  "class",
  "interface",
  "struct",
  "record",
  "enum",
  "delegate",
]);
const HOTFIX_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "method",
  "function",
  "property",
  "constructor",
  "operator",
  "delegate",
]);
const PROTO_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "record",
  "type",
  "class",
  "struct",
  "enum",
  "variable",
  "field",
  "function",
  "method",
]);
const CONFIG_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "sheet",
  "table",
  "module",
  "file",
  "record",
  "class",
]);

const CROSS_LAYER_TARGET_KINDS = new Set<StructuralSymbol["kind"]>([
  "file",
  "module",
  "record",
  "type",
  "heading",
  "table",
  "sheet",
  "field",
  "variable",
]);

function add(map: Map<string, StructuralSymbol[]>, key: string, symbol: StructuralSymbol): void {
  const values = map.get(key) ?? [];
  values.push(symbol);
  map.set(key, values);
}

const SCRIPT_EXTENSIONS = new Set(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]);
const languageFamilies = new Map<string, string>();

/** The language a path is written in; TypeScript and JavaScript are one, as are .erl/.hrl. */
function languageFamily(path: string): string {
  let family = languageFamilies.get(path);
  if (family === undefined) {
    const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    family = SCRIPT_EXTENSIONS.has(extension)
      ? "script"
      : extension === "pyi"
        ? "py"
        : extension === "hrl"
          ? "erl"
          : extension;
    // Paths repeat for every reference of a file; a small bound keeps the
    // memory of a long-running process flat.
    if (languageFamilies.size >= 4_096) languageFamilies.clear();
    languageFamilies.set(path, family);
  }
  return family;
}

/**
 * Whether code in one file can name a declaration in another. A name is
 * shared within one language. Lua that runs inside a C# host also reaches C#
 * declarations by name, through the binding layer of the host; nothing
 * reaches the other way by name. Without this rule a C# call on a `List`
 * resolves to a Lua module that happens to be called `List`.
 */
export function nameReaches(fromPath: string, toPath: string): boolean {
  const from = languageFamily(fromPath);
  const to = languageFamily(toPath);
  return from === to || (from === "lua" && to === "cs");
}

const LANGUAGE_MARK = "::";

/**
 * A qualifier may say in which language its target is declared, as in
 * `cs::Game.Host.Api.Request`. An adapter writes it for a call it knows to go
 * into another language; the target is then looked for there and nowhere
 * else, however the name reads in the language of the caller.
 */
function qualifierLanguage(qualifier: string | null): string | null {
  if (qualifier === null) return null;
  const mark = qualifier.indexOf(LANGUAGE_MARK);
  return mark > 0 ? qualifier.slice(0, mark) : null;
}

/** The qualifier without the language it may name. */
function qualifierName(qualifier: string | null): string | null {
  if (qualifier === null) return null;
  const mark = qualifier.indexOf(LANGUAGE_MARK);
  return mark > 0 ? qualifier.slice(mark + LANGUAGE_MARK.length) : qualifier;
}

/** Whether the reference is written with something before its name. */
function namesReceiver(reference: StructuralReference): boolean {
  const qualifier = qualifierName(reference.targetQualifier);
  return qualifier !== null && qualifier !== reference.targetName;
}

function validTarget(reference: StructuralReference, symbol: StructuralSymbol): boolean {
  if (reference.kind === "sends_proto" || reference.kind === "handles_proto") {
    return PROTO_TARGET_KINDS.has(symbol.kind);
  }
  if (reference.kind === "reads_config") {
    if (symbol.kind === "sheet" || symbol.kind === "table") return true;
    // A table can be a module of the code that reads it, `data_skill`. What
    // `Config.Skill` names is kept in `Config`: a class `Skill` is not it.
    return CONFIG_TARGET_KINDS.has(symbol.kind) &&
      languageFamily(symbol.path) === languageFamily(reference.path) &&
      configTableIn(qualifierName(reference.targetQualifier) ?? "") === null;
  }
  const language = qualifierLanguage(reference.targetQualifier);
  if (
    language === null
      ? !nameReaches(reference.path, symbol.path)
      : languageFamily(symbol.path) !== language
  ) {
    return false;
  }
  switch (reference.kind) {
    case "call":
      return CALL_TARGET_KINDS.has(symbol.kind);
    case "hotfixes":
      return HOTFIX_TARGET_KINDS.has(symbol.kind);
    case "invoke":
      // A Lua class is a table. A call written with a receiver, `view:Scale()`,
      // calls a method of that receiver and never a class named `Scale`.
      return INVOKE_TARGET_KINDS.has(symbol.kind) &&
        !(symbol.kind === "class" && languageFamily(symbol.path) === "lua" && namesReceiver(reference));
    case "construct":
      return CONSTRUCT_TARGET_KINDS.has(symbol.kind);
    case "extends":
    case "implements":
      return TYPE_TARGET_KINDS.has(symbol.kind) ||
        (reference.kind === "implements" && languageFamily(symbol.path) === "erl" && symbol.kind === "module");
    case "import":
      return IMPORT_TARGET_KINDS.has(symbol.kind);
    case "references":
      return CROSS_LAYER_TARGET_KINDS.has(symbol.kind);
  }
}

function acceptsArguments(reference: StructuralReference, symbol: StructuralSymbol): boolean {
  if (reference.argumentCount === null || symbol.callArity === null) return true;
  return reference.argumentCount >= symbol.callArity.min &&
    (symbol.callArity.max === null || reference.argumentCount <= symbol.callArity.max);
}

/**
 * Whether a call that passes fewer arguments than the declaration has
 * parameters may still mean it. Lua fills a parameter that gets no argument
 * with nil, and optional trailing parameters are written exactly so.
 */
function acceptsFewerArguments(reference: StructuralReference, symbol: StructuralSymbol): boolean {
  return languageFamily(symbol.path) === "lua" &&
    reference.argumentCount !== null &&
    symbol.callArity !== null &&
    reference.argumentCount < symbol.callArity.min;
}

/**
 * Whether a declaration answers a reference: by its name, its kind, and the
 * arguments it takes. Where several do, the reference leads to none of them.
 */
export function answersReference(reference: StructuralReference, symbol: StructuralSymbol): boolean {
  return symbol.name === reference.targetName &&
    validTarget(reference, symbol) &&
    (acceptsArguments(reference, symbol) || acceptsFewerArguments(reference, symbol));
}

interface Selection {
  target: StructuralSymbol | null;
  ambiguous: boolean;
}

/** The directories that two repository-relative paths share from the root. */
function sharedDirectories(left: string, right: string): number {
  let shared = 0;
  let from = 0;
  for (;;) {
    const end = left.indexOf("/", from);
    if (end < 0 || right.indexOf("/", from) !== end) return shared;
    if (left.slice(from, end) !== right.slice(from, end)) return shared;
    shared += 1;
    from = end + 1;
  }
}

/**
 * The declarations without the copies that lie farther from the reference.
 *
 * A tree may hold some of its source twice: a vendored copy, an external of
 * the same directory, a second project that mirrors the first. A copy has the
 * kind, the qualified name, and the file name of its original, which no two
 * parts of a partial type and no two unrelated declarations share. Code is
 * built against the copy that lies with it, so of several copies the one
 * whose path shares the most directories with the file of the reference is
 * the one that is meant. Copies that are equally near all stay, and the
 * reference is then as ambiguous as it was.
 */
function withoutFartherCopies(
  reference: StructuralReference,
  symbols: StructuralSymbol[],
): StructuralSymbol[] {
  if (symbols.length < 2) return symbols;
  const copies = new Map<string, StructuralSymbol[]>();
  for (const symbol of symbols) {
    const file = symbol.path.slice(symbol.path.lastIndexOf("/") + 1);
    const key = `${symbol.kind}\n${symbol.qualifiedName}\n${file}`;
    const group = copies.get(key);
    if (group === undefined) copies.set(key, [symbol]);
    else group.push(symbol);
  }
  if (copies.size === symbols.length) return symbols;
  const kept: StructuralSymbol[] = [];
  for (const group of copies.values()) {
    // Where the copies of this declaration start among the kept ones.
    const first = kept.length;
    let nearest = -1;
    for (const symbol of group) {
      const shared = sharedDirectories(reference.path, symbol.path);
      if (shared > nearest) {
        nearest = shared;
        kept.length = first;
      }
      if (shared === nearest) kept.push(symbol);
    }
  }
  return kept;
}

function selectUnique(
  reference: StructuralReference,
  values: readonly StructuralSymbol[],
  fewerArguments = true,
): Selection {
  const takes = values.filter(
    (symbol) =>
      validTarget(reference, symbol) &&
      (acceptsArguments(reference, symbol) ||
        (fewerArguments && acceptsFewerArguments(reference, symbol))),
  );
  // A declaration in the caller's own language is the nearer one. Lua reaches
  // the host by name only for a name that no Lua declaration answers.
  const family = languageFamily(reference.path);
  const own = takes.filter((symbol) => languageFamily(symbol.path) === family);
  const pool = own.length > 0 ? own : takes;
  // A declaration that takes exactly these arguments is chosen before one
  // that would have some of its parameters left out.
  const exact = pool.filter((symbol) => acceptsArguments(reference, symbol));
  const allowed = withoutFartherCopies(reference, exact.length > 0 ? exact : pool);
  if (allowed.length > 1 && allowed.every((symbol) => symbol.partial)) {
    const identities = new Set(
      allowed.map((symbol) => `${symbol.kind}:${symbol.qualifiedName}`),
    );
    if (identities.size === 1) {
      return {
        target: [...allowed].sort((left, right) => left.id.localeCompare(right.id))[0] ?? null,
        ambiguous: false,
      };
    }
  }
  return {
    target: allowed.length === 1 ? allowed[0] ?? null : null,
    ambiguous: allowed.length > 1,
  };
}

function qualifierSuffixes(qualifiedName: string): string[] {
  const parts = qualifiedName.split(".");
  const values: string[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    values.push(parts.slice(index).join("."));
  }
  return values;
}

/**
 * Visits the qualified names that scoped resolution probes for a reference,
 * innermost scope first, until the visitor returns true.
 */
function visitScopedQualifiedNames(
  reference: StructuralReference,
  lookup: SymbolLookup,
  visit: (qualifiedName: string) => boolean,
): void {
  let scope = lookup.symbolById(reference.ownerSymbolId);
  while (scope !== undefined) {
    if (visit(`${scope.qualifiedName}.${reference.targetName}`)) return;
    const parts = scope.qualifiedName.split(".");
    for (let length = parts.length - 1; length > 0; length -= 1) {
      if (visit(`${parts.slice(0, length).join(".")}.${reference.targetName}`)) return;
    }
    scope = scope.parentId === null ? undefined : lookup.symbolById(scope.parentId);
  }
}

function scopedTarget(reference: StructuralReference, lookup: SymbolLookup): Selection {
  const found: Selection = { target: null, ambiguous: false };
  visitScopedQualifiedNames(reference, lookup, (qualifiedName) => {
    const selected = selectUnique(reference, lookup.symbolsByQualifiedName(qualifiedName));
    if (selected.target !== null) {
      found.target = selected.target;
      found.ambiguous = false;
      return true;
    }
    found.ambiguous ||= selected.ambiguous;
    return false;
  });
  return found;
}

function moduleCandidates(sourcePath: string, target: string): string[] {
  if (sourcePath.endsWith(".erl") || sourcePath.endsWith(".hrl")) {
    const cleaned = target.replace(/\\/g, "/").replace(/^\/+/, "");
    const dir = dirname(sourcePath).replace(/\\/g, "/");
    const relative = dir === "." ? cleaned : posix.normalize(posix.join(dir, cleaned));
    return [...new Set([relative, cleaned, `include/${cleaned}`])];
  }
  if (sourcePath.endsWith(".lua")) {
    const modulePath = target.replace(/\\/g, "/").replace(/\./g, "/").replace(/^\/+/, "");
    return [`${modulePath}.lua`, `${modulePath}/init.lua`];
  }
  if (/\.pyi?$/.test(sourcePath)) {
    const prefix = target.match(/^\.+/)?.[0] ?? "";
    const moduleName = target.slice(prefix.length);
    let baseDirectory = prefix.length > 0 ? dirname(sourcePath).replace(/\\/g, "/") : "";
    for (let level = 1; level < prefix.length; level += 1) {
      baseDirectory = dirname(baseDirectory).replace(/\\/g, "/");
    }
    const modulePath = moduleName.replace(/\./g, "/");
    const base = posix.normalize(
      baseDirectory.length > 0 ? posix.join(baseDirectory, modulePath) : modulePath,
    );
    return [
      `${base}.py`,
      `${base}.pyi`,
      `${base}/__init__.py`,
      `${base}/__init__.pyi`,
    ];
  }
  if (!target.startsWith(".")) return [];
  const base = posix.normalize(posix.join(dirname(sourcePath).replace(/\\/g, "/"), target));
  const withoutRuntimeExtension = base.replace(/\.(?:js|mjs|cjs)$/, "");
  return [
    base,
    withoutRuntimeExtension,
    `${withoutRuntimeExtension}.ts`,
    `${withoutRuntimeExtension}.tsx`,
    `${withoutRuntimeExtension}.js`,
    `${withoutRuntimeExtension}.jsx`,
    `${withoutRuntimeExtension}/index.ts`,
    `${withoutRuntimeExtension}/index.tsx`,
    `${withoutRuntimeExtension}/index.js`,
    `${withoutRuntimeExtension}/index.jsx`,
  ];
}

/** File names that stand for their directory: `ui/index.ts` is imported as `ui`. */
const DIRECTORY_MODULES = new Set(["__init__", "index", "init"]);

/**
 * The name other files know a file by: its own up to the first dot, or that
 * of its directory when the file stands for the directory.
 */
export function moduleNameOf(path: string): string {
  const own = posix.basename(path).split(".")[0] ?? "";
  if (!DIRECTORY_MODULES.has(own)) return own;
  const directory = posix.basename(posix.dirname(path));
  return directory === "." ? own : directory;
}

/** Languages whose code names the type, module, or table a file is called after, not its path. */
const NAMED_AFTER_FILE = new Set(["cs", "erl", "lua"]);
const DECLARED_TYPE_KINDS = new Set<StructuralSymbol["kind"]>([
  ...TYPE_TARGET_KINDS,
  "enum",
  "delegate",
]);
/** References whose target is itself a type, a module, or a table. */
const NAMES_TARGET_ITSELF = new Set<StructuralReference["kind"]>(["construct", "extends", "implements"]);

/**
 * Where a qualified name stands for one declaration: in all files of a
 * language whose code names types and tables across files, which may declare
 * a part of it each, and in the one file otherwise.
 */
export function nameScopeOf(path: string): string {
  const family = languageFamily(path);
  return NAMED_AFTER_FILE.has(family) ? family : path;
}

/** Whether a name is as likely a variable, or a word of a comment, as what a file is called after. */
export function isPlainWord(name: string): boolean {
  return /^[a-z][a-z0-9]*$/.test(name);
}

/**
 * The names by which the code of other files knows what a file declares: the
 * one it is called after and, in C#, those of its top-level types, with
 * `Entry` for `EntryAttribute` as code writes it. A language that names files
 * by their paths has none, and a plain word of Lua is left out, because it
 * names a local variable as often as a table.
 */
export function declaredNamesOf(path: string, symbols: readonly StructuralSymbol[]): string[] {
  const family = languageFamily(path);
  if (!NAMED_AFTER_FILE.has(family)) return [];
  const own = moduleNameOf(path);
  if (family === "lua" && isPlainWord(own)) return [];
  if (family !== "cs") return [own];
  const types = symbols.filter((symbol) => DECLARED_TYPE_KINDS.has(symbol.kind));
  const ids = new Set(types.map((type) => type.id));
  const names = types.filter((type) => !ids.has(type.parentId ?? "")).map((type) => type.name);
  return [...new Set([own, ...names, ...names.map((name) => name.replace(/(?<=.)Attribute$/, ""))])];
}

/** Members that no project declares: those of every C# object, and the constructor of a Lua class library. */
const GIVEN_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  cs: new Set(["Equals", "GetHashCode", "GetType", "ToString"]),
  lua: new Set(["New", "new"]),
};

/** Whether every type of the file's language has the member without a declaration of its own. */
export function isGivenMember(path: string, name: string): boolean {
  return GIVEN_MEMBERS[languageFamily(path)]?.has(name) === true;
}

/** Whether a symbol is a type, or a Lua table that stands for one. */
export function isTypeSymbol(symbol: StructuralSymbol): boolean {
  return DECLARED_TYPE_KINDS.has(symbol.kind);
}

/** What a reference is written to, without the language it may name: `Bag.Open`. */
export function writtenTarget(reference: StructuralReference): string {
  return qualifierName(reference.targetQualifier) ?? reference.targetName;
}

/** How a reference names a file: by which of its names, and what is written around that. */
export interface WrittenName {
  /** Null when the reference gives the path of the file. */
  name: string | null;
  /** `Game.Bag` for `Game.Bag.Open()`: the name with all that is written in front of it. */
  whole: string;
  /** `["Open"]` for `Game.Bag.Open()`, and none for `new Bag()`. */
  members: string[];
}

/**
 * How a reference, as its file writes it, names another file: an import or a
 * link by the path, and C#, Erlang, or Lua code by one of the names that
 * `declaredNamesOf` gives for the file. Null when it does not name it.
 *
 * It is for a reference that leads nowhere. What it means, or meant before a
 * declaration was removed, can only be told from what is written.
 */
export function nameWritten(
  reference: StructuralReference,
  path: string,
  names: readonly string[],
): WrittenName | null {
  if (reference.kind === "import") {
    return moduleCandidates(reference.path, reference.targetName)
      .some((candidate) => path === candidate || path.endsWith(`/${candidate}`))
      ? { name: null, whole: reference.targetName, members: [] }
      : null;
  }
  const target = crossLayerTargetName(reference).replace(/^\.\/+/, "").split("#")[0];
  if (target === path) return { name: null, whole: path, members: [] };
  if (names.length === 0) return null;
  const language = qualifierLanguage(reference.targetQualifier);
  if (language === null ? !nameReaches(reference.path, path) : languageFamily(path) !== language) {
    return null;
  }
  // `Bag.Open()` names the type or table `Bag`, and `Open` is what it calls
  // there. Only `Bag()`, `new Bag()`, and a base class name it as the target.
  const written = qualifierName(reference.targetQualifier)?.split(/[.:]/) ?? [];
  for (let at = written.length - 2; at >= 0; at -= 1) {
    const name = written[at] ?? "";
    if (!names.includes(name)) continue;
    return { name, whole: written.slice(0, at + 1).join("."), members: written.slice(at + 1) };
  }
  const isItself = NAMES_TARGET_ITSELF.has(reference.kind) ||
    (reference.kind === "invoke" && reference.targetQualifier === null);
  return isItself && names.includes(reference.targetName)
    ? { name: reference.targetName, whole: written.join(".") || reference.targetName, members: [] }
    : null;
}

function headingSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function crossLayerTargetName(reference: StructuralReference): string {
  return reference.targetName.replace(/\\/g, "/");
}

function resolveCrossLayerTarget(reference: StructuralReference, lookup: SymbolLookup): Selection {
  const expectedLanguage = qualifierLanguage(reference.targetQualifier);
  const raw = crossLayerTargetName(reference);
  if (expectedLanguage === "config") {
    // Match exact table name or common game config naming variants:
    // `buff` -> `Buff`, `BuffTable`, `data_buff`, `cfg_buff`, `Table_Buff`.
    const stem = raw.toLowerCase();
    const pascal = stem.length > 0 ? `${stem[0]!.toUpperCase()}${stem.slice(1)}` : stem;
    const probes = [...new Set([
      raw,
      stem,
      pascal,
      `${pascal}Table`,
      `${pascal}Config`,
      `${pascal}Cfg`,
      `data_${stem}`,
      `cfg_${stem}`,
      `config_${stem}`,
      `Table_${pascal}`,
    ])];
    const matches: StructuralSymbol[] = [];
    const seen = new Set<string>();
    for (const probe of probes) {
      for (const symbol of lookup.symbolsByName(probe)) {
        if (!CONFIG_TARGET_KINDS.has(symbol.kind) || symbol.kind === "file" || seen.has(symbol.id)) continue;
        seen.add(symbol.id);
        matches.push(symbol);
      }
    }
    const sheets = matches.filter((s) => s.kind === "sheet" || s.kind === "table");
    const pool = sheets.length > 0 ? sheets : matches;
    if (pool.length === 1) return { target: pool[0] ?? null, ambiguous: false };
    if (pool.length > 1) return { target: null, ambiguous: true };
    return { target: null, ambiguous: false };
  }
  const hashIndex = raw.indexOf("#");
  const pathPart = (hashIndex >= 0 ? raw.slice(0, hashIndex) : raw).replace(/^\.\/+/, "");
  const anchor = hashIndex >= 0 ? raw.slice(hashIndex + 1) : "";
  if (expectedLanguage === null && pathPart.length > 0 && lookup.hasFile(pathPart)) {
    if (anchor.length > 0) {
      const slug = headingSlug(anchor);
      const headings = lookup.headings(pathPart).filter((symbol) =>
        symbol.name === anchor ||
        symbol.qualifiedName === anchor ||
        headingSlug(symbol.name) === slug,
      );
      if (headings.length === 1) return { target: headings[0] ?? null, ambiguous: false };
      if (headings.length > 1) return { target: null, ambiguous: true };
    }
    return { target: lookup.fileSymbol(pathPart) ?? null, ambiguous: false };
  }
  const matchesLanguage = (symbol: StructuralSymbol): boolean =>
    expectedLanguage === null || languageFamily(symbol.path) === expectedLanguage;
  const named = lookup.symbolsByName(raw).filter((symbol) =>
    CROSS_LAYER_TARGET_KINDS.has(symbol.kind) && symbol.kind !== "file" && matchesLanguage(symbol),
  );
  if (named.length === 1) return { target: named[0] ?? null, ambiguous: false };
  if (named.length > 1) return { target: null, ambiguous: true };
  const qualified = lookup.symbolsByQualifiedName(raw).filter((symbol) =>
    CROSS_LAYER_TARGET_KINDS.has(symbol.kind) && matchesLanguage(symbol),
  );
  if (qualified.length === 1) return { target: qualified[0] ?? null, ambiguous: false };
  if (qualified.length > 1) return { target: null, ambiguous: true };
  return { target: null, ambiguous: false };
}

function resolveImport(
  reference: StructuralReference,
  lookup: SymbolLookup,
): StructuralSymbol | null {
  const candidates = moduleCandidates(reference.path, reference.targetName);
  // Package and standard-library imports name no repository path.
  if (candidates.length === 0) return null;
  for (const candidate of candidates) {
    const file = lookup.fileSymbol(candidate);
    if (file !== undefined) return file;
  }
  const suffixMatches = lookup.fileSymbolsByPathSuffix(candidates);
  if (suffixMatches.length === 1) return suffixMatches[0] ?? null;
  return null;
}

/** Declarations that hold a value of a declared type. */
const VALUE_MEMBER_KINDS = new Set<StructuralSymbol["kind"]>(["field", "property", "event"]);
/** Declarations whose members a call can be made through. */
const MEMBER_HOLDER_KINDS = new Set<StructuralSymbol["kind"]>([
  "class",
  "interface",
  "struct",
  "record",
]);
/** A step of a call path that could mean more types than this is not followed. */
const PATH_FANOUT = 8;

/** The lookups a call path is followed with. */
export type MemberPathLookup = Pick<
  SymbolLookup,
  "symbolById" | "symbolsByName" | "symbolsByQualifiedName" | "symbolsByQualifiedSuffix"
>;

function inLanguageOf(reference: StructuralReference, symbol: StructuralSymbol): boolean {
  return languageFamily(symbol.path) === languageFamily(reference.path);
}

/** The qualified names of the types that a type name, as a declaration writes it, may mean. */
function typesNamed(
  reference: StructuralReference,
  name: string,
  lookup: MemberPathLookup,
): Set<string> {
  const candidates = name.includes(".")
    ? lookup.symbolsByQualifiedSuffix(name)
    : lookup.symbolsByName(name);
  const types = new Set<string>();
  for (const symbol of candidates) {
    if (MEMBER_HOLDER_KINDS.has(symbol.kind) && inLanguageOf(reference, symbol)) {
      types.add(symbol.qualifiedName);
    }
  }
  return types;
}

/** How one name of a call path led from a type to the next: through a member, or to a nested type. */
interface PathLink {
  from: string;
  member: StructuralSymbol | null;
}

/** The types one name of a call path leads to, each with the ways it was reached. */
type PathStep = Map<string, PathLink[]>;

/**
 * The types that one name leads to from each of the types: the declared type
 * of the member of that name, or the type of that name nested in it.
 */
function typesThrough(
  reference: StructuralReference,
  types: ReadonlySet<string>,
  name: string,
  lookup: MemberPathLookup,
): PathStep {
  const next: PathStep = new Map();
  const reach = (type: string, link: PathLink): void => {
    const links = next.get(type) ?? [];
    links.push(link);
    next.set(type, links);
  };
  for (const type of types) {
    for (const symbol of lookup.symbolsByQualifiedName(`${type}.${name}`)) {
      if (!inLanguageOf(reference, symbol)) continue;
      if (MEMBER_HOLDER_KINDS.has(symbol.kind)) {
        reach(symbol.qualifiedName, { from: type, member: null });
      } else if (VALUE_MEMBER_KINDS.has(symbol.kind) && symbol.valueType !== undefined) {
        for (const value of typesNamed(reference, symbol.valueType, lookup)) {
          reach(value, { from: type, member: symbol });
        }
      }
    }
  }
  return next;
}

/**
 * The declaration of the called name in the type that the names lead to from
 * the given types. With `trail`, the steps of the walk are left in it.
 */
function targetThrough(
  reference: StructuralReference,
  start: ReadonlySet<string>,
  names: readonly string[],
  lookup: MemberPathLookup,
  trail?: PathStep[],
): Selection {
  if (trail !== undefined) trail.length = 0;
  let types = start;
  for (const name of names) {
    const step = typesThrough(reference, types, name, lookup);
    trail?.push(step);
    types = new Set(step.keys());
    if (types.size === 0) return { target: null, ambiguous: false };
    if (types.size > PATH_FANOUT) return { target: null, ambiguous: true };
  }
  const candidates: StructuralSymbol[] = [];
  for (const type of types) {
    candidates.push(...lookup.symbolsByQualifiedName(`${type}.${reference.targetName}`));
  }
  return selectUnique(reference, candidates);
}

/** The qualified names of the types around the owner of a reference, innermost first. */
function enclosingTypes(reference: StructuralReference, lookup: MemberPathLookup): string[] {
  const types: string[] = [];
  let scope = lookup.symbolById(reference.ownerSymbolId);
  while (scope !== undefined) {
    if (MEMBER_HOLDER_KINDS.has(scope.kind)) types.push(scope.qualifiedName);
    scope = scope.parentId === null ? undefined : lookup.symbolById(scope.parentId);
  }
  return types;
}

/**
 * Follows a call made through members, as in `Session.Player.Bag.Clear()`:
 * each member leads to the type it is declared with, and the call is one of
 * the methods of the last type. The first name is a member of a type around
 * the call, as the language reads it, and otherwise a type; a member of the
 * enclosing type may be declared in another file of a partial type. Types are
 * found by name, as everywhere else, so the path counts only when every way
 * through it ends at one declaration.
 */
function memberPathTarget(
  reference: StructuralReference,
  path: ReceiverPath,
  lookup: MemberPathLookup,
  trail?: PathStep[],
): Selection {
  const enclosing = enclosingTypes(reference, lookup);
  if (path.fromSelf) {
    const own = enclosing[0];
    return own === undefined
      ? { target: null, ambiguous: false }
      : targetThrough(reference, new Set([own]), path.names, lookup, trail);
  }
  let ambiguous = false;
  const first = path.names[0] ?? "";
  for (const type of enclosing) {
    const declared = lookup.symbolsByQualifiedName(`${type}.${first}`).some((symbol) =>
      inLanguageOf(reference, symbol) &&
      (VALUE_MEMBER_KINDS.has(symbol.kind) || MEMBER_HOLDER_KINDS.has(symbol.kind))
    );
    if (!declared) continue;
    const found = targetThrough(reference, new Set([type]), path.names, lookup, trail);
    if (found.target !== null) return found;
    ambiguous = found.ambiguous;
    break;
  }
  // A path of one name that is a type was already looked up as `Type.Method`.
  for (let length = 1; length < path.names.length; length += 1) {
    const types = typesNamed(reference, path.names.slice(0, length).join("."), lookup);
    if (types.size === 0) continue;
    const found = targetThrough(reference, types, path.names.slice(length), lookup, trail);
    return { target: found.target, ambiguous: ambiguous || found.ambiguous };
  }
  return { target: null, ambiguous };
}

/**
 * The fields, properties, and events a call is made through on its way to the
 * symbol it resolved to, in the order the call writes them: `Player` and
 * `Bag` for `session.Player.Bag.Clear()`. A receiver that the file of the call
 * declares is not one of them: the adapter read its type there, and the path
 * starts at that type. Empty when the call names its target another way, and
 * when the path no longer leads to that symbol.
 *
 * The path is walked again by the rules that resolved it. Where a name could
 * mean several types, only the members on a way that ends at the symbol are
 * returned.
 */
export function membersOnCallPath(
  reference: StructuralReference,
  target: Pick<StructuralSymbol, "id" | "name" | "qualifiedName">,
  lookup: MemberPathLookup,
): StructuralSymbol[] {
  const path = receiverPath(reference);
  if (path === null) return [];
  const trail: PathStep[] = [];
  if (memberPathTarget(reference, path, lookup, trail).target?.id !== target.id) return [];
  const end = `.${target.name}`;
  if (!target.qualifiedName.endsWith(end)) return [];
  let wanted = new Set([target.qualifiedName.slice(0, -end.length)]);
  const members: StructuralSymbol[][] = [];
  for (const step of [...trail].reverse()) {
    const through: StructuralSymbol[] = [];
    const before = new Set<string>();
    for (const type of wanted) {
      for (const link of step.get(type) ?? []) {
        before.add(link.from);
        if (link.member !== null && !through.includes(link.member)) through.push(link.member);
      }
    }
    members.unshift(through);
    wanted = before;
  }
  return members.flat();
}

const SELF_CHAIN = /^(?:this|base|self|cls)\.[^.]+\./;

/**
 * Whether the call is made on a member of the enclosing declaration, as in
 * `self.view.run()`. Its receiver is whatever `view` holds. The declarations
 * around the call say nothing about that, and a method of the same name next
 * to the call is not the one that is called.
 */
function callsThroughMember(reference: StructuralReference): boolean {
  const qualifier = qualifierName(reference.targetQualifier);
  return qualifier !== null && SELF_CHAIN.test(qualifier);
}

function hasUnknownReceiver(reference: StructuralReference): boolean {
  const qualifier = qualifierName(reference.targetQualifier);
  const explicitlyScoped = qualifier?.startsWith("this.") === true ||
    qualifier?.startsWith("base.") === true ||
    qualifier?.startsWith("self.") === true ||
    qualifier?.startsWith("cls.") === true;
  return qualifier !== null &&
    qualifier !== reference.targetName &&
    qualifier.includes(".") &&
    !explicitlyScoped;
}

/** References that say nothing of their target but its name. */
const NAMED_ONLY = new Set<StructuralReference["kind"]>(["sends_proto", "handles_proto", "reads_config"]);

interface ReferenceResolution {
  target: StructuralSymbol | null;
  ambiguous: boolean;
  unknownReceiver: boolean;
}

/**
 * Whether C# code outside a type may mean what is declared in it by the bare
 * name. A nested type has that only where its outer type is extended:
 * `new List<int>()` is no `Shop.List`. `bases` are the types that the file of
 * the reference extends. Code inside the outer type has found it by scope,
 * unless `#if` lines made the parser lose the type that the code is in.
 */
function isNamedOutside(
  reference: StructuralReference,
  symbol: StructuralSymbol,
  lookup: SymbolLookup,
  bases: ReadonlySet<string>,
): boolean {
  if (!NAMES_TARGET_ITSELF.has(reference.kind) || languageFamily(symbol.path) !== "cs") return true;
  if (symbol.parentId === null || bases.has(symbol.qualifiedName.split(".").at(-2) ?? "")) return true;
  if (symbol.path === reference.path && enclosingTypes(reference, lookup).length === 0) return true;
  const outer = lookup.symbolById(symbol.parentId);
  return outer === undefined || !isTypeSymbol(outer);
}

function resolveReference(
  reference: StructuralReference,
  lookup: SymbolLookup,
  luaClassDependencies: Set<string>,
  bases: ReadonlySet<string>,
): ReferenceResolution {
  let target: StructuralSymbol | null = null;
  let ambiguous = false;
  if (NAMED_ONLY.has(reference.kind)) {
    const named = selectUnique(reference, lookup.symbolsByName(reference.targetName));
    return { target: named.target, ambiguous: named.ambiguous, unknownReceiver: false };
  }
  if (reference.kind === "references") {
    const selected = resolveCrossLayerTarget(reference, lookup);
    target = selected.target;
    ambiguous = selected.ambiguous;
  } else if (reference.kind === "import") {
    target = resolveImport(reference, lookup);
  }
  const receiver = luaReceiverClass(reference);
  if (receiver !== null) {
    const found = luaMethodTarget(reference, receiver, lookup, luaClassDependencies);
    if (found.target !== null || found.ambiguous) return { ...found, unknownReceiver: false };
    // No table of the chain declares the method. A class can be given methods
    // from outside it: by a table that extends it in place, by the function
    // that made it, by a class below it. The call is then resolved as a call
    // on `self` was before its class was read.
    return resolveReference(asCallOnSelf(reference), lookup, luaClassDependencies, bases);
  }
  const qualifier = qualifierName(reference.targetQualifier);
  if (reference.kind !== "references" && target === null && qualifier !== null) {
    const qualifiedCandidates = lookup.symbolsByQualifiedName(qualifier);
    const localExact = selectUnique(
      reference,
      qualifiedCandidates.filter((symbol) => symbol.path === reference.path),
    );
    // A bare name means a declaration in a scope around the reference before
    // one of that name outside every namespace, as the languages read it.
    const inScope = localExact.target === null && qualifier === reference.targetName
      ? scopedTarget(reference, lookup).target
      : null;
    const exact = inScope === null
      ? selectUnique(reference, qualifiedCandidates)
      : { target: null, ambiguous: false };
    const suffix = localExact.target === null && inScope === null && exact.target === null
      ? selectUnique(reference, lookup.symbolsByQualifiedSuffix(qualifier))
      : { target: null, ambiguous: false };
    target = localExact.target ?? inScope ?? exact.target ?? suffix.target;
    ambiguous ||= localExact.ambiguous || exact.ambiguous || suffix.ambiguous;
  }
  // No declaration has the name the call is written with: the names before
  // the last one may be members, each leading to the type it is declared with.
  const path = target === null && !ambiguous ? receiverPath(reference) : null;
  if (path !== null) {
    const followed = memberPathTarget(reference, path, lookup);
    target = followed.target;
    ambiguous ||= followed.ambiguous;
  }
  const unknownReceiver = hasUnknownReceiver(reference);
  const throughMember = callsThroughMember(reference);
  if (reference.kind !== "references" && target === null && !unknownReceiver && !throughMember) {
    const scoped = scopedTarget(reference, lookup);
    target = scoped.target;
    ambiguous ||= scoped.ambiguous;
  }
  if (reference.kind !== "references" && target === null && !unknownReceiver) {
    // A call through a member is matched by name as before, and only by a
    // declaration that takes exactly its arguments: nothing else is known
    // about its receiver.
    const named = selectUnique(
      reference,
      lookup.symbolsByName(reference.targetName)
        .filter((symbol) => isNamedOutside(reference, symbol, lookup, bases)),
      !throughMember,
    );
    target = named.target;
    ambiguous ||= named.ambiguous;
  }
  return { target, ambiguous, unknownReceiver };
}

export interface FileResolution {
  /** The resolved target of each reference, in order; null when unresolved. */
  targets: Array<StructuralSymbol | null>;
  metrics: StructuralResolutionMetrics;
  luaClassDependencies: string[];
}

/**
 * The class of the receiver of a Lua call that the adapter read: `Shape` for
 * `self:draw()` in a method of the class `Shape`, written `lua::Shape.draw`.
 */
function luaReceiverClass(reference: StructuralReference): string | null {
  if (reference.kind !== "invoke" || qualifierLanguage(reference.targetQualifier) !== "lua") return null;
  const qualifier = qualifierName(reference.targetQualifier);
  const end = `.${reference.targetName}`;
  return qualifier !== null && qualifier.endsWith(end) ? qualifier.slice(0, -end.length) : null;
}

/** The same call as it reads when the class of its receiver is not known. */
function asCallOnSelf(reference: StructuralReference): StructuralReference {
  return { ...reference, targetQualifier: `self.${reference.targetName}` };
}

/**
 * The declarations without the ones that their own file declares again
 * further down: a Lua table keeps the function that was assigned last.
 */
function lastDeclarations(symbols: StructuralSymbol[]): StructuralSymbol[] {
  if (symbols.length < 2) return symbols;
  const last = new Map<string, StructuralSymbol>();
  for (const symbol of symbols) {
    const known = last.get(symbol.path);
    if (known === undefined || symbol.span.startLine > known.span.startLine) last.set(symbol.path, symbol);
  }
  return [...last.values()];
}

/**
 * The method that a call on the receiver of a Lua class leads to: the one the
 * class declares, and otherwise the one of the nearest class above it.
 */
function luaMethodTarget(
  reference: StructuralReference,
  receiver: string,
  lookup: SymbolLookup,
  dependencies: Set<string>,
): Selection {
  const lua = (symbol: StructuralSymbol): boolean => languageFamily(symbol.path) === "lua";
  // A table of the name in the file of the call is the one the call means:
  // two files may each keep a class in a local of the same name.
  const here = (symbols: StructuralSymbol[]): StructuralSymbol[] => {
    const own = symbols.filter((symbol) => symbol.path === reference.path);
    return own.length > 0 ? own : symbols;
  };
  const seen = new Set<string>();
  let name: string | null = receiver;
  while (name !== null && !seen.has(name)) {
    seen.add(name);
    dependencies.add(name.split(".").at(-1) ?? name);
    const members = here(lastDeclarations(
      lookup.symbolsByQualifiedName(`${name}.${reference.targetName}`)
        .filter((symbol) => lua(symbol) && symbol.kind === "method"),
    ));
    // A Lua method takes any number of arguments, so once its table is known
    // the arguments of the call do not choose another declaration.
    if (members.length > 0) return selectUnique({ ...reference, argumentCount: null }, members);
    const classes = withoutFartherCopies(reference, here(
      lookup.symbolsByQualifiedName(name).filter((symbol) => lua(symbol) && symbol.kind === "class"),
    ));
    if (classes.length !== 1) return { target: null, ambiguous: classes.length > 1 };
    const [found] = classes;
    name = found === undefined ? null : lookup.luaBaseName(found);
  }
  return { target: null, ambiguous: false };
}

/** Resolves the references of one file against a symbol lookup. */
export function resolveFileReferences(
  lookup: SymbolLookup,
  references: readonly StructuralReference[],
): FileResolution {
  const metrics: StructuralResolutionMetrics = {
    resolvedReferences: 0,
    unresolvedReferences: 0,
    ambiguousReferences: 0,
    unknownReceiverReferences: 0,
  };
  const targets: Array<StructuralSymbol | null> = [];
  const luaClassDependencies = new Set<string>();
  const bases = new Set(references
    .filter(({ kind }) => kind === "extends" || kind === "implements")
    .map((reference) => reference.targetName));
  for (const reference of references) {
    const resolved = resolveReference(reference, lookup, luaClassDependencies, bases);
    targets.push(resolved.target);
    if (resolved.target !== null) {
      metrics.resolvedReferences += 1;
      continue;
    }
    if (resolved.ambiguous) metrics.ambiguousReferences += 1;
    else metrics.unresolvedReferences += 1;
    if (resolved.unknownReceiver) metrics.unknownReceiverReferences += 1;
  }
  return { targets, metrics, luaClassDependencies: [...luaClassDependencies] };
}

/**
 * The names a lookup is asked for while these references are resolved. A
 * lookup backed by a database loads them in a few statements instead of one
 * statement per probe. A name missing from this set is still answered, only
 * more slowly, so the set does not affect the result.
 */
export function resolutionLookupKeys(
  lookup: SymbolLookup,
  references: readonly StructuralReference[],
): ResolutionLookupKeys {
  const names = new Set<string>();
  const qualifiedNames = new Set<string>();
  const qualifiedSuffixes = new Set<string>();
  for (const written of references) {
    if (written.kind === "references") {
      const raw = crossLayerTargetName(written);
      names.add(raw);
      qualifiedNames.add(raw);
      if (qualifierLanguage(written.targetQualifier) === "config") {
        const stem = raw.toLowerCase();
        const pascal = stem.length > 0 ? `${stem[0]!.toUpperCase()}${stem.slice(1)}` : stem;
        for (const variant of [
          stem,
          pascal,
          `${pascal}Table`,
          `${pascal}Config`,
          `${pascal}Cfg`,
          `data_${stem}`,
          `cfg_${stem}`,
          `config_${stem}`,
          `Table_${pascal}`,
        ]) {
          names.add(variant);
        }
      }
      continue;
    }
    if (NAMED_ONLY.has(written.kind)) {
      names.add(written.targetName);
      continue;
    }
    // A call on the receiver of a Lua class asks for the method in the class,
    // and where no class of the chain has it, for what a call on `self` asks.
    const ofClass = luaReceiverClass(written) !== null;
    const reference = ofClass ? asCallOnSelf(written) : written;
    if (ofClass) qualifiedNames.add(qualifierName(written.targetQualifier) ?? "");
    const qualifier = qualifierName(reference.targetQualifier);
    if (qualifier !== null) {
      qualifiedNames.add(qualifier);
      qualifiedSuffixes.add(qualifier);
    }
    const path = receiverPath(reference);
    if (path !== null) {
      // Where a path starts: a member of a type around the call, or a type.
      const first = path.names[0] ?? "";
      for (const type of enclosingTypes(reference, lookup)) qualifiedNames.add(`${type}.${first}`);
      if (!path.fromSelf && path.names.length > 1) names.add(first);
    }
    if (hasUnknownReceiver(reference)) continue;
    if (!callsThroughMember(reference)) {
      visitScopedQualifiedNames(reference, lookup, (qualifiedName) => {
        qualifiedNames.add(qualifiedName);
        return false;
      });
    }
    names.add(reference.targetName);
  }
  return { names, qualifiedNames, qualifiedSuffixes };
}

/** A lookup over contributions that are already in memory. */
export function createContributionLookup(
  contributions: Record<string, FileContribution>,
): SymbolLookup {
  const byName = new Map<string, StructuralSymbol[]>();
  const byQualifiedName = new Map<string, StructuralSymbol[]>();
  const byQualifiedSuffix = new Map<string, StructuralSymbol[]>();
  const byId = new Map<string, StructuralSymbol>();
  const luaBases = new Map<string, string>();
  for (const contribution of Object.values(contributions)) {
    for (const r of contribution.references) {
      if (r.kind === "extends" && r.targetQualifier?.startsWith("lua::")) {
        luaBases.set(r.ownerSymbolId, r.targetQualifier.slice(5));
      }
    }
    for (const symbol of contribution.symbols) {
      byId.set(symbol.id, symbol);
      if (symbol.kind === "file") continue;
      add(byName, symbol.name, symbol);
      add(byQualifiedName, symbol.qualifiedName, symbol);
      for (const suffix of qualifierSuffixes(symbol.qualifiedName)) {
        add(byQualifiedSuffix, suffix, symbol);
      }
    }
  }
  return {
    symbolById: (id) => byId.get(id),
    luaBaseName: (symbol) => luaBases.get(symbol.id) ?? null,
    symbolsByName: (name) => byName.get(name) ?? [],
    symbolsByQualifiedName: (qualifiedName) => byQualifiedName.get(qualifiedName) ?? [],
    symbolsByQualifiedSuffix: (suffix) => byQualifiedSuffix.get(suffix) ?? [],
    hasFile: (path) => contributions[path] !== undefined,
    fileSymbol: (path) => contributions[path]?.symbols.find((symbol) => symbol.kind === "file"),
    headings: (path) =>
      contributions[path]?.symbols.filter((symbol) => symbol.kind === "heading") ?? [],
    fileSymbolsByPathSuffix: (suffixes) =>
      Object.values(contributions)
        .filter((contribution) =>
          suffixes.some((suffix) => contribution.path.endsWith(`/${suffix}`)),
        )
        .map((contribution) => contribution.symbols.find((symbol) => symbol.kind === "file"))
        .filter((symbol): symbol is StructuralSymbol => symbol !== undefined),
  };
}

function structuralEdge(
  reference: StructuralReference,
  target: StructuralSymbol,
): StructuralEdge {
  return {
    id: `${reference.ownerSymbolId}|${reference.kind}|${target.id}|${reference.id}`,
    from: reference.ownerSymbolId,
    to: target.id,
    kind: reference.kind,
    referenceId: reference.id,
    line: reference.line,
  };
}

export interface StructuralResolutionResult {
  edges: StructuralEdge[];
  metrics: StructuralResolutionMetrics;
  metricsByFile: Record<string, StructuralResolutionMetrics>;
}

export function resolveStructuralGraph(
  contributions: Record<string, FileContribution>,
  paths?: ReadonlySet<string>,
): StructuralResolutionResult {
  const lookup = createContributionLookup(contributions);
  const edges = new Map<string, StructuralEdge>();
  const metricsByFile: Record<string, StructuralResolutionMetrics> = {};
  for (const contribution of Object.values(contributions)) {
    if (paths !== undefined && !paths.has(contribution.path)) continue;
    const resolved = resolveFileReferences(lookup, contribution.references);
    contribution.references.forEach((reference, index) => {
      const target = resolved.targets[index];
      if (target === null || target === undefined) return;
      const edge = structuralEdge(reference, target);
      edges.set(edge.id, edge);
    });
    metricsByFile[contribution.path] = resolved.metrics;
  }
  const metrics = Object.values(metricsByFile).reduce<StructuralResolutionMetrics>(
    (total, value) => ({
      resolvedReferences: total.resolvedReferences + value.resolvedReferences,
      unresolvedReferences: total.unresolvedReferences + value.unresolvedReferences,
      ambiguousReferences: total.ambiguousReferences + value.ambiguousReferences,
      unknownReceiverReferences:
        total.unknownReceiverReferences + value.unknownReceiverReferences,
    }),
    {
      resolvedReferences: 0,
      unresolvedReferences: 0,
      ambiguousReferences: 0,
      unknownReceiverReferences: 0,
    },
  );
  return {
    edges: [...edges.values()].sort((left, right) => left.id.localeCompare(right.id)),
    metrics,
    metricsByFile,
  };
}

export function resolveStructuralEdges(
  contributions: Record<string, FileContribution>,
): StructuralEdge[] {
  return resolveStructuralGraph(contributions).edges;
}
