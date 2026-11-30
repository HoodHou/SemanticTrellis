# ADR 0024: Store the structural index in SQLite

- Status: Accepted
- Date: 2026-11-30

## Context

ADR 0023 bounded native parser memory and streamed the index file, but every
process that builds or queries the index still loads all of it into the
JavaScript heap. On a call-dense C# sample a cold-loaded index uses about 9.4
times the source size in heap (references 56%, symbols 22%, edges 22%), and a
first build ends at about 29 times the source size. Extrapolated from that one
sample, the default V8 heap limit is reached at 100-140 MB of source.

The index object is not the only structure that grows with the repository:

- `scanRepositoryDetailed` keeps the decoded text of every file it hashes, and
  the build keeps two more maps of the same strings, so a first build holds
  all source text at once.
- A changed document symbol makes the build read every code file into one map
  before it rescans string literals.
- Every query recomputes build metrics, a path-to-hash map, and an in-degree
  map over the complete index. Grep also holds every source file and its split
  lines until the call returns.
- An incremental build loads the complete index and rewrites the complete file
  to change one contribution.
- `sync` holds the previous and the next index at the same time to classify
  review items. `review-context.ts` reads no structural data; it returns the
  deltas that sync stored in the review queue.

## Decision

### Engine

- Use the built-in `node:sqlite` module. No package is added.
- Raise `engines.node` from `>=22` to `>=22.13.0`. The Node.js documentation
  says the module was added in 22.5.0 behind `--experimental-sqlite`, needs no
  flag from 22.13.0 and 23.4.0, and is a release candidate from 24.15.0 and
  25.7.0. On the 22 line it stays "active development".
- Use only the API present in 22.13.0: `DatabaseSync`, `exec`, `prepare`, and
  statement `run`, `get`, `all`, and `iterate`. The busy timeout is set with a
  pragma because the constructor option arrived in 22.16.0. Node.js 26 names
  the class `Database` and keeps `DatabaseSync` as a deprecated alias; the
  adapter takes `Database` when it exists.
- Loading the module prints one `ExperimentalWarning` to stderr where it is
  still experimental. On 24.13.0 stdout stayed empty, so the MCP stdio
  protocol is not affected. One infrastructure file loads the module with
  `process.getBuiltinModule` and drops exactly that warning during the
  synchronous load. Every other warning passes through.
- A runtime that cannot load the module fails with an error that names the
  required Node.js version.

### Store

The index is `.semantic-trellis/local/structural-index.sqlite`. This is
structural cache schema version 10, stored in `PRAGMA user_version` next to a
fixed `application_id`. The store asks for the write-ahead log with
`synchronous = NORMAL` and accepts the journal mode SQLite grants. The page
cache is capped at 64 MB per connection. SQLite keeps `-wal` and `-shm`
siblings while a connection is open.

| Table | Content |
| --- | --- |
| `meta` | Discovery mode, repository revision, untracked paths, extractor fingerprint, cross-layer fingerprint and generation, build state, metric totals |
| `files` | One row per contribution: path, basename, directory, lowercase path, hash, size, modification time, language, extractor version, test-path flag, document flag, cross-layer generation, row counts, resolution metrics, needs-resolution flag |
| `symbol_ids` | Integer key for each symbol id string |
| `symbols` | File, ordinal, key, name, qualified name, reversed qualified name, kind, span, signature, lowercase search text, parent key, call arity, partial flag |
| `refs` | File, ordinal, reference id, owner key, kind, target name, target qualifier, argument count, line, column, resolved target key |
| `diagnostics` | File, ordinal, code, message, line, column |
| `pending_names` | Definition names changed since the last resolution pass |

There is no edge table. A resolved edge is a reference row with a target key:
`from` is the owner, `kind` and `referenceId` come from the reference, and the
edge id is rebuilt from those four parts. A key in `symbol_ids` outlives its
symbol, so an edge can keep naming a removed symbol until its file is resolved
again, as it does today. A reference id is stored without its owner prefix
when it starts with the owner symbol id, and is rebuilt on read.

