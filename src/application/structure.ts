import { performance } from "node:perf_hooks";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { FileRecord } from "../domain/model.js";
import {
  isStructuralDocumentLanguage,
  type FileContribution,
  type StructuralBuildMetrics,
  type StructuralBuildResult,
  type StructuralIndex,
  type StructuralResolutionMetrics,
} from "../domain/structural.js";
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
  createStructuralStore,
  discardStructuralStore,
  isUnreadableStructuralStore,
  openStructuralStore,
  type SqliteStructuralStore,
} from "../infrastructure/sqlite-structural-store.js";
import { decodeSourceText } from "../infrastructure/text-decoder.js";
import type { LanguageAdapter } from "../ports/language-adapter.js";
import type {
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
import { EXTRACTOR_FINGERPRINT, pathMayHaveStructure } from "../structural/freshness.js";
import { resolutionLookupKeys, resolveFileReferences } from "../structural/resolver.js";
import { sourceTermsOf } from "../structural/source-evidence.js";

const FILE_PAGE = 512;
const RESOLUTION_PAGE = 128;
const YIELD_INTERVAL_MS = 25;
const FINISH_ATTEMPTS = 5;
/** Files whose rows are committed together during a build. */
const WRITE_BATCH_FILES = 64;
/** Source characters parsed into one batch before it is committed early. */
const WRITE_BATCH_CHARACTERS = 1024 * 1024;

function directoryAllowed(path: string, excluded: ReadonlySet<string>): boolean {
  return !path.split("/").some((segment) => excluded.has(segment.toLowerCase()));
}

function indexedMetrics(reader: StructuralIndexReader, durationMs: number): StructuralBuildMetrics {
  const totals = reader.totals();
  return {
    discoveryMode: reader.header().discoveryMode,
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

interface FreshDirectoryStamp {
  revision: string;
  directories: string;
}

const freshDirectoryStamps = new Map<string, FreshDirectoryStamp>();

async function directoryStampPart(directory: string): Promise<string> {
  try {
    const fileStat = await stat(directory);
    return `${directory}:${fileStat.mtimeMs}\n`;
  } catch {
    return `${directory}:missing\n`;
  }
}

/** A digest of the modification times of the root and every indexed directory. */
async function directoryStamp(root: string, reader: StructuralIndexReader): Promise<string> {
  const digest = incrementalDigest();
  digest.update(await directoryStampPart(root));
  let after: string | null = null;
  for (;;) {
    const page = reader.directoryPage(after, FILE_PAGE);
    if (page.length === 0) break;
    const parts = await Promise.all(
      page.map((directory) => directoryStampPart(resolve(root, directory))),
    );
    for (const part of parts) digest.update(part);
    after = page[page.length - 1] ?? null;
  }
  return digest.digest();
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
   * The Git state the probe read, or null when Git is unavailable. Undefined
   * when the probe decided without asking Git.
   */
  gitState?: GitRepositoryState | null;
}

async function probeStaleness(root: string, reader: StructuralIndexReader): Promise<StalenessProbe> {
  const header = reader.header();
  if (!header.complete || header.extractorFingerprint !== EXTRACTOR_FINGERPRINT) {
    freshDirectoryStamps.delete(root);
    return { stale: true };
  }
  // Taken before Git is asked, so a file created during the probe changes the
  // next stamp and is not mistaken for part of the clean state.
  let directories: string | null = null;
  if (header.discoveryMode === "git") {
    if (await indexedFilesDiffer(root, reader)) {
      freshDirectoryStamps.delete(root);
      return { stale: true };
    }
    directories = await directoryStamp(root, reader);
    const fresh = freshDirectoryStamps.get(root);
    if (
      fresh !== undefined &&
      fresh.revision === header.repositoryRevision &&
      fresh.directories === directories
    ) {
      return { stale: false };
    }
  }
  const gitState = await readGitRepositoryState(root);
  if (header.discoveryMode === "git" && gitState !== null) {
    if (gitState.revision !== header.repositoryRevision) {
      return { stale: true, gitState };
    }
    const config = await loadConfig(root);
    const excluded = new Set(config.source.excludeDirectories.map((value) => value.toLowerCase()));
    const untracked = new Set(gitState.untrackedPaths);
    const relevantTracked = gitState.changedPaths.filter((path) =>
      !untracked.has(path) &&
      directoryAllowed(path, excluded) &&
      (pathMayHaveStructure(path) || reader.file(path) !== null),
    );
    const structuralUntracked = gitState.untrackedPaths.filter((path) =>
      directoryAllowed(path, excluded) && pathMayHaveStructure(path),
    );
    if (relevantTracked.length === 0 && structuralUntracked.length === 0) {
      freshDirectoryStamps.set(root, {
        revision: header.repositoryRevision ?? "",
        directories: directories ?? await directoryStamp(root, reader),
      });
      return { stale: false, gitState };
    }
    const { createDefaultLanguageRegistry } = await import("../structural/registry.js");
    const registry = createDefaultLanguageRegistry();
    const allowed = (path: string): boolean =>
      !path.split("/").some((segment) => excluded.has(segment.toLowerCase())) &&
      registry.adapterFor(path) !== null;
    const untrackedPaths: string[] = [];
    for (const path of gitState.untrackedPaths) {
      if (!allowed(path)) continue;
      try {
        if ((await stat(resolve(root, path))).size <= config.source.maxFileBytes) {
          untrackedPaths.push(path);
        }
      } catch {
        // A disappearing untracked file will be handled by the next probe.
      }
    }
    untrackedPaths.sort();
    if (JSON.stringify(untrackedPaths) !== JSON.stringify(header.untrackedPaths)) {
      return { stale: true, gitState };
    }
    for (const path of gitState.changedPaths) {
      const indexed = reader.file(path);
      const adapter = registry.adapterFor(path);
      if (!allowed(path)) {
        if (indexed !== null) {
          return { stale: true, gitState };
        }
        continue;
      }
      if (indexed === null || adapter?.version !== indexed.extractorVersion) {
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
    freshDirectoryStamps.set(root, {
      revision: header.repositoryRevision ?? "",
      directories: directories ?? await directoryStamp(root, reader),
    });
    return { stale: false, gitState };
  }
  return { stale: await indexedFilesDiffer(root, reader), gitState };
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
): Promise<void> {
  counters.filesSupported += 1;
  const prior = store.file(file.path);
  if (
    prior !== null &&
    prior.hash === file.hash &&
    prior.extractorVersion === adapter.version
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
  });
  const document = isStructuralDocumentLanguage(contribution.language);
  if (!document && catalog !== null) {
    contribution = withCrossLayerReferences(contribution, parsed.source, catalog());
  }
  // Captured before the first document change of this build is committed.
  if (document) beforeDocumentChange?.();
  const stored = contribution;
  const sourceTerms = sourceTermsOf(parsed.source);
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
          count + (store.writeResolution(resolution.path, resolution.targets, resolution.metrics) ? 1 : 0),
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
        const probe = await probeStaleness(absoluteRoot, existing);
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
    // An empty index resolves every file, so definition changes need no tracking.
    const trackDefinitions = store.fileCount() > 0;
    const snapshotFiles = new Map((snapshot?.files ?? []).map((file) => [file.path, file]));
    const forceHash = await pathsToHash(absoluteRoot, previous.repositoryRevision, repositoryState);
    const scan = await scanRepositoryDetailed(absoluteRoot, config.source, {
      // Only files a language adapter reads can enter the index. Without this,
      // every other eligible file is read and hashed again by each refresh,
      // because no index row remembers it.
      include: (path) => registry.adapterFor(path) !== null,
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
      extractorFingerprint: EXTRACTOR_FINGERPRINT,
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
  return { store, metrics };
}

async function openOrBuildIndex(absoluteRoot: string, refresh: boolean): Promise<OpenIndex> {
  if (refresh) return openBuiltIndex(absoluteRoot);
  const store = openStructuralStore(absoluteRoot);
  if (store === null) return openBuiltIndex(absoluteRoot);
  try {
    if (store.header().complete) return { store, metrics: indexedMetrics(store, 0) };
  } catch (error) {
    store.close();
    throw error;
  }
  store.close();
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
  const opened = await openOrBuildIndex(absoluteRoot, refresh);
  if (refresh || !repairStale) return opened;
  let known: KnownStale | undefined;
  try {
    // Without Git, new files are found only by a scan, so the build decides.
    if (opened.store.header().discoveryMode !== "filesystem") {
      const probe = await probeStaleness(absoluteRoot, opened.store);
      if (!probe.stale) return opened;
      known = { gitState: probe.gitState };
    }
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
