# ADR 0061: An answer says what it did not look at

- Status: Accepted
- Date: 2026-12-29
- Amends: ADR 0028, ADR 0033, ADR 0054, ADR 0060

## Context

ADRs 0057 to 0060 added Erlang, Protocol Buffers, and CSV files, a review
tier for a change, and reads that do not refresh. Each of them could leave
something out of an answer without a word, and a reader takes silence for
"there is nothing".

### An all-clear that was none

`strellis impact` answered `fast` whenever it had found nothing, whether
nothing was there or nothing had been looked at:

- a deleted file that others still use. Its symbols had left the index, and
  with them every edge that led to it;
- a function removed from a file that stays, for the same reason. With six
  callers in other files it was `fast` in Erlang, in C#, in C# called from
  Lua, and in a global Lua table;
- a mistyped path, a file that no adapter reads, a file edited after an index
  that is not refreshed was built, and a curated graph that cannot be read;
- a file whose uses have no edge: an inherited method, an overload, the
  constructor of a Lua class, the values of a C# enum, and a script module
  reached through a re-export, `import()`, or `require()`;
- a `.proto` file of enums alone, and a table that was emptied.

A private C# and Lua tree of 4,273 files was copied, and every eighth file of
it was taken as a change of its own. Of those 535 files 296 were `fast`. For
193 of the 296, another file names what the file declares.

### A search that read every file

A grep that does not refresh also searches the text files outside the index.
No term index covers those, so each search read all of them: 168 to 174 ms
with 6,000 JSON files, against 6 to 7 ms for the same search of the index
alone. In a private game project with 41,693 such files, reading them all
takes 2.3 to 2.5 s at first and 1.5 to 1.6 s afterwards.

### File types that nobody listed

`strellis init` writes the file extensions its version knows into
`source.extensions`, and a scan takes only files of a listed type. A project
that was set up before the Erlang and CSV adapters existed does not list
`.erl`, `.hrl`, and `.csv`. Its scans skipped those files, and nothing said
so. After the list was corrected by hand, a read still did not notice until
something else made the index stale. ADR 0028 names that gap.

### Reads that refreshed every time

A read decides whether the index is stale from the files Git reports as
changed, and a scan decides which files enter the index. The two did not use
the same rule. A changed file that a scan leaves out, because it is deleted,
over the size limit, or of a type that is not listed, was expected in the
index, never got there, and made every read refresh: 70 to 150 ms a read in a
repository of two files, where a read of an unchanged one takes 2 to 6 ms.
With `structural` settings in the configuration every
changed Lua or Erlang file did the same, because the version stored with a
file includes a digest of the settings and the one it was compared with did
not.

### Reads that failed on one changed file

A read that does not refresh meets files that changed after the index was
built, and so does every read where the index cannot be written, as in the
read-only sandbox of ADR 0054. A trace, an outline, or an ask that had to
return source from one such file failed as a whole, also when that file was
one caller among thirty. Where the index cannot be written a grep failed too,
because it tried to rebuild the index. A trace that searched the text for the
lines that name a symbol lost all of them when one of their files had changed,
and a search in Chinese skipped such a file, both without a word.

In a copy of the tree above, a line was added at the top of every tenth file
after the index was built. Of 90 traces that did not refresh, 14 failed and 38
more lost the lines that name their symbol. Of 90 questions 21 failed, and of
90 outlines with source 10.

## Decision

### What `fast` means

`fast` is given only when all of this holds: the index holds every changed
file as it is on disk, the curated graph was read, neither of them holds
anything that the change touches, and no other file names what the changed
files declare. Whatever could not be examined is a finding of its own and
asks for `verify`. A deleted file that something still refers to asks for
`must-review`.

### Uses are also found by name

- The index keeps a reference that leads nowhere with the name it is written
  with. `Bag.Open()` in a file that still calls it says that something uses
  `Bag`, also when `Bag` is gone or has lost its `Open`.
- The names of a file are the one it is called after, in C#, Erlang, and Lua,
  and in C# those of its top-level types. The word index of ADR 0051 says
  which files hold such a name, and at most 200 of them are read.
- A reference in them counts when it imports the file by its path, when the
  owner it is written with is one of the names, or when it constructs,
  extends, implements, or directly calls one. The rule was compared with the
  references of the tree above that do have a target: it names the right file
  for 47,181 of them and a wrong one for 36. The target of a call by itself
  named the right file once and a wrong one 540 times, so it does not count.
- When neither an edge nor a reference names a file, the word index names the
  files whose text holds its name. That is a reason to look and asks for
  `verify`, never for more. A plain lower-case word is too common for this,
  and a Markdown file that speaks of an existing type does not depend on it.
- `export … from`, `import x = require("…")`, `import("…")`, and
  `require("…")` are recorded as imports, and a directory is also found
  through its `index.js` or `index.jsx`.

### A bounded search outside the index

- A search that does not refresh reads the text files nearest to the root of
  the repository, or to the path it was limited to: at most 2,000 of them,
  the smallest first, until 16 MiB are read. When it leaves some out it says
  `unindexedTruncated`.
- `--include-unindexed` in the CLI and `includeUnindexed: true` in the library
  read all of them.
- The list of files is used again for thirty seconds or for ten times what
  making it took, whichever is longer. A symbolic link is not followed.