| Index | Replaces |
| --- | --- |
| `files(path)`, unique | `contributions[path]` |
| `files(basename)` | The basename scan in `symbolsForFile` and the path-suffix scan for imports |
| `files(directory)` | The directory list of the freshness stamp |
| `symbol_ids(value)`, unique, and `symbols(key)` | `symbolsById` |
| `symbols(file_id, ordinal)` | `contribution.symbols` |
| `symbols(name)` | The resolver's name map and lookup by name |
| `symbols(qualified_name)` | The resolver's qualified-name map |
| `symbols(qualified_reversed)` | The resolver's qualified-suffix map, as a prefix range |
| `refs(file_id, ordinal)` | `contribution.references` |
| `refs(owner_key)` where resolved | Outgoing edges |
| `refs(target_key)` where resolved | Incoming edges and in-degree |
| `refs(target_name, file_id)` | `referenceFilesByName` |
| `refs(file_id)` where the kind is `import` | `referenceFilesByName.__imports__` |
| `files(id)` where resolution is pending | The in-memory affected-path set |

`referenceNamesByFile` existed only to maintain the reverse map and is dropped.

### Read paths

Ranking and scoring stay in TypeScript and are unchanged. SQL selects the
candidate rows.

| Read path | Lookups | Memory held |
| --- | --- | --- |
| Symbol search and ask | One aggregate pass counts symbols and per-term document frequency under the path prefix. A second pass streams only rows whose search text or path contains the query or a term, with in-degree from the target index. A bounded heap keeps the best `limit` hits. Callables and types that match nothing still score by kind today; they are added by an id-only scan when fewer than `limit` matches outrank them. | `limit` hits |
| Source evidence for CJK questions (ADR 0025) | Files stream in batches of 16. A file's symbol outlines are read only when its text contains a query term. Symbols that only source text matches are then read by id, strongest evidence first, until none can enter the result. | One batch of sources and one evidence entry per matching symbol |
| Callee cruxes | Outgoing edges of the hits, target symbols by key, in-degree of the targets | Callees of the hits |
| Trace | Focus by id, then qualified name, then name. Each level reads the edges of the frontier through the owner or target index. | Traversed symbols and edges |
| Trace suggestions | Rows whose search text contains the query or one of its words; a bounded heap keeps five | Five suggestions |
| Grep | Files stream from `files`. A file's symbols are read only when it has a match. In-degree is counted per matched symbol. The best `limit` groups and running totals are kept; context is reread for the selected groups. | `limit` groups and one file |
| File symbols | One file by path, or by basename, then its symbols | One file |
| Source contexts | The hash of each requested path | Requested bodies |
| Bootstrap evidence | One contribution per requested path | One file |
| Review deltas | Before and after a sync build, the symbols and cross-file edges of the changed paths | The changed files and their edge neighbors |
| Freshness | Indexed files stream in batches for the stat comparison. The directory stamp is kept as a digest. | One batch |

Search and trace suggestions still read every symbol under the prefix, as they
do today, but in SQLite and without holding the rows. Time stays linear in the
symbol count; memory does not grow with it.

### Build

The build never holds more than one file's source and contribution.

1. Scan without retaining source text. Each changed file is read when it is
   parsed.
2. Remove the rows of files that left the repository.
3. Parse changed Markdown and projection files first, so the cross-layer
   catalog is complete before any code file needs it. The catalog is built
   from a stream of document symbols.
4. Parse each changed code file, attach its literal references from the
   source already in hand, and replace its rows in one transaction. The same
   transaction compares the stored and the new definitions of that file,
   records changed definition names in `pending_names`, and marks the file as
   needing resolution. The build yields to the event loop after each parsed
   file, as ADR 0023 requires.
5. When the cross-layer fingerprint differs from the stored one, start a new
   catalog generation. Reread each code file that carries an older
   generation, one at a time, and rewrite its references only when they
   differ.
