# ADR 0028: Find new files with a stamp of the source tree

- Status: Accepted
- Date: 2026-12-01
- Amends: ADR 0021

## Context

A read that repairs staleness has to learn whether the set of indexed files
is still the right one. Two gaps let a new source file go unnoticed.

### With Git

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

### Without Git

Without Git the probe compared only the size and modification time of the
indexed files. A new source file was never found until an indexed file
changed, in a long-running process and in a new one alike, and an explicit
refresh skipped its scan for the same reason. ADR 0027 listed this as not
addressed. The read itself did work that could not help: it started a Git
status that fails, and it opened the index three times.

### What a stamp costs

Closing either gap means reading something for every directory a source scan
would enter, not only for the indexed ones. `benchmarks/freshness-probe.mjs`
measures that on generated repositories where between one fortieth and four
fifths of the directories hold C# files and every ten directories share a
parent that holds only subdirectories. Times are in milliseconds: the median
of 15 runs, then the median of two rounds, on Windows with Node.js 24.13.0
and Git 2.53.0 while other processes loaded the CPU. The tree of 41,802
directories has no Git and was measured in one round. The comparison is with
0.12.0.

| Indexed files | Directories | Git status | Stat indexed files | Stat indexed directories (0.12.0) | Plus their ancestors | Stat every directory | Read every directory |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 160 | 57 | 29 | 5.1 | 1.9 | 2.3 | 2.3 | 3.2 |
| 1,800 | 761 | 40 | 58 | 20 | 24 | 31 | 35 |
| 2,000 | 827 | 40 | 63 | 21 | 25 | 32 | 38 |
| 4,000 | 3,302 | 63 | 122 | 29 | 45 | 132 | 148 |
| 4,000 | 41,802 | no Git | 139 | not measured | not measured | 2,119 | 2,378 |

- Statting one directory costs 40 to 50 microseconds and reading one 45 to
  57. Neither is reliably the cheaper one: in other runs on the same machine
  a stat cost between 18 and 57 microseconds, and the tree of 41,802
  directories was read in 1.9 s in an earlier round.
- Git status costs 29 to 63 ms, about 30 of it fixed. By interpolation, from
  roughly 800 directories up it answers for the whole tree in less time than
  reading every directory takes.
- Without Git nothing answers for the whole tree. A Git status that fails
  still costs 25 ms.
- Statting the ancestors of indexed directories is cheap, but it closes only
  the first of the three cases.

## Decision

### The stamp

- A stamp of the source tree replaces the stamp of directory modification
  times. A walk reads every directory a source scan would enter: the root and
  every directory below it whose name is not excluded by the source policy.
  Symbolic links are not followed and `.git` is never entered. For each
  directory it digests the names of its subdirectories, the names of the
  files that could be indexed, and the size and modification time of its
  `.gitignore`.
- Names are compared instead of modification times. A digest needs no list
  of directories from an earlier walk, so one string describes a tree of any
  size, and a file that cannot be indexed does not change it.

### With Git

- The stamp is still taken before Git is asked and still kept in memory per
  process. A read skips Git when the indexed files are unchanged and the
  stamp equals the one recorded when Git last reported the tree as clean at
  the indexed revision.
- Stamp at most 768 directories, a little below the size at which reading
  the tree costs as much as one Git status. A larger tree is not stamped: the
  walk stops after 768 directories, the process remembers that, and every
  read asks Git. The tree is counted again after the index next goes stale. A
  tree with a directory that cannot be read is treated the same way.

### Without Git

- A scan without Git already reads every directory. It now stamps them with
  the same listings it takes its files from, and the build stores the digest
  in the index header. The index is fresh while its files are unchanged and a
  walk of the tree gives the stored digest. Nothing else is asked: the probe
  starts no Git process, and a read of an unchanged tree opens the index
  once. A refresh no longer asks Git for a repository state either; its scan
  still asks whether Git names the files, which is how an index learns that
  Git has arrived.
- A tree of at most 768 directories is walked for every read, so the next
  read finds a new file wherever it was created.
- A larger tree is looked at only as often as the look is cheap. A walk is
  reused for ten times its own duration, so walking takes at most one part in
  eleven of the time. Between walks a read compares the modification times of
  the directories that hold indexed files and of the directories above them,
  which is where most new source files appear, and it does that at most once
  in ten times what the comparison took. When one of them changed and the
  last walk is older than its own duration, the read walks at once. A
  requested refresh and the first read of a process always walk. Reads that
  overlap share one walk.
- That gives the bound. In a larger tree a file created in a directory that
  holds an indexed file, in a directory above one, or in a new directory
  below either is found by a read that starts later than one walk duration
  after the last walk and later than ten comparison durations after the last
  comparison. A file created anywhere else is found by any read that starts
  later than ten walk durations after the last walk.
- When a directory cannot be read, the probe cannot tell whether a file was
  added. The read answers from the index and the next read walks again.
- The header row is optional and gets no schema version of its own. An index
  stored without the row is scanned once to record it.

## Alternatives considered

With Git:

- Stamp the ancestors of indexed directories as well. It adds 0.4 to 16 ms
  and keeps the index-driven design, but a source file created in a directory
  of other files, or in an empty directory, is still missed.
- Stat every directory and compare modification times. The list of
  directories would have to come from a walk that reads every directory
  anyway and would stay in memory, growing with the tree. It costs about the
  same per directory as reading it.
