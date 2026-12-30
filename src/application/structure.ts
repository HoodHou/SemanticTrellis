import { performance } from "node:perf_hooks";
import { lstat, readFile, stat } from "node:fs/promises";
import { posix, resolve } from "node:path";
import {
  compileDirectoryExclusions,
  isPathExcludedByDirectory,
  type DirectoryExclusionRules,
} from "../domain/config.js";
import type { FileRecord, SourcePolicy, StructuralConfig } from "../domain/model.js";
import {
  isStructuralDocumentLanguage,
  STRUCTURAL_SCHEMA_VERSION,
  type FileContribution,
  type LeftOutFiles,
  type StructuralBuildMetrics,
  type StructuralBuildResult,
  type StructuralIndex,
  type StructuralResolutionMetrics,
} from "../domain/structural.js";
import {
  watchChanges,
  type ChangeWatch,
  type ChangeWatchFactory,
} from "../infrastructure/change-watch.js";
import { digestBytes, incrementalDigest } from "../infrastructure/digest.js";
import {
  createYieldPacer,
  yieldBetweenBatches,
  yieldToEventLoop,
  type YieldPacer,
} from "../infrastructure/event-loop.js";
import { loadConfig, loadSnapshot } from "../infrastructure/project-store.js";
import {
  readGitRepositoryState,
  readGitRevisionChanges,
  type GitRepositoryState,
} from "../infrastructure/repository-state.js";
import { scanRepositoryDetailed } from "../infrastructure/repository-scanner.js";
import {
  readVerifiedSource,
  rememberVerifiedSource,
} from "../infrastructure/source-cache.js";
import {
  IGNORE_RULE_FILES,
  ignoreScopeOf,
  stampSourceTree,
  type SourceTreeStamp,
} from "../infrastructure/source-tree-stamp.js";
import {
  createStructuralStore,
  discardStructuralStore,
  inspectStructuralStore,
  isUnreadableStructuralStore,
  openStructuralStore,
  type SqliteStructuralStore,
} from "../infrastructure/sqlite-structural-store.js";
import { decodeSourceText } from "../infrastructure/text-decoder.js";
import type { LanguageAdapter } from "../ports/language-adapter.js";
import type {
  StructuralIndexHeader,
  StructuralIndexHeaderUpdate,
  StructuralIndexReader,
  StructuralIndexWriter,
} from "../ports/structural-index.js";
import {
  buildCrossLayerCatalog,
  compareCatalogs,
  withCrossLayerReferences,
  type CatalogChange,
  type CrossLayerCatalog,
} from "../structural/cross-layer.js";
import {
  INDEX_FINGERPRINT,
  pathMayHaveStructure,
  unlistedExtension,
} from "../structural/freshness.js";
import { resolutionLookupKeys, resolveFileReferences } from "../structural/resolver.js";
import { sourceTermsOf, sourceWordsOf } from "../structural/source-evidence.js";

const FILE_PAGE = 512;
/**
 * The largest tree whose directories are read on every probe. Reading this
 * many directories costs about as much as one Git status, so for a larger
 * tree asking Git is the cheaper way to learn that no file was added
 * (ADR 0028).
 */
const STAMPED_DIRECTORIES = 768;
/**
 * How rarely a larger tree without Git is looked at, as a multiple of what
 * the look costs. A walk is reused for this many times its own duration, and
 * so is a check of the directories that hold source. Each therefore takes at
 * most one part in eleven of the time (ADR 0028).
 */
const TREE_REST_FACTOR = 10;
/**
 * The age, in walk durations, a walk must have before a changed source
 * directory repeats it early. It keeps a directory that changes all the time
 * from making every read walk.
 */
const WALK_EARLY_FACTOR = 1;
/**
 * How long a watch of the tree answers for it before a read checks the tree
 * itself again. The check is what finds a watch that misses changes
 * (ADR 0033).
 */
const WATCH_TRUST_MS = 30_000;
/**
 * The share of that time after which a check made beside the reads repeats
 * the last one, so that the watch can still answer when a read comes.
 */
const CHECK_BESIDE_SHARE = 0.5;
/** How often it is looked whether such a check is due, as a share of that time. */
const CHECK_BESIDE_TICK_SHARE = 1 / 6;
const RESOLUTION_PAGE = 128;
const YIELD_INTERVAL_MS = 25;
const FINISH_ATTEMPTS = 5;
/** Files whose rows are committed together during a build. */
const WRITE_BATCH_FILES = 64;
/** Source characters parsed into one batch before it is committed early. */
const WRITE_BATCH_CHARACTERS = 1024 * 1024;

function structuralConfigDigest(structural: StructuralConfig | undefined): string | null {
  if (structural === undefined) return null;
  const hasEntries =
    (structural.luaHostAliases !== undefined && Object.keys(structural.luaHostAliases).length > 0) ||
    (structural.protoSenders?.length ?? 0) > 0 ||
    (structural.protoHandlers?.length ?? 0) > 0 ||
    (structural.configReaders?.length ?? 0) > 0;
  if (!hasEntries) return null;
  const canonical = JSON.stringify({
    luaHostAliases: structural.luaHostAliases === undefined
      ? undefined
      : Object.fromEntries(
        Object.entries(structural.luaHostAliases).sort(([a], [b]) => a.localeCompare(b)),
      ),
    protoSenders: structural.protoSenders === undefined ? undefined : [...structural.protoSenders].sort(),
    protoHandlers: structural.protoHandlers === undefined ? undefined : [...structural.protoHandlers].sort(),
    configReaders: structural.configReaders === undefined ? undefined : [...structural.configReaders].sort(),
  });
  return digestBytes(Buffer.from(canonical, "utf8")).slice(0, 12);
}

const STRUCTURAL_CONFIG_ADAPTERS = new Set(["lua", "erlang", "csharp"]);

function effectiveExtractorVersion(
  adapter: LanguageAdapter,
  configDigest: string | null,
): string {
  return configDigest !== null && STRUCTURAL_CONFIG_ADAPTERS.has(adapter.id)
    ? `${adapter.version}+cfg:${configDigest}`
    : adapter.version;
}

function effectiveIndexFingerprint(configDigest: string | null): string {
  return configDigest === null ? INDEX_FINGERPRINT : `${INDEX_FINGERPRINT}\ncfg:${configDigest}`;
}

/** Names the source policy a scan follows, whatever the order of its lists. */
function sourcePolicyDigest(policy: SourcePolicy): string {
  const canonical = JSON.stringify({
    extensions: [...new Set(policy.extensions.map((extension) => extension.toLowerCase()))].sort(),
    excludeDirectories: [...new Set(policy.excludeDirectories)].sort(),
    maxFileBytes: policy.maxFileBytes,
  });
  return digestBytes(Buffer.from(canonical, "utf8")).slice(0, 12);
}

