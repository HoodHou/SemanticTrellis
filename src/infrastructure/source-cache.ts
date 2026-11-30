import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { digestBytes } from "./digest.js";
import { decodeSourceText } from "./text-decoder.js";

interface CachedSource {
  hash: string;
  size: number;
  mtimeMs: number;
  source: string;
}

export const DEFAULT_SOURCE_CACHE_CHARACTERS = 64 * 1024 * 1024;

export interface SourceCacheUsage {
  entries: number;
  characters: number;
  maxCharacters: number;
}

// Insertion order is recency order: the first key is the least recently used.
const sourceCache = new Map<string, CachedSource>();
let cachedCharacters = 0;
let maxCachedCharacters = DEFAULT_SOURCE_CACHE_CHARACTERS;

function forget(absolutePath: string): void {
  const cached = sourceCache.get(absolutePath);
  if (cached === undefined) return;
  sourceCache.delete(absolutePath);
  cachedCharacters -= cached.source.length;
}

function evictToLimit(): void {
  for (const [absolutePath, cached] of sourceCache) {
    if (cachedCharacters <= maxCachedCharacters) return;
    sourceCache.delete(absolutePath);
    cachedCharacters -= cached.source.length;
  }
}

function remember(absolutePath: string, entry: CachedSource): void {
  forget(absolutePath);
  if (entry.source.length > maxCachedCharacters) return;
  sourceCache.set(absolutePath, entry);
  cachedCharacters += entry.source.length;
  evictToLimit();
}

export function sourceCacheUsage(): SourceCacheUsage {
  return {
    entries: sourceCache.size,
    characters: cachedCharacters,
    maxCharacters: maxCachedCharacters,
  };
}

/** Sets the cache budget in characters and evicts down to it immediately. */
export function setSourceCacheLimit(maxCharacters: number): void {
  maxCachedCharacters = Math.max(0, Math.floor(maxCharacters));
  evictToLimit();
}

export function clearSourceCache(): void {
  sourceCache.clear();
  cachedCharacters = 0;
}

export class SourceHashMismatchError extends Error {
  readonly path: string;
  readonly expectedHash: string;
  readonly actualHash: string;

  constructor(path: string, expectedHash: string, actualHash: string) {
    super(`Structural index is stale for ${path}.`);
    this.name = "SourceHashMismatchError";
    this.path = path;
    this.expectedHash = expectedHash;
    this.actualHash = actualHash;
  }
}

export async function readVerifiedSource(
  root: string,
  path: string,
  expectedHash: string,
): Promise<string> {
  const absolutePath = resolve(root, path);
  let fileStat;
  try {
    fileStat = await stat(absolutePath);
  } catch (error) {
    forget(absolutePath);
    throw error;
  }
  const cached = sourceCache.get(absolutePath);
  if (
    cached?.hash === expectedHash &&
    cached.size === fileStat.size &&
    cached.mtimeMs === fileStat.mtimeMs
  ) {
    sourceCache.delete(absolutePath);
    sourceCache.set(absolutePath, cached);
    return cached.source;
  }

  const bytes = await readFile(absolutePath);
  const actualHash = digestBytes(bytes);
  if (actualHash !== expectedHash) {
    forget(absolutePath);
    throw new SourceHashMismatchError(path, expectedHash, actualHash);
  }
  const source = decodeSourceText(bytes, path);
  remember(absolutePath, {
    hash: actualHash,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    source,
  });
  return source;
}

export function rememberVerifiedSource(
  root: string,
  path: string,
  hash: string,
  size: number,
  mtimeMs: number,
  source: string,
): void {
  remember(resolve(root, path), { hash, size, mtimeMs, source });
}