### Skipped types are counted and reported

- A scan counts the files that an adapter reads and that the configuration
  does not list, by extension, and stores the counts in the header of the
  index. `strellis structure` and `strellis status` name them with the
  command that lists them, and so does a search that finds nothing.
- `strellis init --add-extensions .erl,.hrl` adds extensions to an existing
  configuration. They are never added unasked. The list also decides which
  files `sync` puts up for review and which files an AI bootstrap may
  disclose, so an upgrade that widened it would widen both.
- A digest of the source policy, which is the extensions, the excluded
  directories, and the size limit, is stored in the header too. A read that
  repairs staleness scans again when the configuration differs from it, and a
  watch that was started under another policy is replaced.
- Both header rows are optional and have no schema version of their own, as
  in ADR 0028. An index stored without them is scanned once to record them.

### One rule for what belongs in the index

The staleness check asks of a changed file what a scan asks: its directory,
its extension, its kind, and its size. The process remembers the files that
were left out and looks at them itself, so one that shrinks below the size
limit is found.

### A changed file leaves a gap, and the answer names it

- A trace, an outline, an ask, and a symbol search answer with what the index
  holds. The text of a file that is no longer as it was indexed is left out:
  its source, its lines that name a symbol, and its part in a search for the
  words of a question. `staleFiles` names the file. This holds for every read,
  since a file can also change while one runs.
- A grep is asked for the text that is there now. It searches such a file as
  it is on disk and names it, now also where the index cannot be written.
- The compact results name at most 20 files, those the result shows something
  of first, and count the others in `omittedStaleFiles`. In the changed copy a
  search in Chinese meets up to 126 changed files and a grep for a common word
  262. The library and `--json` name all of them, and the text output of the
  CLI says which files were not read.
- `grepStructure` and `getSymbolSourceContexts` in the library still fail for
  a caller that turned the refresh off and did not say that it takes such
  files.

## Alternatives considered

- Ask for `verify` whenever nothing was found. A tier that is never `fast`
  says nothing.
- Keep the symbols that a refresh removes, to know exactly what a change took
  away. The index would have to know which revision the change started from.
  The caller knows that; the index does not.
- Merge new default extensions into a configuration when it is read. It
  widens what may be disclosed as much as writing them there does, and nobody
  would see it in a diff.
- Give the text files outside the index a term index. The first search would
  have to read all of them, and a read that does not refresh could not store
  what it learned.
- Search the unindexed files in the order of their names until the limit.
  Configuration that people write is small and near the root; the first files
  by name can all lie in one directory of exports.
- Show the text that is now on the lines of a symbol. One line added above
  moves all of them, and the source under a name would be that of something
  else.
- Parse the changed file for the one answer. The references into it and out of
  it would still be those of the last build, so the answer would mix two
  states of the repository.
- Keep failing, and let the caller ask again without source. An agent pays a
  request for that and loses the source of the files that did not change.

## Consequences

The same 535 files, one at a time, on the same index:

| | Before | After |
| --- | --- | --- |
| `fast` | 296 | 102 |
| `verify` | 94 | 258 |
| `must-review` | 145 | 175 |
| Median time | 2.2 ms | 5.6 ms |
| Longest time | 45 ms | 62 ms |

- `fast` is much rarer, and every other tier comes with a reason that names a
  file, a symbol, or a table. A host that sends changes to people by the tier
  sends more of them.
- Twenty Lua and twenty C# files that had callers were removed from the copy
  and the index was refreshed. Of the Lua files 18 are `must-review`, with
  343 of their 345 calling files found. Of the C# files it is 17, with 95 of
  140. The other five are `verify`.
- A search that does not refresh takes 65 to 67 ms with 6,000 JSON files. In
  the project with 41,693 it takes 113 to 115 ms at first and 71 to 88 ms
  afterwards.
- With a deleted or an oversized file in the repository of two files, a read
  takes 3 to 5 ms from the third on. With `structural` settings and an edited
  Lua file it takes 2 to 4 ms, where each read took 64 to 104 ms.
- JavaScript and TypeScript files are read again once, and every reference is
  resolved again once.
- The report of `impact` only gained fields: `missingChangedFiles` and
  `staleChangedFiles`.
- The reads of the changed copy all answer, and 52 of the 90 traces name a
  changed file. A trace takes 68 ms in the mean there, which is what it takes
  in the unchanged copy. It had taken 6 ms because the search for the lines
  that name a symbol gave up at the first changed file.
- The trace, the outline, the ask, and the symbol search gained `staleFiles`.
  Where no file changed, their results are what they were.

Still not covered:

- Finding a use by name needs the name. After a refresh, `impact` does not
  notice that a changed file lost a global Lua function, a C# extension
  method, or a C# type that is not called after its file. Of a deleted C#
  file only the name of the file is known.
- The text of a file says that a name occurs, not what it stands for. Such a
  finding can be a coincidence, and it says "hold their names" for that
  reason.
- A read that does not refresh does not notice a change of the configuration.
- `staleFiles` names only files whose text the answer needed. A changed file
  that it did not read, and a symbol or a word that is new in one, go
  unnoticed. Rows of a configuration table and bridges come from the index
  alone, and their results name no file.
- A committed file over the size limit that shrinks below it is found only by
  a read that asks Git, and without Git only by the next scan.
