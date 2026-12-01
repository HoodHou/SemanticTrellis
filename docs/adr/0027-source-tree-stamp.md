# ADR 0027: Stamp the whole source tree, or ask Git

- Status: Accepted
- Date: 2026-12-01
- Amends: ADR 0021

## Context

ADR 0021 lets a process skip Git status while every indexed file keeps its
size and modification time and a stamp of directory modification times is
unchanged. It assumed that creating a file updates a stamped directory. The
stamp covered the repository root and the directories that directly hold an
indexed file, so the assumption failed for a source file created in a
directory that holds

- only subdirectories,
- only files that cannot be indexed, or
- nothing, including a new directory below such a directory.

No stamped directory changes in those cases. A process that had already
recorded the tree as clean kept serving the old index until some other change
made it ask Git. A new process has no recorded state and always asks Git, so
the CLI was not affected. The gap exists since 0.10.2.

A `.gitignore` rewritten in place escaped the same stamp: it changes which
files Git reports and changes no directory.

Closing the gap means that the stamp must cover every directory a source scan
would enter, not only the indexed ones. `benchmarks/freshness-probe.mjs`
measures what that costs on generated repositories where a third to four
fifths of the directories hold C# files and every ten directories share a
parent that holds only subdirectories. Times are in milliseconds: the median
of 15 runs, then the median of four rounds, on Windows with Node.js 24.13.0
and Git 2.53.0 while other processes loaded the CPU.

| Indexed files | Directories | Git status | Stat indexed files | Stat indexed directories (0.11.1) | Plus their ancestors | Stat every directory | Read every directory |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 160 | 57 | 30 | 5.2 | 2.0 | 2.3 | 2.4 | 3.3 |
| 1,800 | 761 | 40 | 58 | 20 | 23 | 30 | 36 |
| 2,000 | 827 | 41 | 63 | 22 | 26 | 33 | 37 |
| 4,000 | 3,302 | 64 | 121 | 30 | 47 | 134 | 150 |

- Statting one directory costs about 40 microseconds and reading one 45 to
  58. Neither is reliably the cheaper one: in other runs on the same machine
  a stat cost between 18 and 57 microseconds.
- Git status costs 30 to 64 ms, about 30 of it fixed. By interpolation, from
  roughly 850 directories up it answers for the whole tree in less time than
  reading every directory takes.
- Statting the ancestors of indexed directories is cheap, but it closes only
  the first of the three cases.

## Decision

- Replace the stamp of directory modification times with a stamp of the
  source tree. The probe reads every directory a source scan would enter: the
  root and every directory below it whose name is not excluded by the source
  policy. Symbolic links are not followed and `.git` is never entered. For
  each directory it digests the names of its subdirectories, the names of the
  files that could be indexed, and the size and modification time of its
  `.gitignore`.
- The stamp is still taken before Git is asked and still kept in memory per
  process. A read skips Git when the indexed files are unchanged and the
  stamp equals the one recorded when Git last reported the tree as clean at
  the indexed revision.
- Stamp at most 768 directories, a little below the size at which reading
  the tree costs as much as one Git status. A larger tree is not stamped: the
  walk stops after 768 directories, the process remembers that, and every
  read asks Git. The tree is counted again after the index next goes stale. A
  tree with a directory that cannot be read is treated the same way.
- Compare names instead of modification times. A name digest needs no list of
  directories from an earlier walk, so the process keeps one digest however
  large the tree is, and a file that cannot be indexed no longer makes the
  next read ask Git.

## Alternatives considered

- Stamp the ancestors of indexed directories as well. It adds 0.3 to 17 ms
  and keeps the index-driven design, but a source file created in a directory
  of other files, or in an empty directory, is still missed.
- Stat every directory and compare modification times. The list of
  directories would have to come from a walk that reads every directory
  anyway and would stay in memory, growing with the tree. It costs about the
  same per directory as reading it.
- Stamp every directory without a limit. At 3,302 directories the stamp alone
  costs 150 ms on every read, against 64 ms for Git status.
- Drop the stamp and always ask Git. This is what a large tree now does. A
  small repository would pay for it on every read: about 43 ms instead of
  12 ms at 160 files.
- Watch the tree for changes. A watcher holds directory handles for the life
  of the process, which ADR 0024 avoids, and can drop events under load.

## Consequences

Measured with the same benchmark through `ensureStructuralIndex`, which opens
the index, probes, and closes it. The first probe of a process always asks
Git. A warm probe is a later probe of an unchanged tree.

| Indexed files | Directories | Warm probe, 0.11.1 | Warm probe, this change | First probe, 0.11.1 | First probe, this change | New file found, 0.11.1 | New file found, this change |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 160 | 57 | 10 | 12 | 43 | 44 | no | yes |
| 1,800 | 761 | 86 | 98 | 122 | 137 | no | yes |
| 2,000 | 827 | 93 | 118 | 129 | 140 | no | yes |
| 4,000 | 3,302 | 161 | 207 | 227 | 219 | no | yes |

- A long-running process finds a source file wherever it is created, on the
  next read. So does a file that a rewritten `.gitignore` stops hiding.
- Up to 768 directories a warm read reads every directory instead of statting
  the indexed ones. That costs 2 ms more at 57 directories and 12 ms more at
  761.
- Above 768 directories a warm read asks Git again, as it did before ADR
  0021. That costs 25 ms more at 827 directories and 46 ms more at 3,302. A
  tree whose working copy has many changed files also hashes each of them on
  every read, because the probe verifies the paths Git reports as changed.
- A new process walks the tree before its only probe. Its first probe changes
  by between 8 ms less and 15 ms more; that column is one sample per round.
- A directory that Git ignores but the source policy does not exclude, a
  nested repository, and a submodule are read like any other directory and
  count toward the limit.
- The reader method `directoryPage` and the `files(directory)` index are no
  longer used by the probe. They stay: the stored schema remains version 10
  and the public reader interface is unchanged.

Still not covered:

- Changes that only Git can see and that touch no stamped entry: an edit of
  `.git/info/exclude` or of the user's global ignore file, and an ignored
  file added to the Git index.
- A `.gitignore` rewritten with the same size and modification time.
- A committed file larger than the size limit of the source policy that
  shrinks below it in place. It was not indexed, so its size is not compared.
- A change to the source policy in `.semantic-trellis/config.json` that
  affects committed files.

None of these is new. The `.git/info/exclude`, Git index, size limit, and
source policy cases were reproduced on 0.11.1 and on this change; the global
ignore file and the unchanged `.gitignore` stat follow from what the stamp
contains. A repository without Git still scans on every read.