- Stamp every directory without a limit. At 3,302 directories the stamp alone
  costs 148 ms on every read, against 63 ms for Git status.
- Drop the stamp and always ask Git. This is what a large tree now does. A
  small repository would pay for it on every read: about 43 ms instead of
  12 ms at 160 files.
- Watch the tree for changes. A watcher holds directory handles for the life
  of the process, which ADR 0024 avoids, and can drop events under load.

Without Git:

- Walk a tree of any size for every read. It is exact, and at 41,802
  directories it adds 2.4 s to every read.
- Scan for every read. A scan reads the same directories and also the
  metadata of every candidate file, and runs through the build.
- Keep the stamp in memory only, as with Git. A new process would have
  nothing to compare with and would have to scan on its first read, which
  also loads the language adapters, about 200 ms. With the stored stamp a new
  process needs one walk.
- Walk in the background and answer from the index meanwhile. The read that
  comes first after a pause would then answer from the old index, and that is
  the read that follows the creation of a file.
- A fixed interval between walks. Any one value is either long for a tree
  that is cheap to walk or expensive for a large one.
- Raise the schema version for the header row. Every local index would be
  rebuilt for a row that an older release can simply ignore.

## Consequences

Measured with the same benchmark through `ensureStructuralIndex`, which opens
the index, probes, and closes it. A warm probe is a later probe of an
unchanged tree. The first probe of a process asks Git, or without Git walks
the tree; that column is one sample per round.

With Git:

| Indexed files | Directories | Warm probe, 0.12.0 | Warm probe, this change | First probe, 0.12.0 | First probe, this change | New file found, 0.12.0 | New file found, this change |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 160 | 57 | 9.9 | 12 | 42 | 44 | no | yes |
| 1,800 | 761 | 86 | 104 | 123 | 157 | no | yes |
| 2,000 | 827 | 98 | 116 | 134 | 139 | no | yes |
| 4,000 | 3,302 | 158 | 205 | 229 | 235 | no | yes |

Without Git. The last two columns give the time from creating a file until
the index holds it, with one read following the other and the refresh
included. 0.12.0 does not find the file until an indexed file changes.

| Indexed files | Directories | Warm probe, 0.12.0 | Warm probe, this change | Probe that walks, this change | New file found, 0.12.0 | Found near indexed files | Found elsewhere |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 160 | 57 | 39 | 11 | 12 | never | 57 | 56 |
| 1,800 | 761 | 96 | 93 | 95 | never | 263 | 266 |
| 4,000 | 3,302 | 171 | 133 | 324 | never | 1,076 | 2,011 |
| 4,000 | 41,802 | 191 | 148 | 2,530 | never | 5,088 | 27,501 |

- With Git, a long-running process finds a source file wherever it is
  created, on the next read. So does a file that a rewritten `.gitignore`
  stops hiding.
- With Git, up to 768 directories a warm read reads every directory instead
  of statting the indexed ones. That costs 2 ms more at 57 directories and
  18 ms more at 761.
- With Git, above 768 directories a warm read asks Git again, as it did
  before ADR 0021. That costs 18 ms more at 827 directories and 47 ms more at
  3,302. A tree whose working copy has many changed files also hashes each of
  them on every read, because the probe verifies the paths Git reports as
  changed.
- Without Git, up to 768 directories the next read finds a new file. A warm
  read costs 11 ms instead of 39 at 57 directories and 93 instead of 96 at
  761: the walk costs about what the failing Git status did.
- Without Git, above 768 directories a new file is found within the bound
  above, not at once. A file created near indexed files was in the index
  1.1 s later at 3,302 directories and 5.1 s later at 41,802; a file created
  elsewhere after 2.0 s and 28 s. A warm read costs 133 ms instead of 171 and
  148 instead of 191, and about one read in ten walk durations pays for a
  walk on top: 0.2 s and 2.4 s. The first read after a pause is such a read.
- Without Git, a new process walks the tree on its first read. For the CLI
  that is every read.
- A directory that Git ignores but the source policy does not exclude, a
  nested repository, and a submodule are read like any other directory. With
  Git they count toward the limit; without Git they lengthen the walk.
  Excluding a directory that holds no source shortens it.
- The header gains one optional row. An older release that refreshes the
  index leaves the row as it was; this release then compares against a stamp
  that may be older than the index and scans when it differs.
- A refresh that finds only the shape of the tree changed, such as a new
  empty directory, now writes the header, where ADR 0024 wrote nothing.

Still not covered:

- Without Git, in a tree of more than 768 directories, a new file is unseen
  for up to ten walk durations when it is created away from the indexed
  files, and for about one walk duration otherwise.
- Without Git, the check between walks relies on the file system updating a
  directory's modification time when an entry is added.
- Changes that only Git can see and that touch no stamped entry: an edit of
  `.git/info/exclude` or of the user's global ignore file, and an ignored
  file added to the Git index.
- A `.gitignore` rewritten with the same size and modification time.
- A file larger than the size limit of the source policy that shrinks below
  it in place. It was not indexed, so its size is not compared; it is found
  only by a read that asks Git and hears that the file changed.
- A change to the list of extensions in `.semantic-trellis/config.json`, and
  with Git a change to the excluded directories that affects committed files.

Except for the first two, none of these is new. The `.git/info/exclude`, Git
index, size limit, and source policy cases were reproduced before and after
this change with Git, and the size limit and extension cases after it without
Git; the global ignore file and the unchanged `.gitignore` stat follow from
what the stamp contains.
