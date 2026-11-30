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
} from "../domain/structural.js";
import { digestBytes, incrementalDigest } from "../infrastructure/digest.js";
import { yieldBetweenBatches, yieldToEventLoop } from "../infrastructure/event-loop.js";
import { loadConfig, loadSnapshot } from "../infrastructure/project-store.js";
import { readGitRepositoryState } from "../infrastructure/repository-state.js";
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
  withCrossLayerReferences,
  type CrossLayerCatalog,
} from "../structural/cross-layer.js";
import { EXTRACTOR_FINGERPRINT, pathMayHaveStructure } from "../structural/freshness.js";
import { resolutionLookupKeys, resolveFileReferences } from "../structural/resolver.js";

const FILE_PAGE = 512;
const RESOLUTION_PAGE = 128;
const YIELD_INTERVAL_MS = 25;
const FINISH_ATTEMPTS = 5;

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

async function hasStaleContribution(root: string, reader: StructuralIndexReader): Promise<boolean> {
  const header = reader.header();
  if (!header.complete || header.extractorFingerprint !== EXTRACTOR_FINGERPRINT) {
    freshDirectoryStamps.delete(root);
    return true;
  }
  // Taken before Git is asked, so a file created during the probe changes the
  // next stamp and is not mistaken for part of the clean state.
  let directories: string | null = null;
  if (header.discoveryMode === "git") {
    if (await indexedFilesDiffer(root, reader)) {
      freshDirectoryStamps.delete(root);
      return true;
    }
    directories = await directoryStamp(root, reader);
    const fresh = freshDirectoryStamps.get(root);
    if (
      fresh !== undefined &&
      fresh.revision === header.repositoryRevision &&
      fresh.directories === directories
    ) {
      return false;
    }
  }
  const gitState = await readGitRepositoryState(root);
  if (header.discoveryMode === "git" && gitState !== null) {
    if (gitState.revision !== header.repositoryRevision) {
      return true;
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
      return false;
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
      return true;
    }
    for (const path of gitState.changedPaths) {
      const indexed = reader.file(path);
      const adapter = registry.adapterFor(path);
      if (!allowed(path)) {
        if (indexed !== null) {
          return true;
        }
        continue;
      }
      if (indexed === null || adapter?.version !== indexed.extractorVersion) {
        return true;
      }
      try {
        const bytes = await readFile(resolve(root, path));
        if (digestBytes(bytes) !== indexed.hash) {
          return true;
        }
      } catch {
        return true;
      }
    }
    freshDirectoryStamps.set(root, {
      revision: header.repositoryRevision ?? "",
      directories: directories ?? await directoryStamp(root, reader),
    });
    return false;
  }
  return indexedFilesDiffer(root, reader);
}

const buildQueues = new Map<string, Promise<void>>();

/**
 * Refreshes the structural index, one build at a time per repository root.
 *
 * Overlapping callers wait for the running build and then take the fresh-index
 * fast path, so a burst of stale reads scans, parses, and persists the
 * repository once instead of once per caller.
 */
export function buildStructuralIndex(root: string): Promise<StructuralBuildResult> {
  const absoluteRoot = resolve(root);
  const queued = buildQueues.get(absoluteRoot) ?? Promise.resolve();
  const result = queued.then(() => runStructuralBuild(absoluteRoot));
  const settled = result.then(() => undefined, () => undefined);
  buildQueues.set(absoluteRoot, settled);
  void settled.then(() => {
    if (buildQueues.get(absoluteRoot) === settled) buildQueues.delete(absoluteRoot);
  });
  return result;
}