/** The counts of the extensions that an adapter reads, in the order of their names. */
function unlistedStructure(unlisted: ReadonlyMap<string, number>): Record<string, number> {
  return Object.fromEntries(
    [...unlisted]
      .filter(([extension]) => pathMayHaveStructure(`file${extension}`))
      .sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

/** The part of a result that says which files the configuration keeps out of the index. */
export function leftOutFiles(
  header: Pick<StructuralIndexHeaderUpdate, "unlistedFiles" | "excludedFiles" | "excludedFilesTruncated">,
): LeftOutFiles {
  const { unlistedFiles = {}, excludedFiles = {} } = header;
  return {
    ...(Object.keys(unlistedFiles).length > 0 ? { unlistedFiles } : {}),
    ...(Object.keys(excludedFiles).length > 0 ? { excludedFiles } : {}),
    ...(header.excludedFilesTruncated === true ? { excludedFilesTruncated: true as const } : {}),
  };
}

function indexedMetrics(reader: StructuralIndexReader, durationMs: number): StructuralBuildMetrics {
  const totals = reader.totals();
  const header = reader.header();
  return {
    discoveryMode: header.discoveryMode,
    filesDiscovered: totals.files,
    filesSupported: totals.files,
    parsedFiles: 0,
    reusedFiles: totals.files,
    removedFiles: 0,
    resolvedFiles: 0,
    symbols: totals.symbols,
    references: totals.references,
    diagnostics: totals.diagnostics,
    diagnosticFiles: totals.diagnosticFiles,
    edges: totals.edges,
    ...totals.resolution,
    durationMs,
    ...leftOutFiles(header),
  };
}

function elapsed(started: number): number {
  return Number((performance.now() - started).toFixed(3));
}

/**
 * Reads the complete structural index into memory. Memory grows with the
 * repository; queries should read through `withStructuralIndex` instead.
 */
export function materializeStructuralIndex(root: string): StructuralIndex {
  const store = openStructuralStore(resolve(root));
  if (store === null) throw new Error("The structural index has not been built.");
  try {
    return store.materialize();
  } finally {
    store.close();
  }
}

function buildResult(root: string, metrics: StructuralBuildMetrics): StructuralBuildResult {
  let index: StructuralIndex | undefined;
  const result = { metrics } as StructuralBuildResult;
  // Not enumerable, so copying or serializing a result never loads the index.
  Object.defineProperty(result, "index", {
    enumerable: false,
    configurable: true,
    get(): StructuralIndex {
      index ??= materializeStructuralIndex(root);
      return index;
    },
  });
  return result;
}

/** What this process knows about a tree that Git last reported as clean. */
interface FreshTree {
  revision: string;
  /**
   * The source tree stamp taken before Git was asked. Null when the tree
   * cannot be stamped, so every probe asks Git.
   */
  stamp: string | null;
  /**
   * The changed files that a scan left out, such as one over the size limit.
   * No index row and no stamp tells when their content lets them in, so a
   * probe looks at them itself.
   */
  leftOut: readonly string[];
}

const freshTrees = new Map<string, FreshTree>();

/** Whether a scan would read the file at this path, by its kind and size. */
async function readableByScan(root: string, path: string, maxFileBytes: number): Promise<boolean> {
  try {
    const entry = await lstat(resolve(root, path));
    return entry.isFile() && entry.size <= maxFileBytes;
  } catch {
    return false;
  }
}

/**
 * The last walk this process made of a tree without Git, for a probe or as
 * part of a scan.
 */
interface WalkedTree extends SourceTreeStamp {
  /**
   * `sourceDirectoryTimes` around the time of the walk, for a tree too large
   * to walk on every read; null when it was not taken.
   */
  times: string | null;
  /** `performance.now()` when the source directories were last compared. */
  checkedAt: number;
  /** How long that comparison took. */
  checkMs: number;
}

const walkedTrees = new Map<string, WalkedTree>();

/** Probe walks that are running, so overlapping reads of a large tree share one. */
const runningWalks = new Map<string, Promise<WalkedTree | null>>();

async function directoryTime(root: string, directory: string): Promise<string> {
  try {
    return `${directory}:${(await stat(resolve(root, directory))).mtimeMs}\n`;
  } catch {
    return `${directory}:missing\n`;
  }
}

/**
 * A digest of the modification times of the directories that hold indexed
 * files and of every directory above them. It changes when a file or a
 * directory is created, removed, or renamed in one of them, which is where
 * most new source files appear. It costs one stat per such directory, far
 * less than reading a large tree.
 */
async function sourceDirectoryTimes(root: string, reader: StructuralIndexReader): Promise<string> {
  const digest = incrementalDigest();
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const page = reader.directoryPage(after, FILE_PAGE);
    if (page.length === 0) break;
    const directories: string[] = [];
    for (const indexed of page) {
      // "a/b" also stands for "a" and for the root, which `dirname` calls ".".
      for (let current = indexed; !seen.has(current); current = posix.dirname(current)) {
        seen.add(current);
        directories.push(current);
      }
    }
    const parts = await Promise.all(directories.map((directory) => directoryTime(root, directory)));
    for (const part of parts) digest.update(part);
    after = page[page.length - 1] ?? null;
  }
  return digest.digest();
}

/**
 * Stamps every directory a scan would enter, so a file that appears in a
 * directory without any indexed file still changes the stamp. Null when the
 * tree is larger than a probe reads on every call.
 */
async function sourceTreeStamp(root: string, policy: SourcePolicy): Promise<string | null> {
  const stamp = await stampSourceTree(root, {
    excludeDirectories: policy.excludeDirectories,
    indexable: pathMayHaveStructure,
    maxDirectories: STAMPED_DIRECTORIES,
  });
  return stamp?.digest ?? null;
}

interface SourceDirectoryCheck {
  times: string;
  checkedAt: number;
  checkMs: number;
}

async function checkSourceDirectories(
  root: string,
  reader: StructuralIndexReader,
): Promise<SourceDirectoryCheck> {
  const started = performance.now();
  const times = await sourceDirectoryTimes(root, reader);
  const checkedAt = performance.now();
  return { times, checkedAt, checkMs: checkedAt - started };
}

/**
 * Whether the last walk of a large tree still stands for the tree.
 *
 * It does for `TREE_REST_FACTOR` times its own duration. In that time the
 * directories that hold source are compared, no more often than their own
 * cost allows, and a change repeats the walk once it is older than
 * `WALK_EARLY_FACTOR` times its duration.
 */
async function walkStillStands(
  root: string,
  reader: StructuralIndexReader,
  last: WalkedTree,
): Promise<boolean> {
  const now = performance.now();
  if (now - last.endedAt >= TREE_REST_FACTOR * last.durationMs) return false;
  if (last.times === null) return false;
  if (now - last.checkedAt < TREE_REST_FACTOR * last.checkMs) return true;
  const check = await checkSourceDirectories(root, reader);
  last.checkedAt = check.checkedAt;
  last.checkMs = check.checkMs;
  if (check.times === last.times) return true;
  return now - last.endedAt < WALK_EARLY_FACTOR * last.durationMs;
}

/**
 * The shape of a tree without Git, as a walk finds it now or found it a
 * moment ago.
 *
 * Nothing but a walk can tell that such a tree gained a file, and reading
 * every directory of a large tree takes too long for every probe. A walk of
 * more than `STAMPED_DIRECTORIES` directories is therefore reused while
 * `walkStillStands`; a file created in that time is not seen yet. `exact`
 * always walks. Null when a directory cannot be read; nothing is remembered
 * then, so the next probe walks again.
 */
async function walkedTree(
  root: string,
  reader: StructuralIndexReader,
  exact: boolean,
): Promise<WalkedTree | null> {
  const last = walkedTrees.get(root);
  const small = last !== undefined && last.directories <= STAMPED_DIRECTORIES;
  if (!exact && last !== undefined && !small && await walkStillStands(root, reader, last)) {
    return last;
  }
  // A small tree is walked for each read, so each sees what exists when it
  // starts. Reads of a large tree that overlap share one walk.
  const running = exact || small ? undefined : runningWalks.get(root);
  if (running !== undefined) return running;
  const walk = (async (): Promise<WalkedTree | null> => {
    const policy = (await loadConfig(root)).source;
    // Taken first, so a change during the walk still differs afterwards.
    const check = small ? null : await checkSourceDirectories(root, reader);
    const stamp = await stampSourceTree(root, {
      excludeDirectories: policy.excludeDirectories,
      indexable: pathMayHaveStructure,
      // As the scan of a tree without Git walks it.
      ignoreFiles: true,
    });
    if (stamp === null) {
      walkedTrees.delete(root);
      return null;
    }
    const walked: WalkedTree = {
      ...stamp,
      times: check?.times ?? null,
      checkedAt: stamp.endedAt,
      checkMs: check?.checkMs ?? 0,
    };
    walkedTrees.set(root, walked);
    return walked;
  })();
  if (exact || small) return walk;
  runningWalks.set(root, walk);
  try {
    return await walk;
  } finally {
    if (runningWalks.get(root) === walk) runningWalks.delete(root);
  }
}

async function indexedFilesDiffer(root: string, reader: StructuralIndexReader): Promise<boolean> {
  let after: string | null = null;
  for (;;) {
    const page = reader.filePage(after, FILE_PAGE);
    if (page.length === 0) return false;
    let next = 0;
    let differs = false;
    await Promise.all(Array.from({ length: Math.min(32, page.length) }, async () => {
      while (!differs && next < page.length) {
        const current = page[next];
        next += 1;
        if (current === undefined) continue;
        try {
          const fileStat = await stat(resolve(root, current.path));
          if (fileStat.size !== current.sourceSize || fileStat.mtimeMs !== current.sourceMtimeMs) {
            differs = true;
          }
        } catch {
          differs = true;
        }
      }
    }));
    if (differs) return true;
    after = page[page.length - 1]?.path ?? null;
  }
}

interface StalenessProbe {
  stale: boolean;
  /**
   * The Git state the probe read, or null when Git is unavailable or the
   * index was built without it. Undefined when the probe decided without
   * asking Git.
   */
  gitState?: GitRepositoryState | null;
}

/**
 * Without Git the index is fresh while its files are unchanged and the tree
 * still has the shape the last scan stored. Only a scan finds a new file
 * there, so the probe asks nothing else.
 */
async function staleWithoutGit(
  root: string,
  reader: StructuralIndexReader,
  storedStamp: string | null,
  exact: boolean,
): Promise<boolean> {
  if (await indexedFilesDiffer(root, reader)) return true;
  // An index stored before the stamp existed is scanned once to record it.
  if (storedStamp === null) return true;
  const tree = await walkedTree(root, reader, exact);
  // A tree that cannot be walked cannot be scanned either: the index answers
  // and the next probe walks again.
  return tree !== null && tree.digest !== storedStamp;
}

export interface StructuralWatchOptions {
  /** Replaces the watch of the operating system. */
  watch?: ChangeWatchFactory | undefined;
  /** How long the watch answers before a read checks the tree itself again. */
  trustMs?: number | undefined;
  /**
   * How long after its last read the tree is still checked beside the reads,
   * so that a read finds a check young enough for the watch to answer. The
   * first such check starts at once, before any read. Undefined or 0: only a
   * read checks the tree.
   */
  keepCheckedMs?: number | undefined;
}

export interface StructuralWatchState {
  /**
   * `off`: not asked for, or not supported here. `watching`: reads may be
   * answered by the watch. `retired`: a check of the tree found a change the
   * watch had not reported, so it is not used again in this process.
   */
  state: "off" | "watching" | "retired";
  /** Reads that the watch answered, without a check of the tree. */
  answered: number;
}

interface WatchedTree {
  factory: ChangeWatchFactory;
  trustMs: number;
  /** Null until the first probe starts it and whenever it failed. */
  watch: ChangeWatch | null;
  /** The digest of the source policy that the watch was started under. */
  sourcePolicy: string | null;
  /** False once the factory said that no watch is possible here. */
  possible: boolean;
  /**
   * `performance.now()` when the check began that last found every indexed
   * file unchanged; null before one did.
   */
  filesCheckedAt: number | null;
  retired: boolean;
  answered: number;
  keepCheckedMs: number;
  /** `performance.now()` of the last read, or of the start when none came yet. */
  readAt: number;
  /** The check that runs beside the reads, while one does. */
  checking: Promise<void> | null;
  /**
   * A check beside the reads found the tree changed, or could not be made.
   * The next read looks itself, and no such check is made before it has.
   */
  leftToRead: boolean;
  timer: ReturnType<typeof setInterval> | null;
}

const watchedTrees = new Map<string, WatchedTree>();

/**
 * Lets this process answer reads of a tree without Git from a watch of the
 * tree instead of checking every indexed file each time.
 *
 * It is for a process that lives long and reads often, such as the MCP
 * server. The watch is a witness only: a read still checks the tree itself
 * once the last check is older than `trustMs`, and a check that finds a change
 * the watch did not report retires the watch for the life of the process
 * (ADR 0033). Where no recursive watch is supported nothing changes.
 *
 * With `keepCheckedMs` that check is made beside the reads while reads keep
 * coming, and once at the start, so a read seldom waits for it (ADR 0048).
 */
export function watchStructuralChanges(root: string, options: StructuralWatchOptions = {}): void {
  const absoluteRoot = resolve(root);
  if (watchedTrees.has(absoluteRoot)) return;
  const tree: WatchedTree = {
    factory: options.watch ?? watchChanges,
    trustMs: options.trustMs ?? WATCH_TRUST_MS,
    watch: null,
    sourcePolicy: null,
    possible: true,
    filesCheckedAt: null,
    retired: false,
    answered: 0,
    keepCheckedMs: Math.max(0, options.keepCheckedMs ?? 0),
    readAt: performance.now(),
    checking: null,
    leftToRead: false,
    timer: null,
  };
  watchedTrees.set(absoluteRoot, tree);
  keepChecked(absoluteRoot, tree, true);
}

/** Closes the watch of one tree, or of every tree, and forgets it. */
export function stopWatchingStructuralChanges(root?: string): void {
  const roots = root === undefined ? [...watchedTrees.keys()] : [resolve(root)];
  for (const absoluteRoot of roots) {
    const tree = watchedTrees.get(absoluteRoot);
    if (tree === undefined) continue;
    if (tree.timer !== null) clearInterval(tree.timer);
    tree.timer = null;
    tree.watch?.close();
    watchedTrees.delete(absoluteRoot);
  }
}

export function structuralWatchState(root: string): StructuralWatchState {
  const tree = watchedTrees.get(resolve(root));
  if (tree === undefined) return { state: "off", answered: 0 };
  if (tree.retired) return { state: "retired", answered: tree.answered };
  return { state: tree.watch?.alive() === true ? "watching" : "off", answered: tree.answered };
}

/**
 * The watch of a tree this process was asked to watch, started on first use.
 *
 * `sourcePolicy` is the digest of the policy that holds now, from a caller
 * that knows it.
 */
async function changeWitness(
  root: string,
  sourcePolicy: string | null = null,
): Promise<WatchedTree | null> {
  const tree = watchedTrees.get(root);
  if (tree === undefined || tree.retired || !tree.possible) return null;
  // A watch reports nothing from the directories that were excluded when it
  // was started, so it cannot answer for another policy.
  const outdated = sourcePolicy !== null && tree.sourcePolicy !== sourcePolicy;
  if (tree.watch !== null && (outdated || !tree.watch.alive())) {
    // Nor does a failed watch say what happened since; start again.
    tree.watch.close();
    tree.watch = null;
    tree.filesCheckedAt = null;
  }
  if (tree.watch === null) {
    const policy = (await loadConfig(root)).source;
    // Only a tree without Git is watched, and its scan follows these rules.
    const ignoreRules = await ignoreScopeOf(root, "", IGNORE_RULE_FILES, null);
    // Another read may have started the watch while the policy was loading.
    if (tree.watch === null) {
      tree.watch = tree.factory(root, {
        excludeDirectories: policy.excludeDirectories,
        indexable: pathMayHaveStructure,
        ignoreRules,
      });
      tree.sourcePolicy = sourcePolicyDigest(policy);
      tree.filesCheckedAt = null;
      if (tree.watch === null) tree.possible = false;
    }
  }
  return tree.watch === null ? null : tree;
}

/**
 * Whether the watch can say that the index still describes the tree.
 *
 * The files: a check made while the watch ran found every indexed file
 * unchanged, and no change that matters was reported since that check began.
 * The set of files: a walk made while the watch ran gave the stamp the index
 * stores, and nothing was created, removed, or renamed since that walk began.
 * The walk may be older than the check; a walk of a large tree is reused, and
 * the walk of the last scan counts.
 */
function watchVouches(tree: WatchedTree, root: string, storedStamp: string | null): boolean {
  const watch = tree.watch;
  if (watch === null || !watch.alive() || tree.filesCheckedAt === null) return false;
  if (tree.filesCheckedAt < watch.startedAt || watch.lastChangeAt() >= tree.filesCheckedAt) {
    return false;
  }
  const walk = walkedTrees.get(root);
  if (walk === undefined || storedStamp === null || walk.digest !== storedStamp) return false;
  const walkStartedAt = walk.endedAt - walk.durationMs;
  return walkStartedAt >= watch.startedAt && watch.lastShapeChangeAt() < walkStartedAt;
}

/** Whether the last check of a watched tree is young enough for the watch to answer. */
function checkedLately(tree: WatchedTree): boolean {
  return !tree.leftToRead &&
    tree.filesCheckedAt !== null &&
    performance.now() - tree.filesCheckedAt < tree.trustMs;
}

/**
 * The check a read would make of a watched tree, made beside the reads with a
 * reader of its own. It leaves the index as it is: a tree it finds changed,
 * or cannot check, is left to the next read.
 */
async function checkBeside(root: string, tree: WatchedTree): Promise<void> {
  try {
    const store = openStructuralStore(root);
    // Without an index the first read builds one, and walks the tree for it.
    if (store === null) return;
    try {
      const header = store.header();
      const expected = await expectedIndex(root);
      if (builtOtherwise(header, expected)) {
        tree.leftToRead = true;
        return;
      }
      // With Git the probe asks Git, and no watch is started for it.
      if (header.discoveryMode !== "filesystem") {
        tree.possible = false;
        return;
      }
      if (await changeWitness(root, expected.sourcePolicy) !== tree) return;
      const startedAt = performance.now();
      if (await staleWithoutGit(root, store, header.sourceTreeStamp, false)) {
        tree.leftToRead = true;
        return;
      }
      if (tree.filesCheckedAt === null || tree.filesCheckedAt < startedAt) {
        tree.filesCheckedAt = startedAt;
      }
    } finally {
      store.close();
    }
  } catch {
    tree.leftToRead = true;
  }
}

/**
 * Keeps the check of a watched tree young for `keepCheckedMs` after its last
 * read, when the process asked for that.
 *
 * A read is answered by the watch only while a check of the tree is younger
 * than `trustMs`. Without this, the first read after that time makes the
 * check and waits for it. Here the check is repeated beside the reads once it
 * is `CHECK_BESIDE_SHARE` of that time old, and not at all once no read came
 * for `keepCheckedMs`: a process nobody asks does not keep reading the tree.
 */
function keepChecked(root: string, tree: WatchedTree, now: boolean): void {
  if (tree.keepCheckedMs <= 0 || tree.retired || !tree.possible) return;
  const tick = (): void => {
    const time = performance.now();
    if (
      watchedTrees.get(root) !== tree ||
      tree.retired ||
      !tree.possible ||
      time - tree.readAt >= tree.keepCheckedMs
    ) {
      if (tree.timer !== null) clearInterval(tree.timer);
      tree.timer = null;
      return;
    }
    if (tree.checking !== null || tree.leftToRead) return;
    if (
      tree.filesCheckedAt !== null &&
      time - tree.filesCheckedAt < tree.trustMs * CHECK_BESIDE_SHARE
    ) {
      return;
    }
    const check: Promise<void> = checkBeside(root, tree).finally(() => {
      if (tree.checking === check) tree.checking = null;
    });
    tree.checking = check;
  };
  if (tree.timer === null) {
    tree.timer = setInterval(tick, Math.max(10, tree.trustMs * CHECK_BESIDE_TICK_SHARE));
    // The process does not stay alive for it.
    tree.timer.unref();
  }
  if (now) tick();
}

/**
 * Without Git: whether the index is stale, asking the watch of the tree first
 * when this process keeps one.
 */
async function staleWithoutGitWatched(
  root: string,
  reader: StructuralIndexReader,
  storedStamp: string | null,
  sourcePolicy: string | null,
  exact: boolean,
): Promise<boolean> {
  const witness = await changeWitness(root, sourcePolicy);
  if (witness === null) return staleWithoutGit(root, reader, storedStamp, exact);

  witness.readAt = performance.now();
  // A check beside the reads asks what this read would; its answer is waited for.
  if (!exact && !checkedLately(witness) && witness.checking !== null) await witness.checking;
  keepChecked(root, witness, false);

  // A requested refresh checks the tree itself, whatever the watch saw.
  if (!exact && checkedLately(witness)) {
    // The operating system reports a change before the write that made it
    // returns; one turn of the event loop delivers it here.
    await yieldToEventLoop();
    if (watchVouches(witness, root, storedStamp)) {
      witness.answered += 1;
      return false;
    }
  }

  // When the watch vouches and the tree is checked all the same, because the
  // last check is old or a refresh was asked for, the check tests the watch.
  const vouched = watchVouches(witness, root, storedStamp);
  witness.leftToRead = false;
  const startedAt = performance.now();
  const stale = await staleWithoutGit(root, reader, storedStamp, exact);
  if (!stale) {
    witness.filesCheckedAt = startedAt;
    return false;
  }
  // A change made during the check is reported by now, or within this turn.
  await yieldToEventLoop();
  if (vouched && watchVouches(witness, root, storedStamp)) {
    // The tree changed and the watch still says that nothing did. It cannot
    // answer for this tree.
    witness.retired = true;
    witness.watch?.close();
    witness.watch = null;
  }
  return true;
}

/** What an index of this repository would be built with now. */
interface ExpectedIndex {
  configDigest: string | null;
  fingerprint: string;
  /** Null when the configuration cannot be read, so that nothing is compared with it. */
  sourcePolicy: string | null;
}

async function expectedIndex(root: string): Promise<ExpectedIndex> {
  try {
    const config = await loadConfig(root);
    const configDigest = structuralConfigDigest(config.structural);
    return {
      configDigest,
      fingerprint: effectiveIndexFingerprint(configDigest),
      sourcePolicy: sourcePolicyDigest(config.source),
    };
  } catch {
    return { configDigest: null, fingerprint: INDEX_FINGERPRINT, sourcePolicy: null };
  }
}

/**
 * Whether an index is unfinished or was built by other rules than hold now:
 * by other adapters, with other settings, or from files that another source
 * policy chose. An index stored before the policy was recorded is scanned
 * once to record it.
 */
function builtOtherwise(header: StructuralIndexHeader, expected: ExpectedIndex): boolean {
  return !header.complete ||
    header.extractorFingerprint !== expected.fingerprint ||
    (expected.sourcePolicy !== null && header.sourcePolicy !== expected.sourcePolicy);
}

/**
 * Decides whether the index still describes the repository.
 *
 * `exact` is for a caller that asked for a refresh: it does not settle for
 * what an earlier walk of a large tree without Git found.
 */
async function probeStaleness(
  root: string,
  reader: StructuralIndexReader,
  exact = false,
): Promise<StalenessProbe> {
  const header = reader.header();
  const expected = await expectedIndex(root);
  if (builtOtherwise(header, expected)) {
    freshTrees.delete(root);
    return { stale: true };
  }
  if (header.discoveryMode === "filesystem") {
    // The index says there is no Git, so Git is not started to say so again,
    // here or by the refresh that follows. A scan still notices when Git
    // names the files, and the next probe then asks it.
    return {
      stale: await staleWithoutGitWatched(
        root,
        reader,
        header.sourceTreeStamp,
        expected.sourcePolicy,
        exact,
      ),
      gitState: null,
    };
  }
  // With Git the probe asks Git; a watch of the tree has no part in it.
  const unused = watchedTrees.get(root);
  if (unused !== undefined && unused.watch !== null) {
    unused.watch.close();
    unused.watch = null;
    unused.possible = false;
  }
  if (await indexedFilesDiffer(root, reader)) {
    freshTrees.delete(root);
    return { stale: true };
  }
  // Taken before Git is asked, so a file created during the probe changes the
  // next stamp and is not mistaken for part of the clean state.
  let stamp: string | null = null;
  let policy: SourcePolicy | undefined;
  const fresh = freshTrees.get(root);
  // A tree that could not be stamped is not walked again until the index
  // goes stale; until then Git answers every probe.
  if (fresh === undefined || fresh.stamp !== null) {
    policy = (await loadConfig(root)).source;
    stamp = await sourceTreeStamp(root, policy);
    if (
      fresh !== undefined &&
      stamp !== null &&
      fresh.revision === header.repositoryRevision &&
      fresh.stamp === stamp
    ) {
      const { maxFileBytes } = policy;
      const enters = await Promise.all(
        fresh.leftOut.map((path) => readableByScan(root, path, maxFileBytes)),
      );
      if (!enters.includes(true)) return { stale: false };
    }
  }
  const gitState = await readGitRepositoryState(root);
  if (gitState !== null) {
    if (gitState.revision !== header.repositoryRevision) {
      return { stale: true, gitState };
    }
    policy ??= (await loadConfig(root)).source;
    const excluded = compileDirectoryExclusions(policy.excludeDirectories);
    const { extensions, maxFileBytes } = policy;
    const indexable = (path: string): boolean =>
      directoryAllowed(path, excluded) &&
      pathMayHaveStructure(path) &&
      unlistedExtension(path, extensions) === null;
    const untracked = new Set(gitState.untrackedPaths);
    const relevantTracked = gitState.changedPaths.filter((path) =>
      !untracked.has(path) &&
      (indexable(path) || reader.file(path) !== null),
    );
    const structuralUntracked = gitState.untrackedPaths.filter(indexable);
    if (relevantTracked.length === 0 && structuralUntracked.length === 0) {
      freshTrees.set(root, { revision: header.repositoryRevision ?? "", stamp, leftOut: [] });
      return { stale: false, gitState };
    }
    const { createDefaultLanguageRegistry } = await import("../structural/registry.js");
    const registry = createDefaultLanguageRegistry();
    // Whether a scan would take the file as it is now. One that it leaves out,
    // because it is deleted, too large, or of a type that is not listed, never
    // enters the index: were it expected there, every read would refresh.
    const scannable = async (path: string): Promise<boolean> =>
      indexable(path) &&
      registry.adapterFor(path) !== null &&
      await readableByScan(root, path, maxFileBytes);
    const untrackedPaths: string[] = [];
    for (const path of gitState.untrackedPaths) {
      if (await scannable(path)) untrackedPaths.push(path);
    }
    untrackedPaths.sort();
    if (JSON.stringify(untrackedPaths) !== JSON.stringify(header.untrackedPaths)) {
      return { stale: true, gitState };
    }
    const leftOut: string[] = [];
    for (const path of gitState.changedPaths) {
      const indexed = reader.file(path);
      const adapter = registry.adapterFor(path);
      if (adapter === null || !(await scannable(path))) {
        if (indexed !== null) {
          return { stale: true, gitState };
        }
        if (indexable(path)) leftOut.push(path);
        continue;
      }
      if (
        indexed === null ||
        effectiveExtractorVersion(adapter, expected.configDigest) !== indexed.extractorVersion
      ) {
        return { stale: true, gitState };
      }
      try {
        const bytes = await readFile(resolve(root, path));
        if (digestBytes(bytes) !== indexed.hash) {
          return { stale: true, gitState };
        }
      } catch {
        return { stale: true, gitState };
      }
    }
    freshTrees.set(root, { revision: header.repositoryRevision ?? "", stamp, leftOut });
    return { stale: false, gitState };
  }
  // Git named the files of this index and no longer answers. The indexed
  // files were compared above; nothing here can tell whether one was added.
  return { stale: false, gitState };
}

const buildQueues = new Map<string, Promise<void>>();

/**
 * What a caller learned by probing a stale index, so the build it starts does
 * not stat every file and ask Git a second time.
 */
interface KnownStale {
  gitState: GitRepositoryState | null | undefined;
}

/**
 * Refreshes the structural index, one build at a time per repository root.
 *
 * Overlapping callers wait for the running build and then take the fresh-index
 * fast path, so a burst of stale reads scans, parses, and persists the
 * repository once instead of once per caller.
 */
export function buildStructuralIndex(root: string): Promise<StructuralBuildResult> {
  return queueStructuralBuild(resolve(root), undefined);
}

function queueStructuralBuild(
  absoluteRoot: string,
  known: KnownStale | undefined,
): Promise<StructuralBuildResult> {
  const running = buildQueues.get(absoluteRoot);
  // A probe describes the index as it is now. After waiting for another build
  // it may no longer hold, so a queued build probes for itself.
  const usable = running === undefined ? known : undefined;
  const result = (running ?? Promise.resolve()).then(
    () => runStructuralBuild(absoluteRoot, usable),
  );
  const settled = result.then(() => undefined, () => undefined);
  buildQueues.set(absoluteRoot, settled);
  void settled.then(() => {
    if (buildQueues.get(absoluteRoot) === settled) buildQueues.delete(absoluteRoot);
  });
  return result;
}

async function runStructuralBuild(
  absoluteRoot: string,
  known: KnownStale | undefined,
): Promise<StructuralBuildResult> {
  try {
    return await refreshStructuralIndex(absoluteRoot, known);
  } catch (error) {
    if (!isUnreadableStructuralStore(error)) throw error;
    // The index is disposable: an unreadable database is rebuilt from source.
    discardStructuralStore(absoluteRoot);
    return refreshStructuralIndex(absoluteRoot, undefined);
  }
}

/**
 * The paths whose content must be hashed even when size and modification time
 * are unchanged. Within one commit those are the paths Git reports as changed.
 * After another commit is checked out they also include every path that
 * differs between the two commits; all other files kept their content. When
 * the two commits cannot be compared, every file is hashed.
 */
async function pathsToHash(
  root: string,
  indexedRevision: string | null,
  state: GitRepositoryState | null,
): Promise<boolean | ReadonlySet<string>> {
  if (state === null) return false;
  if (indexedRevision === state.revision) return new Set(state.changedPaths);
  const between = indexedRevision === null
    ? null
    : await readGitRevisionChanges(root, indexedRevision, state.revision);
  return between === null ? true : new Set([...between, ...state.changedPaths]);
}

interface ParsedSource {
  source: string;
  hash: string;
  size: number;
  mtimeMs: number;
}

/** Reads one file for parsing and binds the source to the bytes that were read. */
async function readSourceForParsing(root: string, file: FileRecord): Promise<ParsedSource> {
  const absolutePath = resolve(root, file.path);
  const bytes = await readFile(absolutePath);
  const hash = digestBytes(bytes);
  const source = decodeSourceText(bytes, file.path);
  if (hash === file.hash) {
    return { source, hash, size: file.size, mtimeMs: file.mtimeMs ?? 0 };
  }
  // The file changed after the scan; index what was read, not what was scanned.
  const fileStat = await stat(absolutePath);
  return { source, hash, size: bytes.length, mtimeMs: fileStat.mtimeMs };
}

interface BuildCounters {
  filesSupported: number;
  parsedFiles: number;
  reusedFiles: number;
  parsedDocuments: number;
}

/**
 * The rows of files parsed so far, held until they are committed together.
 *
 * One transaction per file made a first build spend more time committing than
 * storing rows. A batch holds the contributions of a bounded number of files
 * and of a bounded amount of source, never their text. `flush` must run before
 * anything reads what the batch holds.
 */
class PendingWrites {
  private writes: Array<() => void> = [];
  private characters = 0;

  constructor(private readonly store: StructuralIndexWriter) {}

  add(write: () => void, characters = 0): void {
    this.writes.push(write);
    this.characters += characters;
    if (this.writes.length >= WRITE_BATCH_FILES || this.characters >= WRITE_BATCH_CHARACTERS) {
      this.flush();
    }
  }

  flush(): void {
    if (this.writes.length === 0) return;
    const writes = this.writes;
    this.writes = [];
    this.characters = 0;
    this.store.batch(() => {
      for (const write of writes) write();
    });
  }

  /** Keeps the files parsed before a build failed, so the next build reuses them. */
  flushAfterFailure(): void {
    try {
      this.flush();
    } catch {
      // The failure that stopped the build is the one to report.
    }
  }
}

function directoryAllowed(path: string, excluded: DirectoryExclusionRules): boolean {
  return !isPathExcludedByDirectory(path, excluded);
}

async function refreshFile(
  root: string,
  store: StructuralIndexWriter,
  pending: PendingWrites,
  file: FileRecord,
  adapter: LanguageAdapter,
  catalog: (() => CrossLayerCatalog) | null,
  catalogEpoch: number,
  trackDefinitions: boolean,
  counters: BuildCounters,
  pacer: YieldPacer,
  beforeDocumentChange: (() => void) | null,
  structural?: StructuralConfig,
  configDigest: string | null = null,
): Promise<void> {
  counters.filesSupported += 1;
  const expectedVersion = effectiveExtractorVersion(adapter, configDigest);
  const prior = store.file(file.path);
  if (
    prior !== null &&
    prior.hash === file.hash &&
    prior.extractorVersion === expectedVersion
  ) {
    if (prior.sourceSize !== file.size || prior.sourceMtimeMs !== (file.mtimeMs ?? 0)) {
      const mtimeMs = file.mtimeMs ?? 0;
      pending.add(() => store.touchFile(file.path, file.size, mtimeMs));
    }
    counters.reusedFiles += 1;
    return;
  }
  const parsed = await readSourceForParsing(root, file);
  let contribution: FileContribution = adapter.extract({
    path: file.path,
    hash: parsed.hash,
    size: parsed.size,
    mtimeMs: parsed.mtimeMs,
    source: parsed.source,
    ...(structural === undefined ? {} : { structural }),
  });
  if (contribution.extractorVersion !== expectedVersion) {
    contribution = { ...contribution, extractorVersion: expectedVersion };
  }
  const document = isStructuralDocumentLanguage(contribution.language);
  if (!document && catalog !== null) {
    contribution = withCrossLayerReferences(contribution, parsed.source, catalog());
  }
  // Captured before the first document change of this build is committed.
  if (document) beforeDocumentChange?.();
  const stored = contribution;
  const sourceTerms = [...sourceTermsOf(parsed.source), ...sourceWordsOf(parsed.source)];
  pending.add(
    () => store.replaceFile(stored, { document, catalogEpoch, trackDefinitions, sourceTerms }),
    parsed.source.length,
  );
  // The cache is keyed by content hash, so it may run ahead of the rows.
  rememberVerifiedSource(root, file.path, parsed.hash, parsed.size, parsed.mtimeMs, parsed.source);
  counters.parsedFiles += 1;
  if (document) counters.parsedDocuments += 1;
  // Parser trees are native memory released only between event-loop turns.
  if (pacer.due(parsed.source.length)) await yieldToEventLoop();
}

/**
 * Rescans the literal references of code files that predate the catalog.
 *
 * With `change`, the difference from the catalog those files were last
 * matched against, a file is loaded from the index only when one of its
 * literals resolves differently; every other file keeps its references.
 */
async function refreshLiteralReferences(
  root: string,
  store: StructuralIndexWriter,
  catalog: CrossLayerCatalog,
  catalogEpoch: number,
  change: CatalogChange | null,
): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const page = store.staleCatalogPage(catalogEpoch, after, RESOLUTION_PAGE);
    if (page.length === 0) return;
    const unchanged: string[] = [];
    for (const path of page) {
      if (change !== null && change.changedNames === 0) {
        // No catalog name changed, so no literal resolves differently.
        unchanged.push(path);
        continue;
      }
      if (change !== null && catalog.size > 0) {
        const indexed = store.file(path);
        if (indexed === null) continue;
        let text: string;
        try {
          text = await readVerifiedSource(root, path, indexed.hash, { sweep: true });
        } catch {
          // The file changed or disappeared; the next build parses it again.
          continue;
        }
        if (!change.mayAffect(text) || !change.affects(text, path)) {
          unchanged.push(path);
          continue;
        }
        const affected = store.contribution(path);
        if (affected === null) continue;
        const rewritten = withCrossLayerReferences(affected, text, catalog);
        if (rewritten === affected) unchanged.push(path);
        else store.replaceReferences(path, rewritten.references, catalogEpoch);
        continue;
      }
      const contribution = store.contribution(path);
      if (contribution === null) continue;
      // An empty catalog matches no literal, so the text is not needed.
      let source = "";
      if (catalog.size > 0) {
        try {
          source = await readVerifiedSource(root, path, contribution.hash, { sweep: true });
        } catch {
          // The file changed or disappeared; the next build parses it again.
          continue;
        }
      }
      const updated = withCrossLayerReferences(contribution, source, catalog);
      if (updated === contribution) unchanged.push(path);
      else store.replaceReferences(path, updated.references, catalogEpoch);
    }
    store.markCatalogEpoch(unchanged, catalogEpoch);
    after = page[page.length - 1] ?? null;
    await yieldBetweenBatches();
  }
}

