import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import {
  STRUCTURAL_SCHEMA_VERSION,
  type FileContribution,
  type StructuralEdge,
  type StructuralIndex,
  type StructuralResolutionMetrics,
} from "../domain/structural.js";
import { writeTextFileChunks } from "./json-store.js";
import { projectLayout } from "./layout.js";

interface CachedIndex {
  size: number;
  mtimeMs: number;
  index: StructuralIndex;
}

const indexCache = new Map<string, CachedIndex>();

// The index is stored as newline-delimited JSON records so neither side ever
// needs the complete document in one string. Each record stays near this size.
const RECORD_BATCH_CHARACTERS = 1024 * 1024;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT";
}

function* batchedRecords(
  record: string,
  items: Iterable<string>,
  open: string,
  close: string,
): Generator<string> {
  const prefix = `{"record":${JSON.stringify(record)},"values":${open}`;
  let batch: string[] = [];
  let characters = 0;
  for (const item of items) {
    batch.push(item);
    characters += item.length;
    if (characters < RECORD_BATCH_CHARACTERS) continue;
    yield `${prefix}${batch.join(",")}${close}}\n`;
    batch = [];
    characters = 0;
  }
  if (batch.length > 0) yield `${prefix}${batch.join(",")}${close}}\n`;
}

function* serializedItems(values: readonly unknown[]): Generator<string> {
  for (const value of values) yield JSON.stringify(value);
}

function* serializedEntries(values: Record<string, unknown>): Generator<string> {
  for (const key of Object.keys(values)) {
    yield `${JSON.stringify(key)}:${JSON.stringify(values[key])}`;
  }
}

/** Serializes an index as newline-terminated JSON records. */
export function* structuralIndexRecords(index: StructuralIndex): Generator<string> {
  yield `${JSON.stringify({
    record: "header",
    schemaVersion: index.schemaVersion,
    discoveryMode: index.discoveryMode,
    repositoryRevision: index.repositoryRevision,
    untrackedPaths: index.untrackedPaths,
    resolution: index.resolution,
    extractorFingerprint: index.extractorFingerprint,
  })}\n`;
  let contributions = 0;
  for (const contribution of Object.values(index.contributions)) {
    contributions += 1;
    yield `${JSON.stringify({ record: "contribution", value: contribution })}\n`;
  }
  yield* batchedRecords("edges", serializedItems(index.edges), "[", "]");
  yield* batchedRecords(
    "resolutionByFile",
    serializedEntries(index.resolutionByFile),
    "{",
    "}",
  );
  yield* batchedRecords(
    "referenceFilesByName",
    serializedEntries(index.referenceFilesByName),
    "{",
    "}",
  );
  yield* batchedRecords(
    "referenceNamesByFile",
    serializedEntries(index.referenceNamesByFile),
    "{",
    "}",
  );
  yield `${JSON.stringify({ record: "end", contributions, edges: index.edges.length })}\n`;
}

async function* readLines(path: string): AsyncGenerator<string> {
  let pending: Buffer[] = [];
  const stream = createReadStream(path, { highWaterMark: READ_CHUNK_BYTES });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0x0a, start);
      if (end < 0) break;
      const tail = chunk.subarray(start, end);
      yield pending.length === 0
        ? tail.toString("utf8")
        : Buffer.concat([...pending, tail]).toString("utf8");
      pending = [];
      start = end + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length > 0) yield Buffer.concat(pending).toString("utf8");
}

function copyEntries<T>(values: unknown, target: Record<string, T>): boolean {
  if (!isRecord(values)) return false;
  for (const key of Object.keys(values)) target[key] = values[key] as T;
  return true;
}

/**
 * Reads an index document. Returns null when the file is missing, uses another
 * schema version, or is incomplete; the caller rebuilds the disposable index.
 */
export async function readStructuralIndexFile(path: string): Promise<StructuralIndex | null> {
  let header: Record<string, unknown> | null = null;
  let complete = false;
  let contributionCount = 0;
  const contributions: Record<string, FileContribution> = {};
  const edges: StructuralEdge[] = [];
  const resolutionByFile: Record<string, StructuralResolutionMetrics> = {};
  // Reference names are source identifiers, so "__proto__" must stay a plain key.
  const referenceFilesByName = Object.create(null) as Record<string, string[]>;
  const referenceNamesByFile: Record<string, string[]> = {};
  try {
    for await (const text of readLines(path)) {
      if (text.length === 0) continue;
      if (complete) return null;
      const record = JSON.parse(text) as unknown;
      if (!isRecord(record)) return null;
      if (header === null) {
        if (record.record !== "header") return null;
        if (record.schemaVersion !== STRUCTURAL_SCHEMA_VERSION) return null;
        if (record.discoveryMode !== "git" && record.discoveryMode !== "filesystem") return null;
        if (!Array.isArray(record.untrackedPaths) || !isRecord(record.resolution)) return null;
        header = record;
        continue;
      }
      switch (record.record) {
        case "contribution": {
          const value = record.value;
          if (!isRecord(value) || typeof value.path !== "string") return null;
          contributions[value.path] = value as unknown as FileContribution;
          contributionCount += 1;
          break;
        }
        case "edges":
          if (!Array.isArray(record.values)) return null;
          for (const edge of record.values) edges.push(edge as StructuralEdge);
          break;
        case "resolutionByFile":
          if (!copyEntries(record.values, resolutionByFile)) return null;
          break;
        case "referenceFilesByName":
          if (!copyEntries(record.values, referenceFilesByName)) return null;
          break;
        case "referenceNamesByFile":
          if (!copyEntries(record.values, referenceNamesByFile)) return null;
          break;
        case "end":
          if (record.contributions !== contributionCount || record.edges !== edges.length) {
            return null;
          }
          complete = true;
          break;
        default:
          return null;
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError || isMissingFile(error)) return null;
    throw error;
  }
  if (header === null || !complete) return null;
  return {
    schemaVersion: STRUCTURAL_SCHEMA_VERSION,
    discoveryMode: header.discoveryMode as StructuralIndex["discoveryMode"],
    repositoryRevision: (header.repositoryRevision ?? null) as string | null,
    untrackedPaths: header.untrackedPaths as string[],
    contributions,
    edges,
    resolution: header.resolution as unknown as StructuralResolutionMetrics,
    resolutionByFile,
    referenceFilesByName,
    referenceNamesByFile,
    extractorFingerprint: header.extractorFingerprint as string,
  };
}

export async function loadStructuralIndex(root: string): Promise<StructuralIndex | null> {
  const path = projectLayout(root).structuralIndexFile;
  let fileStat;
  try {
    fileStat = await stat(path);
  } catch (error) {
    if (isMissingFile(error)) {
      indexCache.delete(path);
      return null;
    }
    throw error;
  }
  const cached = indexCache.get(path);
  if (cached?.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
    return cached.index;
  }
  const index = await readStructuralIndexFile(path);
  if (index === null) {
    indexCache.delete(path);
    return null;
  }
  indexCache.set(path, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, index });
  return index;
}

export async function saveStructuralIndex(root: string, index: StructuralIndex): Promise<void> {
  const layout = projectLayout(root);
  const path = layout.structuralIndexFile;
  await writeTextFileChunks(path, structuralIndexRecords(index));
  // Schema versions before 9 stored one JSON document under this name.
  await rm(layout.legacyStructuralIndexFile, { force: true });
  const fileStat = await stat(path);
  indexCache.set(path, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, index });
}
