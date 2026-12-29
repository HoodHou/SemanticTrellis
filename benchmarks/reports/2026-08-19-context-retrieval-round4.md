# Context retrieval round 4: strellis ask vs a rebuilt graft

Date: 2026-08-19 (follows the two 2026-08-18 reports)
Target: SemanticTrellis at `db83256` plus 32 uncommitted files — 56 indexed
files, 791 structural symbols, 3,534 references. Since round 3 the repo gained
`semantic_trellis_ask` / `semantic_trellis_symbol_search`, a C# adapter
(ast-grep), the AI-bootstrap tool family (18 MCP tools total), an MIT license,
and most of the round-3 optimization recommendations (verified below). The
graft index was rebuilt this round at the maintainer's request.

Same question as rounds 2-3 (guarded curation: token generation, stale-token
rejection, referential integrity).

## Results

| Lane | Wall time | Result size | Calls | Coverage at file:line |
|---|---|---|---|---|
| strellis `ask` ×1 | 0.06 s query | 26.4 k chars (~6.6 k tok), bodies inline | 1 | 2/3 |
| strellis search → grep → ask | 0.57 s total | ~40 k chars (~10 k tok) | 3 | 2/3 + curated orientation |
| graft (rebuilt) | build 3.06 s + ask 1.96 s | pack ~1.7 k tok, bodies inline | 1 (+build) | ~2/3 |
| plain grep | 81 s | 41.4 k tok | 13 | 3/3 (spot-checked) |
| docs-first | 299 s | 75.0 k tok | 24 | 3/3 + 5 consistency findings |

## Head-to-head: `semantic_trellis_ask` vs `graft ask`, identical query

First direct comparison — one natural-language call each:

- **Coverage parity.** Both return token generation and the stale-token
  rejection with full source bodies; neither surfaces the referential-integrity
  implementation in `src/domain/graph.ts` (both show only its call sites inside
  `curate.ts` bodies). 2/3 each.
- **Latency**: strellis 0.06 s in-process vs graft 1.96 s CLI (npx spawn
  dominates graft's figure; its engine time is likely comparable).
- **Token economy**: graft's pack is ~4× leaner (1.7 k vs ~6.6 k tokens).
  Graft inlines an ≤8-line crux per hit by default; strellis inlines whole
  bodies up to `maxSourceCharacters` (default 20 k), and one hit this round was
  a 355-line test block.
- **Precision**: graft's top-5 had zero noise this round; strellis ask carried
  two false positives (`applyChunkSummarySubmissions` / `applyFileSummary...`,
  scored 172 vs 184 for the true second hit) — the scorer has no term-rarity
  (IDF) weighting, so the common query word "apply" nearly outranks the rare
  word "validationToken".
- **Unique to strellis**: per-hit `curatedNodeIds` (both real hits attribute to
  `application-workflows`), hash-verified bodies, and build telemetry
  (`reusedFiles: 56, parsedFiles: 0, resolvedFiles: 0`) in every response.
- **Lifecycle**: graft returned to near-perfect only because its index was
  rebuilt this round; round 3 showed the same call scoring zero after the local
  cache was deleted. strellis's index self-repairs inside the query path (see
  below), which removes that failure mode by construction.

## Round-3 recommendations — verified landed

Checked in source this round, all with tests or observed behavior:

1. **Stale auto-repair (was P0)** — `grepStructure` now repairs stale files
   in-query by default; `repairStale: false` opts out and throws
   (`test/structure.test.ts:189-215` exercises both paths).
2. **Incremental edge resolution (was P1)** — `referenceFilesByName` /
   `referenceNamesByFile` reverse indexes persist in the structural index;
   changed files re-resolve partially (`src/application/structure.ts:288-355`),
   surfaced as `resolvedFiles` in build metrics (0 on a warm query).
3. **Source cache** — `src/infrastructure/source-cache.ts`; `saveGraph` also
   updates an in-memory cache (`project-store.ts:278`).
4. **`contextLines` / `includeBody`** — exposed on grep (0-20) and ask
   (default true, bounded by `maxSourceCharacters`).
5. **Ranked natural-language ask + symbol search** —
   `semantic_trellis_ask` / `semantic_trellis_symbol_search`.
6. **Callback symbol synthesis** — call expressions with string first args
   produce symbols; `it "..."` test blocks now appear as ranked, attributable
   symbols instead of falling to `#file`.
7. **Hit `column`** — `match.index + 1` in grep hits.

Also landed from round 3's doc notes: `curation-patches.md` now states the
identical-upsert exception for locked nodes explicitly (verified at :25-33).

## New findings this round

- **Ask scoring needs rarity weighting.** Common words dominate: two `apply*`
  bootstrap functions nearly tied the true second hit. An IDF-style weight (or
  down-weighting matches that only hit frequent terms) would likely have
  produced a clean top-4. A `kinds` filter (or default test-file de-boost)
  would also keep `it`-block symbols out of mechanism questions.
- **Ask payload budget.** Bodies are allocated hit-order-first; a 355-line test
  body consumed budget that hits 5-6 could not use. A crux-first allocation
  (head of body + rejection lines, like graft's ≤8-line crux) would cut the
  payload ~4× at equal answer value.
- **Provenance severity is two-tier but reads as one in docs**:
  `invalid-source-path` rejects (error) while `stale-source-path` only warns
  (`graph.ts:69-76` vs `:85-92`); `overview.md` implies provenance checking
  blocks uniformly.
- **The validation token does not cover the review queue.** Token = digest of
  graph + patch only; `mark-reviewed` targets can change between validate and
  apply without invalidating the token. Defensible (the queue is disposable
  local state, not canonical), but worth one sentence in
  `curation-patches.md`.
- **Docs-first lane cost rose with doc growth** (239 s → 299 s; 745 doc lines
  read) while still being the only lane to produce the two findings above.

## Reading

strellis has closed the capability gap this series set out to measure: one
`ask` call now matches a freshly-built graft ask on coverage, with provenance
attribution graft lacks and without graft's index-lifecycle failure mode. The
remaining deltas are economy (4× payload) and precision (no IDF), both scoring
/budgeting tweaks rather than architecture. Next rerun after those two tweaks
should target: clean top-4 on this query, ≤7 k chars, and a third sub-question
close via `grep "Graph patch rejected"` chained from ask output.
