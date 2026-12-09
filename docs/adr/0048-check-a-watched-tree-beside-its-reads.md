# ADR 0048: Check a watched tree beside its reads

- Status: Accepted
- Date: 2026-12-09

## Context

Without Git, the MCP server on Windows answers reads from a watch of the
tree (ADR 0033). The watch is a witness only. A read is answered by it while
a check of the tree itself is less than thirty seconds old: the size and
modification time of every indexed file, and a walk of the directories. The
first read after that time makes the check and waits for it. So does the
first read of a process, because nothing witnessed the time before it
started.

A benchmark on a private repository reported what that costs an agent. The
first call of a session took 1.5 to 2 seconds and a call every thirty
seconds took one to two, where the calls between them took a few
milliseconds. On a copy of the source files of that repository, 13,994
indexed files, the check takes 0.2 seconds; in the repository itself the
walk alone takes 0.6 to 1.7 seconds (ADR 0046).

The check has to be made. It does not have to be made by a read.

## Decision

- A process that watches a tree can ask for the check to be made beside its
  reads: `keepCheckedMs` of `watchStructuralChanges`. The MCP server asks for
  60 seconds. Without the option nothing changes.
- The first check starts when the watch is asked for, before any read. A
  server is started some seconds before its first call.
- The check is repeated once it is half as old as the trust, 15 seconds in
  the server. A timer looks every five seconds whether one is due. It does
  not keep the process alive.
- The checks stop once no read came for `keepCheckedMs`. A server nobody
  asks does not keep reading the tree; the next read then makes the check
  itself, as before, and the checks beside the reads start again.
- A check beside the reads opens the index for itself and changes nothing in
  it. It asks what a read asks, by the same function.
  - When it agrees with the index, the watch may answer for another thirty
    seconds from the time the check began.
  - When it finds the tree changed, or cannot be made, it says so to the
    next read and makes no further check before that read has looked. That
    read checks the tree itself, refreshes the index, and retires a watch
    that had reported nothing, as ADR 0033 decides.
- A read that comes while such a check runs, and has no check young enough,
  waits for that check instead of making a second one.
- Where the index was built with Git, no watch is started and no check is
  made. Where there is no index yet, the first read builds it.
- What ADR 0033 guarantees is unchanged: a read is answered by the watch
  only while a check of the tree that is less than thirty seconds old agreed
  with the index and the watch has reported nothing since.

## Alternatives considered

- Answering from the watch when the check is old, and checking afterwards.
  A change the watch missed would then be answered wrongly once more than
  ADR 0033 allows, and by the read that follows the longest silence.
- A longer trust. The thirty seconds bound how long a missed change can go
  unseen; ten times that would hide the cost and the fault together.
- Checking beside the reads for as long as the process lives. An idle server
  would read tens of thousands of directory entries four times a minute for
  nobody.
- Refreshing the index beside the reads when the check finds a change. The
  refresh writes the index, and a read may then find it rebuilt under it; a
  read that starts the refresh itself already shares it with the reads that
  overlap (ADR 0028). This can follow once it is measured.
- Persisting the time of the last check across processes. The watch that
  vouches for the time since the check ends with its process.

## Consequences

Measured on the copy named above, in one process that watches the tree, with
the trust set to three seconds so that it runs out between two reads:

| Read | Before | After |
| --- | --- | --- |
| First read, one second after the start | 238 ms | 11 ms |
| A read after the trust ran out | 207 to 231 ms | 3 to 5 ms |
| Any other read | 3 to 5 ms | 3 to 5 ms |

- While reads keep coming, the tree is checked every 15 to 20 seconds
  whether or not a read needed it: the metadata of every indexed file, and a
  walk of the directories once the last walk is ten times its own duration
  old (ADR 0028). On the copy that is 0.2 seconds of file-system reads for
  each check, and it ends a minute after the last read.
- A first call that comes before the first check has ended waits for the
  rest of it, not for a check of its own.
- A change the watch missed is found by the next check beside the reads, at
  most 20 seconds later while reads keep coming, where it was found by the
  first read after thirty seconds.
- An index that is stale when the server starts is still refreshed by the
  first read, which waits for that refresh.
- `SEMANTIC_TRELLIS_WATCH=0` turns the watch and these checks off together.
