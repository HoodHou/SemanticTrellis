# ADR 0026: Limit refresh work to what a change can affect

- Status: Accepted
- Date: 2026-11-30

## Context

After ADR 0024 moved the structural index to SQLite, six costs of a refresh
still grew with the size of the repository while the change being absorbed was
small:

- A read that found the index stale probed freshness, and the build it started
  probed again and asked Git again. One new file cost three Git status calls.
- A new commit made the build hash every file.
- The scanner read the metadata of every Git-visible file before filtering by
  extension, and rebuilt its lookup sets for each file.
- One changed document symbol reloaded every code file's contribution from the
  index to rescan its literals.
- The build yielded to the event loop after every parsed file, as ADR 0023
  decided, which is one turn per file however small the file.
- Regular-expression grep split every file into lines before matching.

## Decision

- A read that finds the index stale passes what its probe learned, including
  the Git state, to the build it starts. The build skips its own probe and its
  own Git call unless it had to wait behind another build, in which case the
  probe may no longer hold.
- After another commit is checked out, hash the paths that differ between the
  indexed commit and the current one, plus the paths Git reports as changed.
  Every other file is trusted by size and modification time, as it already was
  within one commit. When the two commits cannot be compared, hash every file.
- A source scan filters by extension before reading file metadata. A
  repository inventory still reads every artifact.
- When documents change, compare the catalog before and after. A code file is
  loaded from the index only when one of its literals resolves differently,
  and no code file is read when no catalog name changed. This applies only
  when every code file was last matched against the previous catalog;
  otherwise every code file is rescanned as before.
- Yield during parsing once 256 KiB of source has been parsed or 25 ms have
  passed since the last yield. This replaces the per-file rule of ADR 0023.
- Test a regular expression against the whole text of a file before splitting
  it into lines, when the pattern has no lookaround, negated class, or escape
  that can match a line break. Other patterns are tried on every line.

## Consequences

Measured on a private repository of 3,957 files (3,956 C# files and one
document), version 0.11.0 against this change, on a machine under varying
load:

| Step | Before | After |
| --- | --- | --- |
| First build | 29.1 s | 28.7 s |
| Refresh after a commit that changed one file | 703 ms | 533 ms |
| Refresh after one document heading changed | 2,090 ms | 1,187 ms |
| Read after one new untracked file | 3,563 ms | 3,246 ms |
| Warm regular-expression grep, three patterns | 543 to 663 ms | 487 to 647 ms |

- The gains are real but modest. The first build is unchanged within noise,
  and peak resident memory is unchanged at about 630 MB, so the bound of ADR
  0023 still holds with fewer yields.
- A read after one new file still takes about three seconds. Adding a file
  changes the set of files, which marks every file with an import for
  resolution again; that cost is outside this decision.
- Trust in size and modification time now extends across commits. A file whose
  content changed without changing its size, its modification time, or what
  Git reports is missed, as it already was within one commit.
- A build started by a stale read uses Git state that is a few milliseconds
  older than the build.
- Results do not change. Fifteen regular expressions return exactly their
  per-line matches before and after, and an incremental refresh after a
  document change equals an index built from the final files.
