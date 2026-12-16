# Round 5: acceptance run for the round-4 fixes

Date: 2026-08-19 afternoon (follows `2026-08-19-context-retrieval-round4.md`)
Target: SemanticTrellis, working tree ahead of `db83256` (+1,060/-116 across 36
files since round 4; dist rebuilt 15:22). Scope: verify the three acceptance
targets round 4 set, plus the mechanism fix that landed alongside them. The
agent control lanes were deliberately not rerun — their cost curves are
established across rounds 2-4, and ground truth was re-anchored by direct
reads instead (the mechanism moved; see below).

## Acceptance verdicts — 3 of 3 pass

**1. Clean top-4 on the benchmark query — PASS.**
`semantic_trellis_ask` (new default `limit: 4`) returned exactly the four
correct symbols, all in `src/application/curate.ts`, with bodies:
`applyValidatedCurationPatch` (723), `validationToken` (428),
`validateCurationPatch` (386), `CurationValidation` (363). The round-4
`apply*` false positives are gone and score separation is wide — term-rarity
weighting is in effect (round 4: true hit 184 vs noise 172; now 723 vs
nothing).

**2. Payload ≤7k chars — PASS.**
6,392 chars (~1.6k tokens), down 4.1× from round 4's 26.4k, with all four
bodies still inline. Implementation surfaced by its own test name:
"returns query-aware eight-line ask cruxes with an explicit full-body mode"
(`test/structure.test.ts`) — the graft-style crux with `maxSourceCharacters`
now optional/adaptive.

**3. Third sub-question closed by chained grep — PASS.**
`ask` → `grep "Graph patch rejected"` (0.05 s) leads with the
`applyGraphPatch` group in `src/domain/graph.ts`, hits at lines 179, 189, 218
— precisely the three rejection throws (locked-modification, locked-removal,
audit gate). Referential integrity located. **Two calls, 0.50 s total,
~9k chars (~2.3k tokens): 3/3 sub-questions.** First index-tool lane in this
series to fully answer the benchmark question.

## The mechanism fix: token now covers the review queue

Round 4's docs-lane finding (validation token bound only graph + patch;
`mark-reviewed` targets unprotected between validate and apply) was fixed as a
mechanism change, not a doc note:

- `validationToken` is now a 5-tuple digest — operation tag,
  **schemaVersion: 2**, `currentGraphDigest`, `patch`, and
  **`reviewStateDigest`** (digest of the queue entries relevant to the patch's
  mark-reviewed paths) — `src/application/curate.ts:52-64`.
- Apply-side error message now names all three invalidation causes: "The
  graph, patch, or reviewed queue entries changed; validate again…".
- Covered by `test/project-flow.test.ts:162`
  (`rejects.toThrow(/reviewed queue entries changed/)`), and
  `reviewStateDigest` is exposed in the MCP validation output schema.

Note for lane comparability: this shifted `curate.ts` spans
(`validationToken` :52-64, `validateCurationPatch` :66-93,
`applyValidatedCurationPatch` :95-126). Prior-round line citations for
curate.ts refer to schemaVersion-1 layout.

## Economics this round

| Lane | Wall time | Payload | Coverage |
|---|---|---|---|
| strellis ask ×1 | 0.28 s | 6,392 chars (~1.6 k tok) | 2/3 with bodies |
| strellis ask + grep ×2 | 0.50 s | ~9 k chars (~2.3 k tok) | **3/3** |
| graft ask ×1 (auto-refreshed 11 files) | 2.94 s | ~2.0 k tok | 2/3 |

The ask pack alone is now slightly leaner than graft's (1.6k vs 2.0k tokens)
at equal coverage — round 4's 4× economy gap is closed. For reference, the
agent lanes answered 3/3 at 41-44k tokens (grep) and 72-75k (docs) in rounds
2-4.

## strellis trajectory across the series

| Round | Lane shape | Coverage | Cost |
|---|---|---|---|
| 2 | search ×1 | 0/3 (orientation only) | 0.4 s |
| 3 | search + grep ×2 | ~2/3 | 0.19 s |
| 4 | ask ×1 | 2/3, 26.4 k chars | 0.06 s |
| 5 | ask + grep ×2 | **3/3, ~9 k chars** | 0.50 s |

Remaining niceties, none blocking: the chained grep's other groups were test
callbacks (a `kinds`/test de-boost filter on grep would tidy it), and the
series' standing suggestions not yet observed landed (scan mtime prefilter,
regex deadline, trace near-miss suggestions) carry over from the round-3
review.