interface FileResolution {
  luaClassDependencies: string[];
  path: string;
  targets: Array<string | null>;
  metrics: StructuralResolutionMetrics;
}

/**
 * Resolves every file that is marked. References are read and resolved one
 * file at a time; the results of a few files are committed together.
 */
async function resolvePendingFiles(store: StructuralIndexWriter): Promise<number> {
  store.markPendingResolutions();
  const lookup = store.symbolLookup();
  let resolvedFiles = 0;
  let lastYield = performance.now();
  for (;;) {
    const page = store.pendingResolutionPage(RESOLUTION_PAGE);
    if (page.length === 0) return resolvedFiles;
    let progressed = false;
    let resolutions: FileResolution[] = [];
    const commit = (): void => {
      if (resolutions.length === 0) return;
      const batch = resolutions;
      resolutions = [];
      const stored = store.batch(() => batch.reduce(
        (count, resolution) =>
          count + (store.writeResolution(resolution.path, resolution.targets, resolution.metrics, resolution.luaClassDependencies) ? 1 : 0),
        0,
      ));
      resolvedFiles += stored;
      if (stored > 0) progressed = true;
    };
    for (const path of page) {
      const input = store.resolutionInput(path);
      if (input === null) continue;
      lookup.useFileSymbols(input.symbols);
      lookup.prime(resolutionLookupKeys(lookup, input.references));
      const resolved = resolveFileReferences(lookup, input.references);
      resolutions.push({
        path,
        targets: resolved.targets.map((target) => target?.id ?? null),
        metrics: resolved.metrics,
        luaClassDependencies: resolved.luaClassDependencies,
      });
      const due = performance.now() - lastYield >= YIELD_INTERVAL_MS;
      if (due || resolutions.length >= WRITE_BATCH_FILES) commit();
      if (due) {
        await yieldBetweenBatches();
        lastYield = performance.now();
      }
    }
    commit();
    if (!progressed) {
      throw new Error("Structural resolution made no progress; another process is rewriting the index.");
    }
  }
}

