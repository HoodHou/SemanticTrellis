import {
  readVerifiedSource,
  SourceHashMismatchError,
} from "../infrastructure/source-cache.js";
import type { IndexedFile, StructuralIndexReader } from "../ports/structural-index.js";
import { structuralReader, type StructuralIndexSource } from "../structural/memory-index.js";
import {
  cjkBigrams,
  collectTermEvidence,
  createSourceTermMatcher,
  scoreTermEvidence,
  type SymbolTermEvidence,
} from "../structural/source-evidence.js";

const READ_CONCURRENCY = 16;

function normalizedPrefix(value: string | null | undefined): string | null {
  return value?.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "") || null;
}

function unreadable(error: unknown): boolean {
  return error instanceof SourceHashMismatchError ||
    (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT");
}

async function readSourceOrNull(root: string, file: IndexedFile): Promise<string | null> {
  try {
    return await readVerifiedSource(root, file.path, file.hash);
  } catch (error) {
    if (unreadable(error)) return null;
    throw error;
  }
}

/**
 * Scores symbols by query text found in their comments and bodies.
 *
 * Only queries containing Chinese, Japanese, or Korean text read source; any
 * other query returns an empty map without touching the file system. A file
 * that changed or disappeared since the index was repaired contributes nothing.
 *
 * Files are read a few at a time, and a file's symbols are read only when its
 * text contains a query term.
 */
export async function collectSourceEvidence(
  root: string,
  source: StructuralIndexSource,
  query: string,
  pathPrefix: string | null = null,
): Promise<Map<string, number>> {
  const terms = cjkBigrams(query);
  if (terms.length === 0) return new Map();

  const index: StructuralIndexReader = structuralReader(source);
  const prefix = normalizedPrefix(pathPrefix);
  const matcher = createSourceTermMatcher(terms);
  const evidence = new Map<string, SymbolTermEvidence>();
  // Term rarity is measured against every symbol under the prefix.
  const symbolCount = index.termFrequencies([], prefix).documents;
  let after: string | null = null;
  for (;;) {
    const page = index.filePage(after, READ_CONCURRENCY, prefix);
    if (page.length === 0) break;
    const sources = await Promise.all(page.map((file) => readSourceOrNull(root, file)));
    page.forEach((file, position) => {
      const text = sources[position];
      if (text === null || text === undefined) return;
      collectTermEvidence(
        // The outlines belong to the hash the text was verified against.
        () => index.snapshot(() =>
          index.file(file.path)?.hash === file.hash ? index.symbolOutlines(file.path) : [],
        ),
        text,
        matcher,
        evidence,
      );
    });
    after = page[page.length - 1]?.path ?? null;
  }
  return scoreTermEvidence(evidence, terms, symbolCount);
}