6. Mark the files that reference a pending name through the target-name
   index. When the file set changed, also mark the files that have imports.
7. Resolve each marked file in its own transaction: load its references,
   resolve them, write the target keys and the per-file metrics, and clear the
   mark.
8. In a last transaction write the repository revision, untracked paths,
   fingerprints, and metric totals, and set the build state to complete.

`resolver.ts` keeps its algorithm and asks a lookup port instead of three maps
built from every contribution. The SQLite lookup prefetches one file's
candidate names in batched statements and keeps a bounded memo.
`cross-layer.ts` takes one contribution and its source at a time. A build with
no change writes nothing, as today. A first build resolves every file; a
build that finds a different extractor version reparses only those files.

An interrupted build leaves the build state pending. The next build reuses
every file whose stored hash still matches, and the marks and pending names
tell it which files are left to resolve.

### Boundary

- `src/ports/` gains a reader port, a writer port, and the resolver's lookup
  port. `src/structural/` and `src/application/` take these ports instead of a
  `StructuralIndex` object.
- `src/infrastructure/` implements them with SQLite. One file imports
  `node:sqlite`.
- A reader over a `StructuralIndex` value stays in `src/structural/`. The
  exported query functions and `resolveStructuralGraph` accept such a value as
  before, and tests run the same assertions against both readers.
- SQLite is always the persisted index. There is no size threshold. A
  threshold would keep two persistence formats, two build paths, and a
  migration in each direction, and the large-repository path would be the one
  the tests exercise least. Small repositories also gain: an incremental build
  writes only changed rows, and a cold process no longer parses the whole
  index before it answers.
- A use case opens the database, runs, and closes it. No process holds the
  file between calls. Deleting an open database fails on Windows with
  `EPERM`, so a long-lived connection would block removing
  `.semantic-trellis/local/` while a server runs. Closing the last connection
  also removes the `-wal` and `-shm` siblings.
- `StructuralBuildResult.index` stays as a compatibility accessor that reads
  the complete index on first access. Product code does not call it.
- `domain/review.ts` classifies a change from per-path structural facts and
  still accepts two `StructuralIndex` values. It imports no file-system API.

### Migration and freshness

- A database with another `user_version` is emptied and recreated in place. A
  file that SQLite cannot open is deleted and recreated. Either case rebuilds
  the index once.
- Creating the database removes `structural-index.jsonl` and the legacy
  `structural-index.json`. Neither is read again.
- `hasStaleContribution` keeps its checks in the same order: extractor
  fingerprint, indexed file stats, directory stamp, Git revision, untracked
  paths, and changed-path hashes. It reads them from the store. A pending
  build state also counts as stale.
- The one-build-per-repository queue is unchanged. A read that does not repair
  staleness waits for a build that is running in the same process.
- Every build transaction is complete on its own, so two processes that build
  the same repository interleave safely. The second one reuses each file the
  first has already stored.

## Alternatives considered

- `better-sqlite3` 13.2.0 supports Node.js 22 and later, prints no warning,
  and since 13.0.0 ships N-API binaries for eight platform targets inside the
  package. It adds a native runtime dependency and compiles from source on
  other platforms. Its release notes mark 13.1.0 as not viable because the
  Windows Arm64 build failed. The port keeps this swap to one file if
  `node:sqlite` proves unsuitable.
- Keeping a connection open per repository saves the open and close on each
  call but holds the file and a page cache for the life of the process.
- Running the whole build in one transaction keeps readers on the previous
  index until commit, but loses every parsed file when the build is
  interrupted and grows the write-ahead log with the repository.

## Consequences

- Heap no longer grows with symbols, references, or edges. The scan's file
  list, the repository snapshot, and the cross-layer catalog remain in memory
  during a build; they grow with the file count and with the number of unique
  document names, not with source size.
