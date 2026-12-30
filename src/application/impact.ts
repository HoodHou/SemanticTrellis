import { compileDirectoryExclusions, isPathExcludedByDirectory } from "../domain/config.js";
import { curatedContextForPaths, type CuratedPathContext } from "../domain/query.js";
import type {
  StructuralBuildMetrics,
  StructuralReference,
  StructuralReferenceKind,
  StructuralSymbol,
  StructuralSymbolKind,
} from "../domain/structural.js";
import { loadConfig, loadGraph } from "../infrastructure/project-store.js";
import { repositoryPathExists } from "../infrastructure/repository-paths.js";
import { holdsIndexedSource } from "../infrastructure/source-cache.js";
import type { IndexedFile, ReferencePage, StructuralIndexReader } from "../ports/structural-index.js";
import {
  firstLineNaming,
  firstLineNamingMember,
  withoutComments,
  type NamingLine,
} from "../structural/comments.js";
import { pathMayHaveStructure, unlistedExtension } from "../structural/freshness.js";
import {
  filesHoldingNames,
  isTableDeclared,
  namesInCode,
  openReferencesNaming,
  partsDeclaredBy,
  partsLostWith,
  referencesWithoutAnswer,
  tableKeysOf,
  tablesDeclaredBy,
  type LostPart,
  type TypePart,
} from "../structural/name-uses.js";
import {
  isPlainWord,
  isTypeSymbol,
  moduleNameOf,
  writtenTarget,
} from "../structural/resolver.js";
import { isSourceWord } from "../structural/source-evidence.js";
import { readCurrentSource } from "./indexed-source.js";
import { withStructuralIndex } from "./structure.js";

/**
 * How much review a change asks for.
 *
 * `fast` is an all-clear, so it is given only when the index holds every
 * changed file as it is on disk, the curated graph was read, neither holds
 * anything that the change touches, and no other file names what the changed
 * files declare. A file that could not be examined asks for `verify`: not
 * knowing what uses it is a finding of its own.
 */
export type PreReviewTier = "must-review" | "verify" | "fast";

export interface ImpactCaller {
  fromSymbolId: string;
  fromName: string;
  fromPath: string;
  toSymbolId: string;
  toName: string;
  kind: StructuralReferenceKind;
  line: number;
}

/** The first line of code in another file that names what a changed file declares. */
export interface ImpactMention {
  path: string;
  line: number;
  /** The declared name that the line holds. */
  name: string;
  text: string;
}

export interface ImpactHotfixRisk {
  direction: "csharp-target-hotfixed" | "lua-hotfix-edited";
  luaPath: string;
  luaSymbol: string;
  targetName: string;
  targetQualifier: string | null;
  line: number;
}

export interface ImpactProtocolTouch {
  kind: "sends_proto" | "handles_proto" | "proto_definition";
  path: string;
  ownerName: string;
  protocol: string;
  line: number;
}

export interface ImpactConfigTouch {
  kind: "reads_config" | "config_table_modified";
  path: string;
  tableName: string;
  ownerName?: string | undefined;
  codeReaderCount?: number | undefined;
}

export interface ProjectImpactReport {
  changedFiles: string[];
  indexedChangedFiles: string[];
  /** Changed files that are not on disk: deleted, renamed, or mistyped. */
  missingChangedFiles: string[];
  /** Changed files that are newer than the index, which holds what they were. */
  staleChangedFiles: string[];
  reviewTier: PreReviewTier;
  reasons: string[];
  totalUpstreamCallers: number;
  upstreamCallers: ImpactCaller[];
  totalMentions: number;
  /**
   * The files that name what the change declares and that are no callers, by
   * one line each: the type of a field, a window that is opened by its name,
   * a text. The index records no reference for such a use.
   */
  mentions: ImpactMention[];
  hotfixRisks: ImpactHotfixRisk[];
  protocolTouches: ImpactProtocolTouch[];
  configTouches: ImpactConfigTouch[];
  curatedContext: CuratedPathContext | null;
  build: StructuralBuildMetrics;
}

export interface AnalyzeImpactOptions {
  files: readonly string[];
  /** The most callers to list, and the most mentions; 40 when undefined. */
  maxCallers?: number | undefined;
  refresh?: boolean | undefined;
  repairStale?: boolean | undefined;
}

/** One thing the analysis found, with the least tier that it asks for. */
interface Finding {
  tier: PreReviewTier;
  reason: string;
}

