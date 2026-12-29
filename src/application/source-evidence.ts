import type { StructuralIndexReader } from "../ports/structural-index.js";
import { structuralReader, type StructuralIndexSource } from "../structural/memory-index.js";
import {
  cjkBigrams,
  collectTermEvidence,
  createSourceTermMatcher,
  scoreTermEvidence,
  type SymbolTermEvidence,
} from "../structural/source-evidence.js";
import { readIndexedSource } from "./indexed-source.js";

const READ_CONCURRENCY = 16;
// File rows fetched at once; their sources are still read a few at a time.
const FILE_PAGE = 512;

function normalizedPrefix(value: string | null | undefined): string | null {
  return value?.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "") || null;
}

/**
 * Scores symbols by query text found in their comments and bodies.
 *
 * Only queries containing Chinese, Japanese, or Korean text read source; any
 * other query returns an empty map without touching the file system. A file
 * that changed or went away since it was indexed contributes nothing and joins
 * `stale`.
 *
 * Files are read a few at a time, and a file's symbols are read only when its
 * text contains a query term.
 */
export async function collectSourceEvidence(
  root: string,
  source: StructuralIndexSource,
  query: string,
  pathPrefix: string | null = null,
  stale: Set<string> = new Set(),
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
    // Only the files whose text holds one of the terms, where that is known.
    const page = index.sourceTermFilePage(terms, after, FILE_PAGE, prefix);
    if (page.length === 0) break;
    for (let start = 0; start < page.length; start += READ_CONCURRENCY) {
      const files = page.slice(start, start + READ_CONCURRENCY);
      const sources = await Promise.all(files.map((file) =>
        readIndexedSource(root, file.path, file.hash, stale, { sweep: true })));
      files.forEach((file, position) => {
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
    }
    after = page[page.length - 1]?.path ?? null;
  }
  return scoreTermEvidence(evidence, terms, symbolCount);
}
