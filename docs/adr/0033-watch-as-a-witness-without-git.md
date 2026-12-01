# ADR 0033: Let a watch of the tree answer for it between checks

- Status: Accepted
- Date: 2026-12-01
- Amends: ADR 0028

## Context

Without Git nothing answers for a whole tree, so ADR 0028 has every read that
repairs staleness check the size and modification time of every indexed file.
Measured read-only on a private repository, with 32 files checked at a time:

| Indexed files | Check of every file |
| --- | --- |
| 3,898 | 30 ms |
| 4,107 | 37 ms |
| 16,145 | 138 ms |

A larger thread pool brought these to 23, 27, and 98 ms. The query the check
precedes takes 1 to 12 ms, so the check is most of every read.

ADR 0028 considered watching the tree and rejected it: a watcher holds
directory handles for the life of the process and can drop events under load.
Two other ways were weighed here.

- Reusing the last check for a fixed time. A window of a second or two helps
  only calls made together, because an agent's calls are seconds apart. A
  window long enough to help hides an edit the agent has just made, which is
  exactly the read that follows an edit.
- Making the check cheaper. The thread pool gain above is all there is.

A watch was therefore measured on Windows, where the repository in question
lives:

- A recursive watch starts in under 2 ms on a tree of 610,000 files and
  reported nothing in five idle seconds.
- An edit, a new file, a removed file, a renamed file, a new directory, a
  renamed directory, and a removed directory tree were each reported before
  the call that made the change returned, and all were delivered within one
  turn of the event loop.
- A renamed directory is reported alone, without the files in it.
- 20,000 files created in 11 s produced 9,658 named events and 202 events
  without a name, and no error. An event without a name is how lost events
  are reported.
- Opening and closing the index, which is stored inside the tree, is reported
  as about nine events each time, and processing them cost 6 ms per read.

## Decision

- A long-lived process may ask to watch a tree. The MCP server does; the CLI
  and the library do not unless they call `watchStructuralChanges`. Only a
  tree whose index was built without Git is watched, and only on Windows,
  where the behavior above was measured. Elsewhere, and with
  `SEMANTIC_TRELLIS_WATCH=0`, every read checks as before.
- The watch is a witness, never the authority. It records when the operating
  system last reported a change that may matter, and separately when it last
  reported one that may have added, removed, or renamed an entry.
- A read is answered without checking any file when all of this holds: a
  check made while the watch ran found every indexed file unchanged; no change
  that may matter was reported since that check began; a walk made while the
  watch ran gave the stamp the index stores; and nothing was created, removed,
  or renamed since that walk began. The read first yields one turn of the
  event loop, which delivers a change made a moment before.
- Otherwise the read checks the tree as ADR 0028 describes. What it finds is
  recorded with the time the check began, so a change during the check is
  never taken for seen.
- The last check is trusted for thirty seconds. After that a read checks the
  tree even though the watch reports nothing. If that check, or a requested
  refresh, finds the index stale while the watch still reports nothing, the
  watch missed a change: it is closed and not used again for that tree in
  that process.
- What counts as a change: an event without a name; any created, removed, or
  renamed entry outside the excluded directories, because it may be a
  directory that carries source; new content of a file that can be indexed;
  and new content of a `.gitignore`, which the stamp includes. New content of
  any other file does not count.
- The root is watched for its own entries only, and each directory in it that
  a scan enters is watched with its subtree. An excluded directory in the root
  is not watched at all. The index lives in one, so reading it reports
  nothing, and a build or cache directory in the root cannot flood the watch.
  When an entry of the root itself is created, removed, or renamed, the watch
  ends and a new one is started for the root as it then is.
- A watch that fails is replaced, and reads check until a check has agreed
  under the new one.

## Consequences

Measured on temporary copies of the structural files of that repository,
without Git, in one process, as medians of nine reads with stale repair.

| Read | 3,898 files, checked | 3,898 files, watched | 16,145 files, checked | 16,145 files, watched |
| --- | --- | --- | --- | --- |
| Trace of one function | 46.1 ms | 2.6 ms | 200.6 ms | 2.6 ms |
| Outline of one file | 44.4 ms | 1.6 ms | 193.7 ms | 1.5 ms |
| Search for one identifier | 46.9 ms | 4.6 ms | 201.6 ms | 11.6 ms |
| Probe alone | 44.1 ms | 1.3 ms | 193.4 ms | 1.3 ms |

- A watched read costs what opening and closing the index costs, 1.3 ms, plus
  the query.
- Results stay exact. In both copies a new file in a new directory, an edit of
  it, and its removal were each seen by the next read, and the watch was still
  in use afterwards. The read that finds a change pays for the check and the
  refresh as before; after a refresh one more read checks, and then the watch
  answers again.
- The server holds one directory handle for the root and one for each
  directory in it that is not excluded, for as long as it runs. While they
  were held, another program could rename and remove files and directories
  below the root, rename and remove a watched directory of the root, and
  remove the root; renaming the root itself was refused. Without the watch the
  server holds nothing between calls.
- If the operating system fails to report a change without saying so, the
  index is stale for at most thirty seconds, and from the check that finds it
  the process no longer relies on the watch. No such loss was observed.
- A change of the excluded directories in the project configuration is not
  seen by a running watch. The next check that disagrees retires it.
- With Git, on other platforms, and in a process that does not ask, nothing
  changes. `test/structural-change-watch.test.ts` drives the rules with a
  watch the test controls on every platform and with the real watch on
  Windows only; continuous integration runs on Linux and so does not run the
  real one.
- ADR 0028's objection to watching stands for a watch that is trusted. This
  one is checked, and it holds a handful of handles instead of one per
  directory.