const TIER_RANK: Readonly<Record<PreReviewTier, number>> = { fast: 0, verify: 1, "must-review": 2 };
/** Callers from which a change counts as one with a high fan-in. */
const HIGH_FAN_IN = 5;
/** Paths that one reason lists. */
const PATHS_IN_A_REASON = 5;
/** A plain word that the text of more files holds is too common to point at any of them. */
const TELLING_MENTIONS = 20;
/** Files that are read for the line that names a changed file: for one of them, and for all. */
const MENTIONS_READ = 200;
const MENTION_FILES_READ = 400;
const MENTION_CHARACTERS = 160;
/** Reads of one table that are looked at. */
const READS_OF_A_TABLE = 2_000;
/** Files whose tables code reads by name. */
const CONFIG_TABLE_FILE = /\.(?:csv|strellis\.json)$/i;

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** A word that ends as the name of a file does: `gone.lua`, and not `v1.0`. */
const ENDS_LIKE_A_FILE = /\.[A-Za-z]\w*$/;

/**
 * The changed files that one text lists, as a command line hands them over.
 *
 * Commas and line breaks separate them. A space does only where every word is
 * a file of its own: PowerShell reads an unquoted `a.ts,b.ts` as two values
 * and passes them on as `a.ts b.ts`, and a path can hold a space itself.
 */
export async function changedFilesOf(root: string, list: string): Promise<string[]> {
  const entries = list.split(/[,\r\n]+/).map((entry) => entry.trim()).filter(Boolean);
  const files = await Promise.all(entries.map(async (entry) => {
    const words = entry.split(/\s+/);
    if (words.length === 1 || await repositoryPathExists(root, entry)) return [entry];
    const own = await Promise.all(words.map(async (word) =>
      ENDS_LIKE_A_FILE.test(word) || await repositoryPathExists(root, word)));
    return own.every(Boolean) ? words : [entry];
  }));
  return files.flat();
}

/** The first items of a list and how many follow; `partial` says that there may be others. */
function listed(items: readonly string[], partial = false): string {
  const more = items.length - PATHS_IN_A_REASON;
  const rest = more > 0
    ? ` and ${partial ? "at least " : ""}${more} more`
    : partial ? " and possibly more" : "";
  return items.slice(0, PATHS_IN_A_REASON).join(", ") + rest;
}

function byPlace(left: ImpactCaller, right: ImpactCaller): number {
  return left.fromPath.localeCompare(right.fromPath) || left.line - right.line;
}

/** Everything that the index records as a user of a changed file. */
function usersIn(use: FileUse): ImpactCaller[] {
  return [...use.callers, ...use.named, ...use.readers];
}

