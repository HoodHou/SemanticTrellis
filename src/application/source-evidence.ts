import type { StructuralIndex } from "../domain/structural.js";
import {
  readVerifiedSource,
  SourceHashMismatchError,
} from "../infrastructure/source-cache.js";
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

/**
 * Scores symbols by query text found in their comments and bodies.
 *
 * Only queries containing Chinese, Japanese, or Korean text read source; any
 * other query returns an empty map without touching the file system. A file
 * that changed or disappeared since the index was repaired contributes nothing.
 */
export async function collectSourceEvidence(
  root: string,
  index: StructuralIndex,
  query: string,
  pathPrefix: string | null = null,
): Promise<Map<string, number>> {
  const terms = cjkBigrams(query);
  if (terms.length === 0) return new Map();

  const prefix = normalizedPrefix(pathPrefix);
  const contributions = Object.values(index.contributions).filter(
    (contribution) =>
      prefix === null || contribution.path === prefix || contribution.path.startsWith(`${prefix}/`),
  );
  const matcher = createSourceTermMatcher(terms);
  const evidence = new Map<string, SymbolTermEvidence>();
  let symbolCount = 0;
  let next = 0;
  await Promise.all(Array.from(
    { length: Math.min(READ_CONCURRENCY, contributions.length) },
    async () => {
      while (next < contributions.length) {
        const contribution = contributions[next];
        next += 1;
        if (contribution === undefined) continue;
        symbolCount += contribution.symbols.length;
        let source: string;
        try {
          source = await readVerifiedSource(root, contribution.path, contribution.hash);
        } catch (error) {
          if (unreadable(error)) continue;
          throw error;
        }
        collectTermEvidence(contribution.symbols, source, matcher, evidence);
      }
    },
  ));
  return scoreTermEvidence(evidence, terms, symbolCount);
}