function sameHeader(
  current: ReturnType<StructuralIndexReader["header"]>,
  next: StructuralIndexHeaderUpdate,
): boolean {
  return current.complete &&
    current.discoveryMode === next.discoveryMode &&
    current.repositoryRevision === next.repositoryRevision &&
    current.extractorFingerprint === next.extractorFingerprint &&
    current.sourceTreeStamp === (next.sourceTreeStamp ?? null) &&
    current.sourcePolicy === (next.sourcePolicy ?? null) &&
    JSON.stringify(current.unlistedFiles) === JSON.stringify(next.unlistedFiles ?? {}) &&
    JSON.stringify(current.excludedFiles) === JSON.stringify(next.excludedFiles ?? {}) &&
    current.excludedFilesTruncated === (next.excludedFilesTruncated ?? false) &&
    JSON.stringify(current.untrackedPaths) === JSON.stringify(next.untrackedPaths);
}

async function refreshStructuralIndex(
  absoluteRoot: string,
  known: KnownStale | undefined,
): Promise<StructuralBuildResult> {
  const started = performance.now();
  let probedState = known?.gitState;
  if (known === undefined) {
    const existing = openStructuralStore(absoluteRoot);
    if (existing !== null) {
      try {
        // A requested refresh does not reuse an earlier walk of the tree.
        const probe = await probeStaleness(absoluteRoot, existing, true);
        if (!probe.stale) {
          return buildResult(absoluteRoot, indexedMetrics(existing, elapsed(started)));
        }
        probedState = probe.gitState;
      } finally {
        existing.close();
      }
    }
  }
  const config = await loadConfig(absoluteRoot);
  const snapshot = await loadSnapshot(absoluteRoot);
  // Compiler-backed adapters are intentionally loaded only for a real refresh.
  // Read-only cached grep/trace processes should not pay the TypeScript Compiler
  // API startup cost.
  const { createDefaultLanguageRegistry } = await import("../structural/registry.js");
  const registry = createDefaultLanguageRegistry();
  // Git is asked once per refresh: the probe's answer is reused when it has one.
  const repositoryState = probedState === undefined
    ? await readGitRepositoryState(absoluteRoot)
    : probedState;
  const pacer = createYieldPacer();
  const store = createStructuralStore(absoluteRoot);
  const pending = new PendingWrites(store);
  try {
    const previous = store.header();
    const configDigest = structuralConfigDigest(config.structural);
    const expectedFingerprint = effectiveIndexFingerprint(configDigest);
    // An empty index resolves every file, so definition changes need no tracking.
    const trackDefinitions = store.fileCount() > 0;
    // The rules of resolution changed, or an adapter did. A file that is
    // parsed again is resolved anyway; every other file may now resolve to
    // other targets although nothing it references changed.
    if (trackDefinitions && previous.extractorFingerprint !== expectedFingerprint) {
      store.markAllForResolution();
    }
    const snapshotFiles = new Map((snapshot?.files ?? []).map((file) => [file.path, file]));
    const forceHash = await pathsToHash(absoluteRoot, previous.repositoryRevision, repositoryState);
    const scan = await scanRepositoryDetailed(absoluteRoot, config.source, {
      // Only files a language adapter reads can enter the index. Without this,
      // every other eligible file is read and hashed again by each refresh,
      // because no index row remembers it.
      include: (path) => registry.adapterFor(path) !== null,
      // Without Git the scan stamps the tree it walks, as a probe will.
      stampIndexable: pathMayHaveStructure,
      countExcluded: true,
      previousFile: (path) => {
        const indexed = store.file(path);
        return indexed === null
          ? snapshotFiles.get(path)
          : {
            path,
            hash: indexed.hash,
            size: indexed.sourceSize,
            mtimeMs: indexed.sourceMtimeMs,
          };
      },
      forceHash,
    });

    const supported = new Map<string, LanguageAdapter>();
    for (const file of scan.files) {
      const adapter = registry.adapterFor(file.path);
      if (adapter !== null) supported.set(file.path, adapter);
    }

    // The catalog as code files last matched it, captured just before the
    // first document changes. It is comparable with the next catalog only when
    // every code file is at that generation.
    const catalogBefore = store.catalogState();
    const comparable = previous.complete &&
      catalogBefore.fingerprint !== null &&
      store.staleCatalogPage(catalogBefore.epoch, null, 1).length === 0;
    let before: CrossLayerCatalog | null = null;
    const beforeDocumentChange = (): void => {
      if (comparable) before ??= buildCrossLayerCatalog(store.documentSymbols());
    };

    let removedFiles = 0;
    let after: string | null = null;
    for (;;) {
      const page = store.filePage(after, FILE_PAGE);
      if (page.length === 0) break;
      const gone = page.filter((indexed) => !supported.has(indexed.path));
      if (gone.length > 0) {
        removedFiles += store.batch(() => {
          let removed = 0;
          for (const indexed of gone) {
            if (isStructuralDocumentLanguage(indexed.language)) beforeDocumentChange();
            if (store.removeFile(indexed.path, trackDefinitions)) removed += 1;
          }
          return removed;
        });
      }
      after = page[page.length - 1]?.path ?? null;
    }

    const counters: BuildCounters = {
      filesSupported: 0,
      parsedFiles: 0,
      reusedFiles: 0,
      parsedDocuments: 0,
    };
    // Documents first: the cross-layer catalog must be complete before any
    // code file attaches its literal references.
    for (const file of scan.files) {
      const adapter = supported.get(file.path);
      if (adapter === undefined || !isStructuralDocumentLanguage(adapter.id)) continue;
      await refreshFile(
        absoluteRoot,
        store,
        pending,
        file,
        adapter,
        null,
        0,
        trackDefinitions,
        counters,
        pacer,
        beforeDocumentChange,
        config.structural,
        configDigest,
      );
    }
    // The catalog below is read from the stored documents.
    pending.flush();

    let catalogState = store.catalogState();
    if (
      catalogState.fingerprint === null ||
      !previous.complete ||
      removedFiles > 0 ||
      counters.parsedDocuments > 0
    ) {
      catalogState = store.advanceCatalog(store.documentFingerprint());
    }
    let catalog: CrossLayerCatalog | null = null;
    const currentCatalog = (): CrossLayerCatalog => {
      catalog ??= buildCrossLayerCatalog(store.documentSymbols());
      return catalog;
    };

    for (const file of scan.files) {
      const adapter = supported.get(file.path);
      if (adapter === undefined || isStructuralDocumentLanguage(adapter.id)) continue;
      await refreshFile(
        absoluteRoot,
        store,
        pending,
        file,
        adapter,
        currentCatalog,
        catalogState.epoch,
        trackDefinitions,
        counters,
        pacer,
        null,
        config.structural,
        configDigest,
      );
    }
    pending.flush();

    if (store.staleCatalogPage(catalogState.epoch, null, 1).length > 0) {
      const change = before !== null && catalogState.epoch !== catalogBefore.epoch
        ? compareCatalogs(before, currentCatalog())
        : null;
      await refreshLiteralReferences(
        absoluteRoot,
        store,
        currentCatalog(),
        catalogState.epoch,
        change,
      );
    }
    catalog = null;

    let resolvedFiles = await resolvePendingFiles(store);
    const header: StructuralIndexHeaderUpdate = {
      discoveryMode: scan.discoveryMode,
      repositoryRevision: repositoryState?.revision ?? null,
      untrackedPaths: (repositoryState?.untrackedPaths ?? [])
        .filter((path) => store.file(path) !== null),
      extractorFingerprint: expectedFingerprint,
      sourceTreeStamp: scan.tree?.digest ?? null,
      sourcePolicy: sourcePolicyDigest(config.source),
      unlistedFiles: unlistedStructure(scan.unlisted),
      excludedFiles: scan.excluded?.files,
      excludedFilesTruncated: scan.excluded?.truncated,
    };
    if (!sameHeader(store.header(), header)) {
      let finished = store.finish(header);
      for (let attempt = 1; !finished && attempt < FINISH_ATTEMPTS; attempt += 1) {
        // Another process stored rows in the meantime; resolve them as well.
        resolvedFiles += await resolvePendingFiles(store);
        finished = store.finish(header);
      }
      if (!finished) {
        throw new Error("The structural index is being rewritten by another process.");
      }
    }
    // The index now matches the tree as the scan walked it.
    if (scan.tree === undefined) {
      walkedTrees.delete(absoluteRoot);
    } else {
      // Taken from the finished index, whose directories the build may have
      // changed. A file created since the scan is found when the walk is
      // next repeated.
      const check = scan.tree.directories > STAMPED_DIRECTORIES
        ? await checkSourceDirectories(absoluteRoot, store)
        : null;
      walkedTrees.set(absoluteRoot, {
        ...scan.tree,
        times: check?.times ?? null,
        checkedAt: check?.checkedAt ?? scan.tree.endedAt,
        checkMs: check?.checkMs ?? 0,
      });
    }

    const totals = store.totals();
    return buildResult(absoluteRoot, {
      discoveryMode: scan.discoveryMode,
      filesDiscovered: scan.files.length,
      filesSupported: counters.filesSupported,
      parsedFiles: counters.parsedFiles,
      reusedFiles: counters.reusedFiles,
      removedFiles,
      resolvedFiles,
      symbols: totals.symbols,
      references: totals.references,
      diagnostics: totals.diagnostics,
      diagnosticFiles: totals.diagnosticFiles,
      edges: totals.edges,
      ...totals.resolution,
      durationMs: elapsed(started),
      ...leftOutFiles(header),
    });
  } catch (error) {
    pending.flushAfterFailure();
    throw error;
  } finally {
    store.close();
  }
}