/** The mentions of several changed files, the first one of each file that holds them, by path. */
function mentionsOf(uses: ReadonlyArray<readonly [string, FileUse]>): ImpactMention[] {
  const byFile = new Map<string, ImpactMention>();
  for (const mention of uses.flatMap(([, use]) => use.mentions)) {
    if (!byFile.has(mention.path)) byFile.set(mention.path, mention);
  }
  return [...byFile.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** What in the project configuration keeps some of the paths out of the index, in sentences. */
async function keptOutBy(root: string, paths: readonly string[]): Promise<string[]> {
  try {
    const { extensions, excludeDirectories } = (await loadConfig(root)).source;
    const unlisted = [...new Set(paths.map((path) => unlistedExtension(path, extensions)))]
      .filter((extension) => extension !== null)
      .sort();
    const rules = compileDirectoryExclusions(excludeDirectories);
    const excluded = [...new Set(paths.filter(pathMayHaveStructure).map((path) => {
      const parts = path.split("/");
      const depth = parts.findIndex((_, index) =>
        isPathExcludedByDirectory(parts.slice(0, index + 1).join("/"), rules));
      return depth < 0 ? null : parts.slice(0, depth + 1).join("/");
    }))].filter((directory) => directory !== null);
    return [
      ...(unlisted.length > 0
        ? [`The project configuration does not list ${unlisted.join(", ")} in source.extensions.`]
        : []),
      ...(excluded.length > 0
        ? [`The project configuration excludes ${listed(excluded)} in source.excludeDirectories.`]
        : []),
    ];
  } catch {
    return [];
  }
}

/** What uses one changed file, seen from the files outside the change. */
interface FileUse {
  /** Callers that an edge of the index leads from. */
  callers: ImpactCaller[];
  /** References that name the file and lead nowhere. */
  named: ImpactCaller[];
  /** Those of them that name something no declaration answers. */
  undeclared: ImpactCaller[];
  /** Code that reads a configuration table of the file. */
  readers: ImpactCaller[];
  /** More files hold references to the file than were read. */
  partial: boolean;
  /** The names that stand for the file, and the types that it declares a part of. */
  names: string[];
  parts: TypePart[];
  /** The types that other files still declare, when the file is gone. */
  lost: LostPart[];
  /** The files that hold one of these names and no caller of the file. */
  holders: IndexedFile[];
  /** The holders that name the file in their code. */
  mentions: ImpactMention[];
  /** How many holders name a type that the file declares a part of, or did, and nothing of that part. */
  besides: number;
  /** More files hold the names than were read. */
  moreMentions: boolean;
}

/** References to a changed file as its callers, with what their code writes for it. */
function callersFrom(
  reader: StructuralIndexReader,
  path: string,
  references: readonly StructuralReference[],
): ImpactCaller[] {
  const owners = reader.symbolsById([...new Set(references.map((reference) => reference.ownerSymbolId))]);
  return references.map((reference) => ({
    fromSymbolId: reference.ownerSymbolId,
    fromName: owners.get(reference.ownerSymbolId)?.qualifiedName ?? reference.path,
    fromPath: reference.path,
    toSymbolId: `${path}#file`,
    toName: reference.kind === "import" ? path : writtenTarget(reference),
    kind: reference.kind,
    line: reference.line,
  }));
}

/**
 * The configuration tables that a changed file holds. One that lost its
 * header, or is gone, is read by the name of its file.
 */
function tablesOf(path: string, symbols: readonly StructuralSymbol[], gone: boolean): string[] {
  const declared = tablesDeclaredBy(symbols);
  const named = CONFIG_TABLE_FILE.test(path) || (gone && /\.lua$/i.test(path));
  return declared.length > 0 || !named ? declared : [moduleNameOf(path)];
}

/** The reads of a configuration table of one file, and how many there are. */
function readsOf(reader: StructuralIndexReader, path: string, tableName: string): ReferencePage {
  return reader.referencesByKind(
    ["reads_config"], { tables: tableKeysOf({ path, tableName }) }, READS_OF_A_TABLE,
  );
}

/**
 * The references that name a changed file and that no edge was made from: to
 * a file that is gone, to a declaration that the change removed, or to one
 * that the index cannot follow, such as one of two with the same name.
 */
function namedCallers(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
  changed: ReadonlySet<string>,
): Pick<FileUse, "named" | "undeclared" | "partial"> {
  const { found, partial } = openReferencesNaming(reader, path, symbols, gone, changed);
  if (gone) {
    // Code reads the table and not the file, so another Lua file may make it still.
    const kept = symbols.length === 0 && /\.lua$/i.test(path)
      ? (table: string): boolean => isTableDeclared(reader, table)
      : (): boolean => false;
    found.push(...tablesOf(path, symbols, gone)
      .flatMap((table) => readsOf(reader, path, table).references)
      .filter((reference) => !changed.has(reference.path) && !kept(reference.targetName)));
  }
  const unanswered = gone ? new Set() : referencesWithoutAnswer(reader, path, symbols, found);
  const named = callersFrom(reader, path, found);
  return { named, undeclared: named.filter((_, position) => unanswered.has(found[position])), partial };
}

/**
 * The files whose text holds a name of a changed file. A plain word that is
 * no type of the file is looked for only when the file is gone, and then says
 * something only when few files hold it.
 */
function holdersOf(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
  parts: ReadonlyArray<TypePart | LostPart>,
  leaveOut: ReadonlySet<string>,
): Pick<FileUse, "names" | "holders" | "moreMentions"> {
  const own = moduleNameOf(path);
  const types = new Set(symbols.filter(isTypeSymbol).map((type) => type.name));
  const telling = namesInCode(reader, path, symbols, gone)
    .filter((name) => types.has(name) || !isPlainWord(name));
  const all = [...new Set(gone ? [own, ...telling] : telling)].filter(isSourceWord);
  const names = all.filter((name) => !parts.some((part) => part.type === name));
  const { found, partial } = filesHoldingNames(reader, all, leaveOut, MENTIONS_READ);
  if (gone && isPlainWord(own) && found.length > TELLING_MENTIONS) {
    return { names, holders: [], moreMentions: false };
  }
  return {
    names,
    // A document that speaks of a type does not depend on it, but it is out of date once the type is gone.
    holders: gone ? found : found.filter((file) => !/\.md$/i.test(file.path)),
    moreMentions: partial,
  };
}

/** The first line in the code of a file that names what another file declares of a type. */
function firstLineOfPart(path: string, code: string, part: TypePart): NamingLine | null {
  if (part.otherParts.has(path)) return firstLineNaming(code, part.ownMembers, MENTION_CHARACTERS);
  return firstLineNaming(code, [part.type], MENTION_CHARACTERS) === null
    ? null
    : firstLineNaming(code, part.members, MENTION_CHARACTERS, true);
}

/**
 * Reads the holders of every changed file and keeps those that name it in
 * their code, as they are on disk now. A name in a comment is no use of it.
 */
async function readMentions(root: string, uses: Iterable<FileUse>): Promise<void> {
  const wanted = new Map<string, { file: IndexedFile; uses: FileUse[] }>();
  for (const use of uses) {
    for (const file of use.holders) {
      const known = wanted.get(file.path);
      if (known !== undefined) known.uses.push(use);
      else if (wanted.size < MENTION_FILES_READ) wanted.set(file.path, { file, uses: [use] });
      else use.moreMentions = true;
    }
  }
  const read = await Promise.all([...wanted.values()].map(async ({ file, uses: naming }) => {
    const source = await readCurrentSource(root, file.path, file.hash);
    return { file, source, naming };
  }));
  for (const { file, source, naming } of read) {
    if (source === null) continue;
    const code = withoutComments(file.path, source);
    for (const use of naming) {
      let found = firstLineNaming(code, use.names, MENTION_CHARACTERS);
      for (const part of use.parts) found ??= firstLineOfPart(file.path, code, part);
      for (const { type, has } of use.lost) {
        found ??= firstLineNamingMember(code, type, (member) => !has(member), MENTION_CHARACTERS);
      }
      if (found !== null) {
        use.mentions.push({ path: file.path, ...found });
        continue;
      }
      const types = [...use.parts, ...use.lost.filter((part) => !part.declaredIn.includes(file.path))]
        .map((part) => part.type);
      if (firstLineNaming(code, types, MENTION_CHARACTERS) !== null) use.besides += 1;
    }
  }
}

/** The types that other files declare too, whether the changed file is there or gone. */
function splitTypesOf(use: FileUse): Array<TypePart | LostPart> {
  return [...use.parts, ...use.lost];
}

/** What the index and the curated graph hold about a change. */
interface ChangeAnalysis {
  indexedChangedFiles: string[];
  /** Changed files with syntax that the parser could not read. */
  unreadableFiles: string[];
  /** The use of every changed file that the index holds or that is gone. */
  uses: Map<string, FileUse>;
  hotfixRisks: ImpactHotfixRisk[];
  protocolTouches: ImpactProtocolTouch[];
  configTouches: ImpactConfigTouch[];
}

/** Symbols of a protocol definition that code on both sides of it relies on. */
const PROTOCOL_KINDS: ReadonlySet<StructuralSymbolKind> = new Set(["record", "enum", "interface", "method"]);

/** Adds a value once for each key. */
function onceFor<T>(into: T[]): (key: string, value: () => T) => void {
  const seen = new Set<string>();
  return (key, value) => {
    if (seen.has(key)) return;
    seen.add(key);
    into.push(value());
  };
}

function analyzeChange(
  reader: StructuralIndexReader,
  changedFiles: readonly string[],
  missing: ReadonlySet<string>,
): ChangeAnalysis {
  const changed = new Set(changedFiles);
  const analysis: ChangeAnalysis = {
    indexedChangedFiles: [],
    unreadableFiles: [],
    uses: new Map(),
    hotfixRisks: [],
    protocolTouches: [],
    configTouches: [],
  };
  const addHotfix = onceFor(analysis.hotfixRisks);
  const addProtocol = onceFor(analysis.protocolTouches);
  const addConfig = onceFor(analysis.configTouches);
  const symbolsOf = new Map<string, StructuralSymbol[]>();
  const symbolById = new Map<string, StructuralSymbol>();
  const readersOf = new Map<string, ImpactCaller[]>();
  const readsMet = new Set<string>();

  for (const path of changedFiles) {
    const contribution = reader.contribution(path);
    if (contribution === null) continue;
    analysis.indexedChangedFiles.push(path);
    if (contribution.diagnostics.length > 0) analysis.unreadableFiles.push(path);
    symbolsOf.set(path, contribution.symbols);
    for (const symbol of contribution.symbols) symbolById.set(symbol.id, symbol);

    const addDefinition = (ownerName: string, protocol: string, line: number): void =>
      addProtocol(`proto_definition|${path}|${protocol}`, () =>
        ({ kind: "proto_definition", path, ownerName, protocol, line }));
    if (contribution.language === "proto") {
      const definitions = contribution.symbols.filter((symbol) => PROTOCOL_KINDS.has(symbol.kind));
      for (const symbol of definitions) {
        addDefinition(symbol.qualifiedName, symbol.name, symbol.span.startLine);
      }
      // Its options and imports are a part of the protocol too.
      if (definitions.length === 0) addDefinition(path, moduleNameOf(path), 1);
    }

    for (const tableName of tablesOf(path, contribution.symbols, missing.has(path))) {
      const { references, total } = readsOf(reader, path, tableName);
      addConfig(`config_table_modified|${path}|${tableName}`, () =>
        ({ kind: "config_table_modified", path, tableName, codeReaderCount: total }));
      // The sheets of one workbook are often read by one name: a read counts once.
      const fresh = references.filter((reference) => !changed.has(reference.path) && !readsMet.has(reference.id));
      for (const reference of fresh) readsMet.add(reference.id);
      readersOf.set(path, [...readersOf.get(path) ?? [], ...callersFrom(reader, path, fresh)]);
    }

    for (const reference of contribution.references) {
      const ownerName = symbolById.get(reference.ownerSymbolId)?.qualifiedName ?? reference.ownerSymbolId;
      const { kind, targetName, targetQualifier, line } = reference;
      if (kind === "hotfixes") {
        addHotfix(`lua|${path}|${targetQualifier ?? targetName}|${line}`, () => ({
          direction: "lua-hotfix-edited",
          luaPath: path,
          luaSymbol: ownerName,
          targetName,
          targetQualifier,
          line,
        }));
      } else if (kind === "sends_proto" || kind === "handles_proto") {
        addProtocol(`${kind}|${path}|${targetName}|${line}`, () =>
          ({ kind, path, ownerName, protocol: targetName, line }));
      } else if (kind === "reads_config") {
        addConfig(`reads_config|${path}|${targetName}`, () =>
          ({ kind, path, tableName: targetName, ownerName }));
      }
    }
  }

  for (const path of changedFiles) {
    const gone = missing.has(path);
    if (!symbolsOf.has(path) && !gone) continue;
    const symbols = symbolsOf.get(path) ?? [];
    analysis.uses.set(path, {
      callers: [],
      ...namedCallers(reader, path, symbols, gone, changed),
      // Those of a table that is gone are among the named callers.
      readers: gone ? [] : readersOf.get(path) ?? [],
      names: [],
      parts: gone ? [] : partsDeclaredBy(reader, path, symbols),
      lost: gone ? partsLostWith(reader, path, symbols, missing) : [],
      holders: [],
      mentions: [],
      besides: 0,
      moreMentions: false,
    });
  }

  // An index that was not refreshed since a file went still holds its callers.
  const edges = symbolById.size > 0 ? reader.edgesTo([...symbolById.keys()]) : [];
  const owners = reader.symbolsById([...new Set(edges.map((edge) => edge.from))]);
  const seenEdges = new Set<string>();
  for (const edge of edges) {
    const from = owners.get(edge.from);
    const to = symbolById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (edge.kind === "hotfixes") {
      addHotfix(`cs|${from.path}|${to.qualifiedName}|${edge.line}`, () => ({
        direction: "csharp-target-hotfixed",
        luaPath: from.path,
        luaSymbol: from.qualifiedName,
        targetName: to.qualifiedName,
        targetQualifier: `cs::${to.qualifiedName}`,
        line: edge.line,
      }));
    }
    const key = `${edge.from}|${edge.to}|${edge.kind}|${edge.line}`;
    const use = analysis.uses.get(to.path);
    if (use === undefined || changed.has(from.path) || seenEdges.has(key)) continue;
    // `using Items = Game.Items;` leads to one of the files that declare the
    // type. Which of them the code uses is said by what it names of the type.
    if (edge.kind === "import" && splitTypesOf(use).some((part) => part.type === to.name)) continue;
    seenEdges.add(key);
    use.callers.push({
      fromSymbolId: edge.from,
      fromName: from.qualifiedName,
      fromPath: from.path,
      toSymbolId: edge.to,
      toName: to.qualifiedName,
      kind: edge.kind,
      line: edge.line,
    });
  }

  for (const [path, use] of analysis.uses) {
    // A hotfix of a member that the change removed leads nowhere any more.
    for (const caller of use.named) {
      if (caller.kind !== "hotfixes") continue;
      addHotfix(`cs|${caller.fromPath}|${caller.toName}|${caller.line}`, () => ({
        direction: "csharp-target-hotfixed",
        luaPath: caller.fromPath,
        luaSymbol: caller.fromName,
        targetName: caller.toName,
        targetQualifier: `cs::${caller.toName}`,
        line: caller.line,
      }));
    }
    const known = new Set([...changed, ...usersIn(use).map((caller) => caller.fromPath)]);
    const symbols = symbolsOf.get(path) ?? [];
    Object.assign(use, holdersOf(reader, path, symbols, missing.has(path), splitTypesOf(use), known));
  }
  return analysis;
}

/**
 * Computes a deterministic pre-review impact and architecture compliance report
 * for a set of changed repository-relative files: upstream callers, other
 * files that name what changed, Lua hotfix overrides, protocol/config touches,
 * locked curated nodes, invariants, and governing skills.
 *
 * What the index cannot say about a changed file is a part of the report: one
 * that is gone is answered for by what still names it, and one that the index
 * does not hold, or holds as it was, is named as not examined.
 */
export async function analyzeProjectImpact(
  root: string,
  options: AnalyzeImpactOptions,
): Promise<ProjectImpactReport> {
  const changedFiles = [...new Set(options.files.map(normalizePath).filter(Boolean))];
  if (changedFiles.length === 0) throw new Error("Impact needs at least one changed file.");
  const maxCallers = Math.max(1, Math.min(200, Math.floor(options.maxCallers ?? 40)));

  return withStructuralIndex(
    root,
    { refresh: options.refresh === true, repairStale: options.repairStale !== false },
    async (reader, build) => {
      const findings: Finding[] = [];
      const find = (tier: PreReviewTier, reason: string): void => {
        findings.push({ tier, reason });
      };
      let curatedContext: CuratedPathContext | null = null;
      try {
        const graph = await loadGraph(root);
        curatedContext = curatedContextForPaths(graph, changedFiles);
      } catch (error) {
        find(
          "verify",
          "The curated graph could not be read, so locked nodes and invariants were not checked: " +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      const onDisk = await Promise.all(changedFiles.map(async (path) => {
        if (!await repositoryPathExists(root, path)) return "missing";
        const indexed = reader.file(path);
        return indexed === null || await holdsIndexedSource(root, indexed) ? "present" : "newer";
      }));
      const missingChangedFiles = changedFiles.filter((_, position) => onDisk[position] === "missing");
      const staleChangedFiles = changedFiles.filter((_, position) => onDisk[position] === "newer");
      const missing = new Set(missingChangedFiles);
      const analyzed = reader.snapshot(() => analyzeChange(reader, changedFiles, missing));
      await readMentions(root, analyzed.uses.values());

      const usesOf = (gone: boolean): Array<[string, FileUse]> =>
        [...analyzed.uses].filter(([path]) => missing.has(path) === gone);
      const isUsed = ([, use]: [string, FileUse]): boolean => usersIn(use).length > 0;

      const missingInUse = usesOf(true).filter(isUsed);
      for (const [path, use] of missingInUse.slice(0, PATHS_IN_A_REASON)) {
        const callers = usersIn(use);
        const files = new Set(callers.map((caller) => caller.fromPath)).size;
        find(
          "must-review",
          `${path} is not on disk any more, but ${use.partial ? "at least " : ""}${callers.length} ` +
            `reference(s) in ${files} other file(s) still refer to it.`,
        );
      }
      if (missingInUse.length > PATHS_IN_A_REASON) {
        find(
          "must-review",
          `References still refer to ${missingInUse.length - PATHS_IN_A_REASON} more changed file(s) that are not on disk.`,
        );
      }

      const lockedNodes = (curatedContext?.nodes ?? []).filter((n) => n.locked);
      const openNodes = (curatedContext?.nodes ?? []).filter((n) => !n.locked);
      const invariants = curatedContext?.invariants ?? [];
      if (lockedNodes.length > 0) {
        find("must-review", `Touched locked architecture node(s): ${lockedNodes.map((n) => n.name).join(", ")}.`);
      }
      if (invariants.length > 0) {
        find(
          "must-review",
          `Subject to ${invariants.length} architectural invariant(s): ${invariants.map((i) => i.name).join(", ")}.`,
        );
      }
      if (analyzed.hotfixRisks.length > 0) {
        find("must-review", `Intersects ${analyzed.hotfixRisks.length} xLua hotfix override boundary(ies).`);
      }
      if (analyzed.protocolTouches.length > 0) {
        find(
          "must-review",
          `Touches ${analyzed.protocolTouches.length} protocol anchor(s): ${[...new Set(analyzed.protocolTouches.map((p) => p.protocol))].slice(0, 5).join(", ")}.`,
        );
      }
      const modifiedConfigsWithReaders = analyzed.configTouches.filter(
        (c) => c.kind === "config_table_modified" && (c.codeReaderCount ?? 0) > 0,
      );
      const otherConfigs = analyzed.configTouches.filter((c) => !modifiedConfigsWithReaders.includes(c));
      if (modifiedConfigsWithReaders.length > 0) {
        find(
          "must-review",
          `Modifies configuration table(s) actively read by code: ${listed(modifiedConfigsWithReaders.map((c) => c.tableName))}.`,
        );
      }

      const present = usesOf(false);
      const undeclared = present.flatMap(([, use]) => use.undeclared).sort(byPlace);
      const callers = present.flatMap(([, use]) => [...use.callers, ...use.named]).sort(byPlace);
      if (callers.length > 0) {
        const partial = present.some((entry) => isUsed(entry) && entry[1].partial);
        const many = callers.length >= HIGH_FAN_IN;
        find(
          many ? "must-review" : "verify",
          `${many ? "High fan-in: " : ""}${partial ? "at least " : ""}${callers.length} ` +
            `external ${many ? "callers depend" : "caller(s) depend"} on changed symbols.` +
            (undeclared.length > 0
              ? ` ${undeclared.length} of them name what the index holds no declaration for; ` +
                `check that the change did not remove it: ${listed([...new Set(undeclared.map((caller) => caller.toName))])}.`
              : ""),
        );
      }
      if (otherConfigs.length > 0) {
        find(
          "verify",
          `Touches configuration table(s): ${listed([...new Set(otherConfigs.map((c) => c.tableName))])}.`,
        );
      }
      if (openNodes.length > 0) {
        find("verify", `Covered by curated node(s): ${openNodes.map((n) => n.name).join(", ")}.`);
      }
      if (curatedContext !== null && curatedContext.skills.length > 0) {
        find("verify", `Governed by skill(s): ${curatedContext.skills.join(", ")}.`);
      }
      const upstreamCallers = [
        ...missingInUse.flatMap(([, use]) => usersIn(use)).sort(byPlace),
        ...present.flatMap(([, use]) => usersIn(use)).sort(byPlace),
      ];
      const calling = new Set(upstreamCallers.map((caller) => caller.fromPath));
      const besideCallers = (uses: Array<[string, FileUse]>): ImpactMention[] =>
        mentionsOf(uses).filter((mention) => !calling.has(mention.path));
      const onlyMentioned = present.filter((entry) => !isUsed(entry) && entry[1].mentions.length > 0);
      if (onlyMentioned.length > 0) {
        find(
          "verify",
          `${onlyMentioned.length} changed file(s) have no recorded caller, but other files hold their names: ` +
            `${listed(
              mentionsOf(onlyMentioned).map((mention) => mention.path),
              onlyMentioned.some(([, use]) => use.moreMentions),
            )}.`,
        );
      }
      const mentions = besideCallers([...analyzed.uses]);
      const used = [...analyzed.uses].filter(isUsed);
      const naming = besideCallers(used).map((mention) => mention.path);
      if (naming.length > 0) {
        const partial = used.some(([, use]) => use.moreMentions);
        find(
          "verify",
          `${partial ? "At least " : ""}${naming.length} other file(s) name what the change declares, ` +
            `where the index holds no reference: ${listed(naming, partial)}.`,
        );
      }

      const besides = present.filter((entry) =>
        !isUsed(entry) && entry[1].mentions.length === 0 && entry[1].besides > 0);
      if (besides.length > 0) {
        find(
          "verify",
          `Other files name the type that ${besides.length} changed file(s) declare a part of, and nothing that is ` +
            "in the part now; check that the change did not remove what they use: " +
            `${listed(besides.map(([path]) => path))}.`,
        );
      }

      // What could not be examined. None of it may pass for an all-clear.
      const unread = present.filter(([, use]) =>
        use.moreMentions && use.mentions.length === 0 && use.besides === 0);
      if (unread.length > 0) {
        find(
          "verify",
          `The names of ${unread.length} changed file(s) are in the text of more files than were read, ` +
            `and none of those read holds them in its code: ${listed(unread.map(([path]) => path))}.`,
        );
      }
      const missingUnused = usesOf(true).filter((entry) => !isUsed(entry));
      if (missingUnused.length > 0) {
        const holding = mentionsOf(missingUnused).map((mention) => mention.path);
        const partial = missingUnused.some(([, use]) => use.moreMentions);
        find(
          "verify",
          `${missingUnused.length} changed file(s) are not on disk (deleted, renamed, mistyped, or not checked out), ` +
            `and no indexed reference names them: ${listed(missingUnused.map(([path]) => path))}. ` +
            "Code that uses them by another name is not found." +
            (holding.length > 0 ? ` The name is still in the text of ${listed(holding, partial)}.` : ""),
        );
      }
      const cutTypes = usesOf(true).filter(([, use]) => use.lost.length > 0);
      if (cutTypes.length > 0) {
        const lost = cutTypes.flatMap(([, use]) => use.lost);
        const declaring = [...new Set(lost.flatMap((part) => part.declaredIn))].sort();
        const besides = cutTypes.reduce((total, [, use]) => total + use.besides, 0);
        const partial = cutTypes.some(([, use]) => use.moreMentions);
        find(
          "verify",
          `${declaring.length} other file(s) still declare ${listed([...new Set(lost.map((part) => part.type))])}, ` +
            "a part of which is gone, and can use that without naming the type: " +
            `${listed(declaring)}.` +
            (besides > 0
              ? ` ${partial ? "At least " : ""}${besides} more file(s) name the type and no member that is gone.`
              : ""),
        );
      }
      if (staleChangedFiles.length > 0) {
        find(
          "verify",
          `The index is older than ${staleChangedFiles.length} changed file(s), ` +
            `so what they hold now was not examined: ${listed(staleChangedFiles)}.`,
        );
      }
      const indexed = new Set(analyzed.indexedChangedFiles);
      const unexamined = changedFiles.filter((path) => !indexed.has(path) && !missing.has(path));
      if (unexamined.length > 0) {
        const keptOut = await keptOutBy(root, unexamined);
        find(
          "verify",
          `${unexamined.length} changed file(s) are not in the index, so what depends on them is not known: ` +
            [`${listed(unexamined)}.`, ...keptOut].join(" "),
        );
      }
      if (analyzed.unreadableFiles.length > 0) {
        find(
          "verify",
          `${analyzed.unreadableFiles.length} changed file(s) hold syntax the parser could not read, ` +
            `so some of their symbols may be missing: ${listed(analyzed.unreadableFiles)}.`,
        );
      }
      if (findings.length === 0 && changedFiles.length > 2) {
        find("verify", `Changes ${changedFiles.length} files at once.`);
      }

      // The gravest first; findings of one tier keep their order.
      findings.sort((left, right) => TIER_RANK[right.tier] - TIER_RANK[left.tier]);
      return {
        changedFiles,
        indexedChangedFiles: analyzed.indexedChangedFiles,
        missingChangedFiles,
        staleChangedFiles,
        reviewTier: findings[0]?.tier ?? "fast",
        reasons: findings.length > 0
          ? findings.map((finding) => finding.reason)
          : ["Isolated change with no external callers, hotfix hooks, protocols, or locked architecture nodes."],
        totalUpstreamCallers: upstreamCallers.length,
        upstreamCallers: upstreamCallers.slice(0, maxCallers),
        totalMentions: mentions.length,
        mentions: mentions.slice(0, maxCallers),
        hotfixRisks: analyzed.hotfixRisks,
        protocolTouches: analyzed.protocolTouches,
        configTouches: analyzed.configTouches,
        curatedContext,
        build,
      };
    },
  );
}
