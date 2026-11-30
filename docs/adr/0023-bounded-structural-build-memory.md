# ADR 0023: Bound structural build memory and stream the index

- Status: Accepted
- Date: 2026-11-30

## Context

A long-running MCP server exhausted its host's memory during structural
builds. Measurements on a synthetic C# repository found four causes:

- Parser trees from the ast-grep runtime are native memory released by
  finalizers that run only between event-loop turns. The extraction loop parsed
  every changed file in one synchronous stretch, so 7.2 MB of source peaked at
  2.2 GB of resident memory while the JavaScript heap stayed near 100 MB. A V8
  heap limit does not bound this memory.
- Overlapping tool calls that each found the index stale each ran a complete
  build. Three overlapping calls raised peak memory from 1.4 GB to 2.4 GB and
  could fail while replacing the same index file.
- The index was persisted as one indented JSON document about 11.5 times the
  size of its source. A document above the 512 MB V8 string limit could not be
  serialized, so the index was never saved and every later call rebuilt the
  whole repository.
- Verified source text was cached without a limit, and entries for removed
  files were never dropped.

## Decision

- Yield to the event loop after every parsed file.
- Run one structural build at a time per repository root. A queued caller runs
  after the current build and takes the fresh-index fast path.
- Store the index as newline-delimited JSON records in
  `structural-index.jsonl`: one header, one record per file contribution,
  records of about one million characters for edges and for each lookup map,
  and one end record that carries the contribution and edge counts. The writer
  streams records to a temporary file and the reader streams lines, so neither
  holds the document in one string. This is structural cache schema version 9.
- Treat an index with another schema version, an unknown record, or a missing
  or mismatched end record as absent and rebuild it. Remove the legacy
  `structural-index.json` on the first save.
- Bound the verified source cache to 64 million characters with
  least-recently-used eviction. Drop an entry when its file is missing, and do
  not retain a single source larger than the budget.

## Consequences

- The first build of the 7.2 MB sample peaks at 0.7 GB instead of 2.2 GB. A
  400-file parse loop stays near 0.5 GB instead of reaching 15 GB.
- Three overlapping stale reads parse once and peak at the same memory as one.
- The sample index shrinks from 86 MB to 62 MB, and no record grows with the
  repository.
- A build no longer blocks the event loop. Other requests are served during a
  build, and a read that needs the index waits for it.
- A queued caller still observes repository state at or after its own call, at
  the cost of one extra staleness probe.
- A repository whose text exceeds the cache budget rereads and rehashes evicted
  files during a whole-repository grep.
- The complete index is still held in the JavaScript heap, about 16 times the
  source size in this sample. The V8 heap limit remains the ceiling for very
  large repositories until the planned local database projection exists.
- Existing local indexes are rebuilt once after upgrading.