interface OpenIndex {
  store: SqliteStructuralStore;
  metrics: StructuralBuildMetrics;
}

async function openBuiltIndex(
  absoluteRoot: string,
  known?: KnownStale,
): Promise<OpenIndex> {
  const metrics = (await queueStructuralBuild(absoluteRoot, known)).metrics;
  const store = openStructuralStore(absoluteRoot);
  if (store === null) throw new Error("The structural index is unavailable after a build.");
  // A refresh that found nothing to change wrote nothing, and can end here.
  return { store, metrics: store.readOnly ? { ...metrics, readOnly: true } : metrics };
}

async function openOrBuildIndex(
  absoluteRoot: string,
  refresh: boolean,
  allowBuild = true,
): Promise<OpenIndex> {
  if (refresh) return openBuiltIndex(absoluteRoot);
  const store = openStructuralStore(absoluteRoot);
  if (store === null) {
    if (!allowBuild) {
      const info = inspectStructuralStore(absoluteRoot);
      if (info.exists) {
        const found = info.schemaVersion === null ? "unreadable" : `v${info.schemaVersion}`;
        throw new Error(
          `Structural index uses schema ${found} (expected v${STRUCTURAL_SCHEMA_VERSION}), ` +
            `and --no-refresh prevents rebuilding. Run 'strellis structure' to rebuild.`,
        );
      }
    }
    return openBuiltIndex(absoluteRoot);
  }
  try {
    if (store.header().complete) {
      const metrics = indexedMetrics(store, 0);
      return { store, metrics: store.readOnly ? { ...metrics, readOnly: true } : metrics };
    }
  } catch (error) {
    store.close();
    throw error;
  }
  store.close();
  if (!allowBuild) {
    throw new Error(
      "Structural index is incomplete, and --no-refresh prevents rebuilding. " +
        "Run 'strellis structure' to rebuild.",
    );
  }
  return openBuiltIndex(absoluteRoot);
}

