# ADR 0031: Let a pass over many files use the source cache without evicting

- Status: Accepted
- Date: 2026-12-01
- Amends: ADR 0023

## Context

ADR 0023 bounded the verified source cache at 64 million characters and
evicts the least recently used entry. A grep of the whole repository, and a
question in Chinese, Japanese, or Korean, read the indexed files in path
order. When the sources are larger than the budget, each read that misses
evicts the entry the pass will ask for next but a few, so the pass ends with
the cache holding only its last files. The next pass misses on every file. A
simulation of the cache gave a hit rate of zero as soon as the sources exceed
the budget, at 1.05 times as well as at 2.3 times.

Measured on 3,898 files of 36 million characters with the budget lowered to 20
million: four passes took 550, 556, 549, and 551 ms, the same as a pass with
an empty cache.

## Decision

- A read can be marked as part of a sweep, a pass over many files. A sweep
  read returns a cached source and stores a source it had to read when there
  is free room. It evicts nothing and does not count as a recent use.
- Grep, the reading of files for source terms, and the rescan of literal
  references after a document change mark their reads as sweeps. Reads of the
  sources a result returns stay ordinary reads.
- The budget and the verification of every read are unchanged: a read still
  checks the size and modification time of the file, and a source that had to
  be read is still hashed.

## Consequences

- With the budget at 20 million characters the four passes took 573, 408,
  402, and 390 ms: the part of the sources that fits stays cached. With the
  default budget, which holds those sources entirely, a pass took about 250
  ms before and after.
- What a sweep caches is what it met first while there was room. Ordinary
  reads still evict the least recently used entry, and entries stored by a
  sweep are the first to go because a sweep never marks them as used.
- Most of a fully cached pass on that machine is the check of each file's
  size and modification time, about 200 of 250 ms. Skipping it when a
  freshness probe has just checked the same files was considered and left
  out: a read without stale repair has no such probe, and it must keep
  failing when a file changed after it was indexed.
- A repository larger than the budget still reads the rest from disk on every
  pass. The budget itself was not raised.
