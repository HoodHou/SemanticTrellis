# ADR 0027: Scan what the index stores and commit build writes in batches

- Status: Accepted
- Date: 2026-12-01

## Context

A report on a private repository that is a Subversion checkout, so without
Git, named three costs of a refresh that do not depend on what changed. Each
was confirmed in the code and measured before deciding.

- A refresh scanned every file the source policy makes eligible, but only
  files a language adapter reads enter the index. No index row remembers the
  others, so every refresh that reached the scan read their metadata and
  hashed their content again. One folder of that repository holds 93,857 plain
  JSON files, 362 MB.
- Without Git the scanner listed one directory at a time and read the metadata
  of one file at a time.
- A build committed one transaction for each stored file and one for each
  resolved file, as ADR 0024 decided. A profile of a first build of 3,898 Lua
  files that took 23.0 s attributed 6.5 s to starting and committing those
  transactions, 2.8 s to the other store work, and 8.9 s to parsing and
  extraction.

The default excluded directories named `.git` but not `.svn` or `.hg`.

## Decision

- A structural refresh asks the scanner for the files a language adapter
  reads, through a new `include` option of the scan. The scanner applies it,
  like the extension filter of ADR 0026, before it reads any metadata. The
  repository snapshot and the artifact inventory are unchanged and still cover
  the whole source policy. `filesDiscovered` in the build metrics counts the
  scanned files and therefore equals `filesSupported`.
- Without Git the scanner lists up to 16 directories and reads the metadata of
  up to 32 files at a time. The result is sorted as before. A file that is
  deleted after its directory was listed is treated as absent instead of
  failing the scan, as a deleted tracked file already was with Git.
- A build commits the rows of up to 64 parsed files, or of 1 MiB of parsed
  source, in one transaction. Resolution commits the targets of up to 64
  files, or of what it resolved in 25 ms. Files that left the repository are
  removed one page per transaction. This replaces the per-file transactions of
  ADR 0024, steps 4 and 7.
- A batch is committed by one synchronous call, so no transaction spans an
  event-loop turn. Sources are still read and parsed one file at a time
  outside the transaction.
- A build holds one file's source and the contributions of at most one batch,
  instead of one file's source and contribution as ADR 0024 stated.
- A build that fails commits the batch it holds before it reports the failure.
- New projects exclude `.svn` and `.hg` by default.

## Alternatives considered

- Filtering with the path-only check `pathMayHaveStructure`. It is a second,
  hand-kept list of structural extensions; the registry of adapters is the
  authority and is already loaded by a refresh.
- Holding one transaction open across the reads of a batch. It would keep the
  write lock while files are read and parsed and would span event-loop turns.
- One transaction for the whole build, which ADR 0024 already rejected: an
  interrupted build would lose every parsed file.
- Larger batches. In an experiment that grouped the store's transactions at
  run time, 512 per commit built the Lua tree in 16.8 s against 17.9 to 18.2 s
  for 64, a gain too small for an eight times longer hold of the write lock
  and the event loop.

## Consequences

Measured on Windows with Node.js 24.13.0 on a machine under varying load,
version 0.11.1 against this change, alternating the two. The builds ran on
temporary copies of the structural files of two folders of that repository,
without Git. The scans ran read-only on the repository itself and are the scan
a refresh runs when the index is stale but its files are unchanged.

| Step | Before | After |
| --- | --- | --- |
| First build, 3,898 Lua files, 38.8 MB | 24.0 and 25.4 s | 18.3 and 19.0 s |
| First build, 2,530 C# and Markdown files, 34.6 MB | 22.0 and 21.5 s | 16.9 and 16.7 s |
| Scan, folder of 3,903 files, 3,898 indexed | 0.59 and 0.51 s | 0.09 s twice |
| Scan, folder of 164,444 files, 2,530 indexed | 3.32 and 3.16 s | 0.26 s twice |
| Scan, folder of 269,019 files, 4,107 indexed, 96,691 plain JSON | 17.27 and 17.17 s | 0.76 and 0.79 s |

- Results do not change. Both versions built the same index from each copy,
  compared by a digest of every contribution and edge, and returned the same
  scan of the two smaller folders with the filter left out.
- Peak resident memory of the first builds in the table was 540 to 579 MB
  before and 548 to 649 MB after, about 35 MB higher on average.
- A batch holds the event loop while it is committed. During one first build
  of the Lua tree the 181 batches took 5.7 ms at the median, 86 ms at the 95th
  percentile, and 136 ms at the longest, 3.7 s in all.
- Three processes that built the Lua tree at the same moment each ended with
  the index of a single build, in 22.0 s against 25.9 s before. A file stored
  by another process is visible only after its batch is committed, so each
  process parsed 3,237 to 3,550 of the 3,898 files where it parsed 1,717 to
  1,859 before. Builds inside one process are queued and are not affected.
- A process that is killed loses the batch it had not committed, at most 64
  files of parsing, where it lost at most one file before. The next build
  parses those files again; the index stays consistent because every batch is
  a complete transaction.
- A writer in another process now waits for a batch instead of a file.
- Parsing and extraction are untouched and remain the largest part of a first
  build.
- An existing `.semantic-trellis/config.json` keeps its excluded directories;
  `.svn` and `.hg` must be added to it by hand.
- Not addressed here, from the same report: without Git a read still checks
  the metadata of every indexed file and never notices a new file until an
  indexed one changes; symbol search still reads every symbol row; and the
  source cache keeps nothing useful once the indexed sources exceed its
  budget.
