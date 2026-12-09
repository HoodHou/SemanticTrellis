# ADR 0049: Index the words of each file

- Status: Accepted
- Date: 2026-12-09

## Context

A trace of a function or method that no resolved reference leads to searches
the text of the repository for the name (ADR 0038), again behind its class or
a member that holds it when the name is common, and for the class itself
when the name stays common (ADR 0044). Each of those searches read every
indexed file.

On a copy of the source files of a private repository, 13,994 indexed files
and 131 MB, one pass over the files takes:

| Step | Time |
| --- | --- |
| Metadata of every file | 120 ms |
| Reading every file | 255 ms |
| Hashing what was read | 67 ms |
| Decoding it | 196 ms |
| Testing the expression on all of it | 24 ms |

The cache of verified sources holds 64 million characters, half of that
tree, so each pass read and hashed the other half again. A trace of a method
without callers took 0.8 seconds when its name is rare, and 1.4 to 3.2
seconds when it is common. The test of the expression is the smallest part:
the time goes into reading files that cannot match.

A profile of the trace that remained showed a second cost. The members that
are declared with a type are found by comparing every symbol row, twice,
once to count and once to list (ADR 0044). That ADR measured the scan at
22 ms over 101,890 symbols and left it without an index. Over the 305,386
symbols of this tree the two scans take 199 ms of each trace without
callers.

## Decision

The structural cache schema becomes version 13. Existing indexes are emptied
and rebuilt once, as for every schema change.

### Words

- The full-text table `source_terms` of ADR 0030 also holds, for each file,
  every word of its text that a name can be: each longest run of ASCII
  letters, digits, and underscores, unless it starts with a digit or is
  longer than 64 characters. A word is stored like a two-character term, as
  its hexadecimal code points, so no tokenizer folds its letter case or
  splits it at an underscore.
- A text holds a name between two characters that are not letters, digits,
  or underscores exactly when the name is in that list. That is what a word
  boundary of a regular expression asks for. The index therefore tells which
  files a search for a whole name can match, and leaves out no file that
  can.
- The search for the lines that name a symbol passes the name to the indexed
  search as `word`. The files whose words do not include it are not read.
  Every pattern of that search has the name between word boundaries: the
  name alone, and the name behind its class or a holder.
- A name longer than 64 characters is not in the index. A search for one
  reads every file, as before.
- A file stored without its terms is always read, as ADR 0030 decides, and
  the reader over an index held in memory returns every file.
- Only that internal search uses the index of words. The search tool still
  reads every file: it matches any text, not whole names, and it verifies
  the hash of every file it covers.

### Value types

- The symbols that carry a value type have a partial index on it,
  `symbols_value_type`. The two questions of ADR 0044 read that index
  instead of every symbol row, and the second is not asked when the first
  counts nothing.

## Alternatives considered

- A filter over the bytes of each file before it is hashed and decoded. It
  saves the hash and the decoding of files without the name, 263 ms of a
  pass, and still reads every file.
- A larger cache of sources. Holding the whole tree needs twice the
  characters, in a server that runs next to an editor and a game engine.
- An index of trigrams over the text of each file, which would also serve a
  search for any text. The trigrams of a source file are counted in
  thousands where its words are counted in hundreds, and the search tool was
  not what the benchmark measured as slow.
- A filter in memory, built by the first search of a process. A session of
  an agent is a process, and its first search is the one that waits.
- Searching all patterns of a trace in one pass. With the words indexed a
  pass reads a few files, and a second pass costs little.
- An ordinary table of word and file. ADR 0030 measured that form for
  two-character terms as several times larger than the full-text form.

## Consequences

Measured on that copy. The index holds 1,892,480 words of files, 135 for a
file on average and 12,881 at most; 291,319 words are distinct.

| | Before | After |
| --- | --- | --- |
| Rows of `source_terms` on disk | 4.8 MB | 15.0 MB |
| The index on disk | 475 MB | 485 MB |
| A build from nothing | 87 s | 92 to 97 s |

Traces in one process that watches the tree, as the MCP server does, twelve
symbols of each kind, version 0.15.0 against this change together with
ADR 0046, ADR 0047, and ADR 0048. The methods of the first row are the ones
ADR 0046 names: they have callers that version 0.15.0 did not resolve.

| Trace, median of two rounds | Before | After |
| --- | --- | --- |
| A method with two to six callers | 949 and 1,044 ms | 2 ms |
| A method without callers, name declared once | 802 and 793 ms | 20 and 19 ms |
| A method without callers, name declared 60 times or more | 2,040 and 2,134 ms | 35 and 37 ms |
| The slowest of those traces | 3,175 ms | 235 ms |

- Without the watch, as a library call, a trace of a method without callers
  takes 184 ms when its name is rare and 238 ms when it is common, next to
  175 ms for a method with callers: what remains is the check of the tree
  that every such read makes.
- A common name is still read where it is: a name that thousands of files
  hold reads those files. The slowest trace above is such a name.
- The search for the lines that name a symbol now answers for the text as it
  was indexed, as the edges of the same trace do. A file that changed after
  the read checked the tree is noticed only where its indexed text held the
  name: it is read and fails the hash check, as before. A file that holds
  the name only since that change is not read, and its line is found once
  the next read has refreshed the index.
- The search tool and a trace that starts from a text (ADR 0042) still read
  every file, about 0.7 seconds for each search on this tree.
