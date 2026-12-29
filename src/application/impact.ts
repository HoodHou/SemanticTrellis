import { curatedContextForPaths, type CuratedPathContext } from "../domain/query.js";
import type {
  StructuralBuildMetrics,
  StructuralReferenceKind,
  StructuralSymbol,
  StructuralSymbolKind,
} from "../domain/structural.js";
import { loadConfig, loadGraph } from "../infrastructure/project-store.js";
import { repositoryPathExists } from "../infrastructure/repository-paths.js";
import { holdsIndexedSource } from "../infrastructure/source-cache.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import { unlistedExtension } from "../structural/freshness.js";
import { filesHoldingNames, openReferencesNaming } from "../structural/name-uses.js";
import { declaredNamesOf, moduleNameOf, writtenTarget } from "../structural/resolver.js";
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
  hotfixRisks: ImpactHotfixRisk[];
  protocolTouches: ImpactProtocolTouch[];
  configTouches: ImpactConfigTouch[];
  curatedContext: CuratedPathContext | null;
  build: StructuralBuildMetrics;
}

export interface AnalyzeImpactOptions {
  files: readonly string[];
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
/** A name that the text of more files holds is too common to point at any of them. */
const TELLING_MENTIONS = 20;
/** A word as likely to stand for something else, in code and comments, as for a file. */
const PLAIN_WORD = /^[a-z][a-z0-9]*$/;
/** Files whose tables code reads by name. */
const CONFIG_TABLE_FILE = /\.(?:csv|strellis\.json)$/i;

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function listed(items: readonly string[], partial = false): string {
  const more = items.length - PATHS_IN_A_REASON;
  return items.slice(0, PATHS_IN_A_REASON).join(", ") +
    (more > 0 ? ` and ${partial ? "at least " : ""}${more} more` : "");
}

function byPlace(left: ImpactCaller, right: ImpactCaller): number {
  return left.fromPath.localeCompare(right.fromPath) || left.line - right.line;
}

/** The extensions of the paths that only the project configuration keeps out of the index. */
async function unlistedExtensions(root: string, paths: readonly string[]): Promise<string[]> {
  try {
    const { extensions } = (await loadConfig(root)).source;
    return [...new Set(paths.map((path) => unlistedExtension(path, extensions)))]
      .filter((extension) => extension !== null)
      .sort();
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
  /** Files whose text holds the name of the file. Looked up when it has no caller. */
  mentions: string[];
  /** More files hold the names than were read. */
  partial: boolean;
}

/**
 * The references that name a changed file and that no edge was made from: to
 * a file that is gone, to a declaration that the change removed, or to one
 * that the index cannot follow, such as an inherited method.
 */
function namedCallers(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
  changed: ReadonlySet<string>,
): Pick<FileUse, "named" | "partial"> {
  const declared = declaredNamesOf(path, symbols);
  // An import names a file by its path, and one that is on disk is resolved.
  const names = gone ? [...new Set([moduleNameOf(path), ...declared])] : declared;
  const { found, partial } = openReferencesNaming(reader, path, names, declared, changed);
  if (gone && CONFIG_TABLE_FILE.test(path)) {
    // Code names a table in a letter case of its own.
    const table = moduleNameOf(path).toLowerCase();
    found.push(...reader.referencesByKind(["reads_config"], table).filter((reference) =>
      reference.targetName.toLowerCase() === table && !changed.has(reference.path)));
  }
  const owners = reader.symbolsById([...new Set(found.map((reference) => reference.ownerSymbolId))]);
  return {
    named: found.map((reference) => ({
      fromSymbolId: reference.ownerSymbolId,
      fromName: owners.get(reference.ownerSymbolId)?.qualifiedName ?? reference.path,
      fromPath: reference.path,
      toSymbolId: `${path}#file`,
      toName: reference.kind === "import" ? path : writtenTarget(reference),
      kind: reference.kind,
      line: reference.line,
    })),
    partial,
  };
}

/** The files whose text names a changed file that has no caller. */
function mentionsOf(
  reader: StructuralIndexReader,
  path: string,
  symbols: readonly StructuralSymbol[],
  gone: boolean,
  changed: ReadonlySet<string>,
): Pick<FileUse, "mentions" | "partial"> {
  if (gone) {
    const { found } = filesHoldingNames(reader, [moduleNameOf(path)], changed);
    return { mentions: found.length > TELLING_MENTIONS ? [] : found, partial: false };
  }
  const names = declaredNamesOf(path, symbols).filter((name) => !PLAIN_WORD.test(name));
  const { found, partial } = filesHoldingNames(reader, names, changed);
  // A document that speaks of a type does not depend on it.
  return { mentions: found.filter((other) => !/\.md$/i.test(other)), partial };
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

    const tables = contribution.symbols
      .filter((symbol) => symbol.kind === "sheet" || symbol.kind === "table")
      .map((symbol) => symbol.name);
    // A table that lost its header is read by the name of its file.
    if (tables.length === 0 && CONFIG_TABLE_FILE.test(path)) tables.push(moduleNameOf(path));
    for (const tableName of tables) {
      addConfig(`config_table_modified|${path}|${tableName}`, () => ({
        kind: "config_table_modified",
        path,
        tableName,
        codeReaderCount: reader.referencesByKind(["reads_config"], tableName, 100).length,
      }));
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
    if (!symbolsOf.has(path) && !missing.has(path)) continue;
    const { named, partial } = namedCallers(reader, path, symbolsOf.get(path) ?? [], missing.has(path), changed);
    analysis.uses.set(path, { callers: [], named, mentions: [], partial });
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
    if (changed.has(from.path) || seenEdges.has(key)) continue;
    seenEdges.add(key);
    analysis.uses.get(to.path)?.callers.push({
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
    if (use.callers.length + use.named.length > 0) continue;
    Object.assign(use, mentionsOf(reader, path, symbolsOf.get(path) ?? [], missing.has(path), changed));
  }
  return analysis;
}

/**
 * Computes a deterministic pre-review impact and architecture compliance report
 * for a set of changed repository-relative files: upstream callers, Lua hotfix
 * overrides, protocol/config touches, locked curated nodes, invariants, and
 * governing skills.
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

      const usesOf = (gone: boolean): Array<[string, FileUse]> =>
        [...analyzed.uses].filter(([path]) => missing.has(path) === gone);
      const isUsed = ([, use]: [string, FileUse]): boolean => use.callers.length + use.named.length > 0;

      const missingInUse = usesOf(true).filter(isUsed);
      for (const [path, use] of missingInUse.slice(0, PATHS_IN_A_REASON)) {
        const callers = [...use.callers, ...use.named];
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
          `Modifies configuration table(s) actively read by code: ${modifiedConfigsWithReaders.map((c) => c.tableName).join(", ")}.`,
        );
      }

      const present = usesOf(false);
      const named = present.flatMap(([, use]) => use.named).sort(byPlace);
      const callers = [...present.flatMap(([, use]) => use.callers), ...named].sort(byPlace);
      if (callers.length > 0) {
        const partial = present.some((entry) => isUsed(entry) && entry[1].partial);
        const many = callers.length >= HIGH_FAN_IN;
        find(
          many ? "must-review" : "verify",
          `${many ? "High fan-in: " : ""}${partial ? "at least " : ""}${callers.length} ` +
            `external ${many ? "callers depend" : "caller(s) depend"} on changed symbols.` +
            (named.length > 0
              ? ` ${named.length} of them name what the index holds no single declaration for; ` +
                `check that the change did not remove it: ${listed([...new Set(named.map((caller) => caller.toName))])}.`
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
      const onlyMentioned = present.filter(([, use]) => use.mentions.length > 0);
      if (onlyMentioned.length > 0) {
        find(
          "verify",
          `${onlyMentioned.length} changed file(s) have no recorded caller, but other files hold their names: ` +
            `${listed(
              [...new Set(onlyMentioned.flatMap(([, use]) => use.mentions))].sort(),
              onlyMentioned.some(([, use]) => use.partial),
            )}.`,
        );
      }

      // What could not be examined. None of it may pass for an all-clear.
      const missingUnused = usesOf(true).filter((entry) => !isUsed(entry));
      if (missingUnused.length > 0) {
        const mentions = [...new Set(missingUnused.flatMap(([, use]) => use.mentions))];
        find(
          "verify",
          `${missingUnused.length} changed file(s) are not on disk (deleted, renamed, mistyped, or not checked out), ` +
            `and no indexed reference names them: ${listed(missingUnused.map(([path]) => path))}. ` +
            "Code that uses them by another name is not found." +
            (mentions.length > 0 ? ` The name is still in the text of ${listed(mentions)}.` : ""),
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
        const unlisted = await unlistedExtensions(root, unexamined);
        find(
          "verify",
          `${unexamined.length} changed file(s) are not in the index, so what depends on them is not known: ` +
            `${listed(unexamined)}.` +
            (unlisted.length > 0
              ? ` The project configuration does not list ${unlisted.join(", ")} in source.extensions.`
              : ""),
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
      const upstreamCallers = [
        ...missingInUse.flatMap(([, use]) => [...use.callers, ...use.named]).sort(byPlace),
        ...callers,
      ];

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
        hotfixRisks: analyzed.hotfixRisks,
        protocolTouches: analyzed.protocolTouches,
        configTouches: analyzed.configTouches,
        curatedContext,
        build,
      };
    },
  );
}
