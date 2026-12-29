# ADR 0060: Curated context guardrails, domain glossary aliases, and pre-review impact analysis

- Status: Accepted
- Date: 2026-12-16

## Context

Even when a repository has a curated semantic graph containing `locked`
architectural boundaries and `invariant` rules, coding agents reading code
through `trace`, `file_symbols`, or `ask` can miss those guardrails unless they
explicitly issue an extra graph lookup. Likewise, teams that design in another
language, such as Chinese, refer to systems by terms of that language whose
source identifiers are English abbreviations.

In addition, human reviewers triaging large review queues need a deterministic
pre-review summary showing upstream callers, xLua hotfix boundaries, protocol
and config-table touches, locked nodes, invariants, and governing skills for a
changed file set.

## Decision

1. Extend `SemanticNode` with backward-compatible optional fields:
   - `aliases?: string[]` — curated Chinese/English glossary terms indexed by
     `searchGraph` (`matchedFields: ["aliases"]`).
   - `skills?: string[]` — governing skill names attached to a curated node.
2. Add pure domain helper `curatedContextForPaths(graph, paths)` in
   `src/domain/query.ts` to collect owning curated nodes, directly attached or
   edge-connected `invariant` nodes, and governing `skills`.
3. Automatically attach compact `curated` context to `trace`, `file_symbols`,
   and `ask` responses whenever matching curated nodes exist (omitted when the
   graph has no matching nodes so uncurated repositories carry zero overhead).
4. Add `analyzeProjectImpact` (`src/application/impact.ts`), CLI `strellis
   impact`, and MCP `semantic_trellis_impact` (plus `--no-refresh` support on
   `strellis mcp` for pooled read-only servers) producing a deterministic
   pre-review tier (`must-review`, `verify`, `fast`) with explicit evidence.

## Consequences

- Agents automatically see governing invariants, locked boundaries, and bound
  skills alongside traced source without extra tool calls.
- A host that serves several agents can pool warm `strellis mcp --mode query
  --no-refresh` processes and attach the impact report to a change before it
  is reviewed.