- An open connection adds at most the 64 MB page cache. The source cache
  keeps its 64 million character budget from ADR 0023.
- Node.js 22.0 through 22.12 is no longer supported.
- Existing local indexes are rebuilt once after upgrading. The first sync
  after the upgrade has no previous structural state, so it labels changed
  files `symbol-signature-changed` instead of clearing them.
- An incremental build writes the changed rows instead of the whole index.
- A first build stores rows and resolves through indexed lookups. On 80
  generated files, 14.2 MB of source, parsing took 25.3 s, storing rows 1.5 s,
  and resolving 1.8 s; resolving the same contributions in memory took 0.4 s.
  The database is 48 MB.
- Each query opens and closes the database. On the same sample a file-symbol
  read takes 8 ms and a two-level trace 9 ms.
- A read that spans several event-loop turns can observe rows committed by a
  build in another process. Each file's rows are consistent with each other
  and are bound to a source hash that is verified before source is returned.
- A question in Chinese, Japanese, or Korean still keeps one evidence entry
  for every symbol whose text contains a query term until the query returns,
  as ADR 0025 designed it. That map grows with the number of matching
  symbols.
- Host configuration examples no longer raise the Node.js heap limit.
- Keys of removed symbols stay in `symbol_ids` until the index is rebuilt, so
  a long-lived index grows slightly with every renamed or deleted symbol.
- The index can no longer be inspected as text. The `sqlite3` shell reads it.

## Verification

Measured with `benchmarks/structural-store-memory.mjs` on Windows with Node.js
24.13.0 while other processes loaded the CPU. The repositories are generated
C# files of about 180 KB. Heap is `heapUsed` after a forced garbage
collection, in megabytes. The 0.10.6 column also describes 0.10.7, which uses
the same store.

| Files | Source | 0.10.6 after first build | After first build | After 15 queries | Source cache | Without source cache |
| --- | --- | --- | --- | --- | --- | --- |
| 20 | 3.6 | 72.9 | 35.8 | 36.2 | 3.6 | 32.2 |
| 40 | 7.1 | 113.6 | 37.2 | 37.7 | 7.1 | 30.1 |
| 80 | 14.2 | 197.5 | 44.5 | 44.9 | 14.2 | 30.3 |
| 160 | 28.5 | 362.7 | 58.9 | 59.2 | 28.5 | 30.4 |
| 320 | 57.0 | not measured | 87.6 | 87.8 | 57.0 | 30.6 |
| 640 | 114.0 | not measured | 94.6 | 95.5 | 63.9 | 30.7 |

- Without the source cache the heap stays between 30 and 33 MB at every size.
  The source cache holds each parsed source until it reaches the fixed budget
  from ADR 0023, which the 640-file run does.
- With `--max-old-space-size=200` the 320-file build and its queries complete
  and peak resident memory is 573 MB. 0.10.6 runs out of heap under that
  limit at 80 files.
- Without a heap limit, peak resident memory was 402, 532, 569, 662, 734, and
  1,028 MB. It still rises with the amount parsed. The limited run shows that
  part of it is heap that V8 had not collected yet; the rest was not
  attributed. 0.10.6 reached 984 MB at 160 files.
- After one changed file the build took between 0.4 and 1.1 s at every size.
  0.10.6 took between 1.3 and 4.0 s at 80 files and 3.3 s at 160.
- Whole-build timings varied by up to three times between runs under that
  load. Measured back to back at 80 files, the first build took 41.5 s and
  0.10.6 took 40.2 s.
- 0.10.7 and this change each indexed an identical copy of this repository,
  127 files with one added file of Chinese comments. Index contents and the
  results of ask, search, trace, grep, file symbols, incremental builds, sync,
  review context, and bootstrap evidence were equal in 1,097 comparisons,
  including questions written in Chinese. File modification times and the
  commit hash differ between the copies and were ignored.
- Three processes that built one repository at the same time, cold and after
  two rounds of edits, produced the index of a single build.