async function openEnsuredIndex(
  absoluteRoot: string,
  refresh: boolean,
  repairStale: boolean,
): Promise<OpenIndex> {
  // A read that does not repair staleness still waits for a running build,
  // so it never observes rows that are only partly resolved.
  if (!refresh && !repairStale) await buildQueues.get(absoluteRoot);
  // A watch that runs before the first scan can vouch for what that scan saw.
  if (repairStale && watchedTrees.has(absoluteRoot)) {
    await changeWitness(absoluteRoot).catch(() => null);
  }
  const opened = await openOrBuildIndex(absoluteRoot, refresh, refresh || repairStale);
  // An index that cannot be written cannot be repaired: it answers as stored.
  if (refresh || !repairStale || opened.store.readOnly) return opened;
  let known: KnownStale;
  try {
    const probe = await probeStaleness(absoluteRoot, opened.store);
    if (!probe.stale) return opened;
    known = { gitState: probe.gitState };
  } catch (error) {
    opened.store.close();
    throw error;
  }
  opened.store.close();
  return openBuiltIndex(absoluteRoot, known);
}

export interface StructuralReadOptions {
  refresh?: boolean | undefined;
  repairStale?: boolean | undefined;
}

/**
 * Runs a read against the structural index and releases it afterwards.
 *
 * The index is built when it is missing and, unless `repairStale` is false,
 * refreshed when it is stale. The reader is valid only inside `read`.
 */
