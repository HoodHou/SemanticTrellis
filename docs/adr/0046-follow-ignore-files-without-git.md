# ADR 0046: Follow the ignore files of a tree without Git

- Status: Accepted
- Date: 2026-12-09

## Context

With Git, the files of a repository are the ones Git lists. Without Git, a
scan walks the tree and leaves out only the directories that the
configuration excludes by name (ADR 0028).

A private repository without Git holds a second project whose source
directories are copies of those of the first, placed there by the version
control system it does use. Its owners keep an `.rgignore` in the root so
that their searches skip those copies, the scratch directories of other
tools, and build output. The scan read none of it.

Measured on a copy of the source files of that repository:

| | Value |
| --- | --- |
| Files indexed | 16,217 |
| Of which in directories the `.rgignore` names | 2,223 |
| References that found more than one declaration | 306,168 |
| Edges | 185,660 |

A call whose target is declared twice has no edge. A trace of a method
without edges then searches the text of every file for its name (ADR 0038),
so the same methods were both wrong and slow: twelve methods that have two to
six callers each had none in that index, and a trace of one took 949 ms in
the middle.

The walk also enters every directory the scan would. In the repository
itself that is 42,542 directories and 1.4 to 1.7 seconds for each walk a
probe makes.

## Decision

- A scan of a tree without Git follows the rules of the `.ignore` and
  `.rgignore` files of the tree, as ripgrep does. With Git nothing changes:
  Git says which files exist.
- The rules are those of a `.gitignore`: comments, `!` for an exception, a
  trailing slash for directories only, a slash at the start or inside a rule
  to bind it to the directory of its file, `*`, `?`, a set in brackets, and
  `**` next to a slash. Names are compared as written.
- The rules of a directory hold for it and below it. Of two rules the later
  line decides, `.rgignore` before `.ignore`, and a file nearer to the path
  before one above it.
- A directory that is ignored is not entered, so no rule can bring back
  something inside it. A directory that the configuration excludes by name
  stays excluded whatever the rules say.
- The rules are pure domain code, `src/domain/ignore-rules.ts`. The walk in
  `src/infrastructure/source-tree-stamp.ts` reads the files and asks the
  rules, when its caller says so. Only the walks of a tree without Git do:
  the scan and the probe that compares the tree with its stamp.
- The stamp of such a tree changes when an `.ignore` or `.rgignore` changes
  its size or modification time, as it does for a `.gitignore`. A file or
  directory that is ignored is not part of the stamp, except for the name of
  an ignored directory in its parent.
- The watch of the tree (ADR 0033) is given the rules of the root:
  - a directory of the root that they ignore is not watched;
  - a change below a directory they ignore is not a change;
  - new content of an `.ignore` or `.rgignore` is a change of the file set.
    In the root it ends the watch, and the next one reads the rules again.
- No storage format changes. The next read of an index built without Git
  finds another stamp, scans once, and drops the files that are now ignored.

## Alternatives considered

- Following the files with Git as well. A probe with Git compares the paths
  that Git reports as changed; it would have to know that a changed ignore
  file changes the file set, and a walk that skips more than Git does would
  disagree with the list Git gives. A repository with Git has `.gitignore`
  for the same purpose.
- Reading `.gitignore` without Git. A tree that is exported from Git keeps
  its `.gitignore`, which names build output that is not there. It was not
  measured, and the two files above are written for a search, which is what
  an index serves.
- A list of paths in the configuration. The owners of the repository had
  already written the list, for the tool an agent searches with next to this
  one, and two lists drift apart.
- The `ignore` package. The rules are a page of code and a pure function,
  and the domain has no dependency.

## Consequences

Measured on the same copy, with the `.rgignore` of the repository, 25 lines:

| | Before | After |
| --- | --- | --- |
| Files indexed | 16,217 | 13,994 |
| References that found more than one declaration | 306,168 | 181,573 |
| Edges | 185,660 | 226,489 |

- Of the references that both indexes hold, 49,040 gained a target and none
  lost one.
- The refresh that first meets the file took 24 seconds: it removed 2,223
  files and resolved 10,071 again. Its index equals one built from nothing,
  reference by reference.
- A walk of the repository itself enters 13,112 directories instead of
  42,542 and takes 0.63 seconds instead of 1.4 to 1.7.
- A file that an ignore file names is not indexed and cannot be searched
  through the index. That is what the file asks for, and it is new for a
  repository that had such a file for another tool only.
- Copies that no ignore file names are still indexed. ADR 0047 says which of
  them a reference means.
- Not covered: an `.ignore` or `.rgignore` in a repository with Git, the
  global ignore file of ripgrep, and matching without regard to letter case.