async function runStructuralBuild(absoluteRoot: string): Promise<StructuralBuildResult> {
  try {
    return await refreshStructuralIndex(absoluteRoot);
  } catch (error) {
    if (!isUnreadableStructuralStore(error)) throw error;
    // The index is disposable: an unreadable database is rebuilt from source.
    discardStructuralStore(absoluteRoot);
    return refreshStructuralIndex(absoluteRoot);
  }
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

async function refreshFile(
  root: string,
  store: StructuralIndexWriter,
  file: FileRecord,
  adapter: LanguageAdapter,
  catalog: (() => CrossLayerCatalog) | null,
  catalogEpoch: number,
  trackDefinitions: boolean,
  counters: BuildCounters,
): Promise<void> {
  counters.filesSupported += 1;
  const prior = store.file(file.path);
  if (
    prior !== null &&
    prior.hash === file.hash &&
    prior.extractorVersion === adapter.version
  ) {
    if (prior.sourceSize !== file.size || prior.sourceMtimeMs !== (file.mtimeMs ?? 0)) {
      store.touchFile(file.path, file.size, file.mtimeMs ?? 0);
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
  store.replaceFile(contribution, { document, catalogEpoch, trackDefinitions });
  rememberVerifiedSource(root, file.path, parsed.hash, parsed.size, parsed.mtimeMs, parsed.source);
  counters.parsedFiles += 1;
  if (document) counters.parsedDocuments += 1;
  // Parser trees are native memory released only between event-loop turns.
  await yieldToEventLoop();
}

/** Rescans the literal references of code files that predate the catalog. */
async function refreshLiteralReferences(
  root: string,
  store: StructuralIndexWriter,
  catalog: CrossLayerCatalog,
  catalogEpoch: number,
): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const page = store.staleCatalogPage(catalogEpoch, after, RESOLUTION_PAGE);
    if (page.length === 0) return;
    const unchanged: string[] = [];
    for (const path of page) {
      const contribution = store.contribution(path);
      if (contribution === null) continue;
      // An empty catalog matches no literal, so the text is not needed.
      let source = "";
      if (catalog.size > 0) {
        try {
          source = await readVerifiedSource(root, path, contribution.hash);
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

/** Resolves every file that is marked, one transaction per file. */
async function resolvePendingFiles(store: StructuralIndexWriter): Promise<number> {
  store.markPendingResolutions();
  const lookup = store.symbolLookup();
  let resolvedFiles = 0;
  let lastYield = performance.now();
  for (;;) {
    const page = store.pendingResolutionPage(RESOLUTION_PAGE);
    if (page.length === 0) return resolvedFiles;
    let progressed = false;
    for (const path of page) {
      const input = store.resolutionInput(path);
      if (input === null) continue;
      lookup.useFileSymbols(input.symbols);
      lookup.prime(resolutionLookupKeys(lookup, input.references));
      const resolved = resolveFileReferences(lookup, input.references);
      const stored = store.writeResolution(
        path,
        resolved.targets.map((target) => target?.id ?? null),
        resolved.metrics,
      );
      if (stored) {
        resolvedFiles += 1;
        progressed = true;
      }
      if (performance.now() - lastYield >= YIELD_INTERVAL_MS) {
        await yieldBetweenBatches();
        lastYield = performance.now();
      }
    }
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

async function refreshStructuralIndex(absoluteRoot: string): Promise<StructuralBuildResult> {
  const started = performance.now();
  const existing = openStructuralStore(absoluteRoot);
  if (existing !== null) {
    try {
      if (!await hasStaleContribution(absoluteRoot, existing)) {
        return buildResult(absoluteRoot, indexedMetrics(existing, elapsed(started)));
      }
    } finally {
      existing.close();
    }
  }
  const config = await loadConfig(absoluteRoot);
  const snapshot = await loadSnapshot(absoluteRoot);
  // Compiler-backed adapters are intentionally loaded only for a real refresh.
  // Read-only cached grep/trace processes should not pay the TypeScript Compiler
  // API startup cost.
  const { createDefaultLanguageRegistry } = await import("../structural/registry.js");
  const registry = createDefaultLanguageRegistry();
  const repositoryState = await readGitRepositoryState(absoluteRoot);
  const store = createStructuralStore(absoluteRoot);
  try {
    const previous = store.header();
    // An empty index resolves every file, so definition changes need no tracking.
    const trackDefinitions = store.fileCount() > 0;
    const snapshotFiles = new Map((snapshot?.files ?? []).map((file) => [file.path, file]));
    const forceHash = repositoryState === null
      ? false
      : previous.repositoryRevision !== repositoryState.revision
        ? true
        : new Set(repositoryState.changedPaths);
    const scan = await scanRepositoryDetailed(absoluteRoot, config.source, {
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

    let removedFiles = 0;
    let after: string | null = null;
    for (;;) {
      const page = store.filePage(after, FILE_PAGE);
      if (page.length === 0) break;
      for (const indexed of page) {
        if (supported.has(indexed.path)) continue;
        if (store.removeFile(indexed.path, trackDefinitions)) removedFiles += 1;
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
      await refreshFile(absoluteRoot, store, file, adapter, null, 0, trackDefinitions, counters);
    }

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
        file,
        adapter,
        currentCatalog,
        catalogState.epoch,
        trackDefinitions,
        counters,
      );
    }

    if (store.staleCatalogPage(catalogState.epoch, null, 1).length > 0) {
      await refreshLiteralReferences(absoluteRoot, store, currentCatalog(), catalogState.epoch);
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
  } finally {
    store.close();
  }
}

interface OpenIndex {
  store: SqliteStructuralStore;
  metrics: StructuralBuildMetrics;
}

async function openBuiltIndex(absoluteRoot: string): Promise<OpenIndex> {
  const metrics = (await buildStructuralIndex(absoluteRoot)).metrics;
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
  let stale: boolean;
  try {
    stale = opened.store.header().discoveryMode === "filesystem" ||
      await hasStaleContribution(absoluteRoot, opened.store);
  } catch (error) {
    opened.store.close();
    throw error;
  }
  if (!stale) return opened;
  opened.store.close();
  return openBuiltIndex(absoluteRoot);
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