export async function withStructuralIndex<T>(
  root: string,
  options: StructuralReadOptions,
  read: (index: StructuralIndexReader, build: StructuralBuildMetrics) => Promise<T> | T,
): Promise<T> {
  const opened = await openEnsuredIndex(
    resolve(root),
    options.refresh === true,
    options.repairStale !== false,
  );
  try {
    return await read(opened.store, opened.metrics);
  } finally {
    opened.store.close();
  }
}

/**
 * Runs a read against the index as it is stored, without building or
 * refreshing it. `read` receives null when no index exists.
 */
export async function withStoredStructuralIndex<T>(
  root: string,
  read: (index: StructuralIndexReader | null) => Promise<T> | T,
): Promise<T> {
  const store = openStructuralStore(resolve(root));
  try {
    return await read(store);
  } finally {
    store?.close();
  }
}

export async function loadOrBuildStructuralIndex(
  root: string,
  refresh = false,
): Promise<StructuralBuildResult> {
  const absoluteRoot = resolve(root);
  const opened = await openOrBuildIndex(absoluteRoot, refresh);
  opened.store.close();
  return buildResult(absoluteRoot, opened.metrics);
}

export async function ensureStructuralIndex(
  root: string,
  refresh = false,
  repairStale = true,
): Promise<StructuralBuildResult> {
  const absoluteRoot = resolve(root);
  const opened = await openEnsuredIndex(absoluteRoot, refresh, repairStale);
  opened.store.close();
  return buildResult(absoluteRoot, opened.metrics);
}
