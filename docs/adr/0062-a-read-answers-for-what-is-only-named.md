# ADR 0062: A read answers for what is only named

- Status: Accepted
- Date: 2026-12-29
- Amends: ADR 0035, ADR 0042, ADR 0054, ADR 0058, ADR 0059, ADR 0060, ADR 0061

## Context

Release 0.19.0 added `impact`, `bridges`, and `query-config`. Agents then got
six questions about a private C# and Lua tree of 4,272 source files and 549
configuration tables: what uses two changed files, what still uses a deleted
one, who sends and handles a protocol, which protocols have no handler, what a
table holds, and which code reads one. Codex CLI 0.178 answered them in 24
sessions, half with release 0.19.0 and half with 0.18.0. Every answer was
right. The sessions still showed six places where a read left something out,
or was not reached at all.

- **Names without a reference.** `impact` lists references. The index makes
  none for the type of a field, a name in a string, or a class that a table of
  names holds. For the two changed files it named 8 of the 12 files that use
  them.
- **Tables under their own names.** The index knew 22 places that read a
  table, and the code of the tree has about 2,250. It keeps its tables in one
  global Lua table and reads them as `Config.ShopItem.prices[id]`. Only a
  call, `Config.ShopItem.get(id)`, was recognized. The tables also have two
  names. The file is called `shop_item`, the code says `ShopItem`, and neither
  found the other.
- **A name that is gone.** All four sessions on the deleted file traced its
  class first and got a miss that said nothing more, although the index held
  the six places that still use it. They then searched the text.
- **Cut lists.** `bridges` stopped at 500 of 982 places that send a protocol,
  without a word. A search of the tables for a text returned 27,000
  characters, 23,000 of them a list of tables, most of which had nothing to do
  with the rows it found.
- **Lists of paths in PowerShell.** `impact --files a.cs,b.cs` arrived as one
  path, `a.cs b.cs`: PowerShell takes the comma for a list of two values, and
  the launcher that npm writes joins them with a blank. The answer looked as
  if nothing used the files. Both sessions with two files lost a request to it.
- **A skill that is not opened.** ADR 0054 found that Codex loads the skill
  when a task matches its description. Codex 0.178 no longer shows its model
  the descriptions of skills, only their names. Both sessions with default
  settings left the skill unopened. All ten that were shown the descriptions
  opened it, and so did the twelve that were given its name.

A second private project of this kind is written in C# alone, 3,545 files. Its
tables are static classes, each split over several generated files,
`ShopItem.cs` and `ShopItem.Prices.cs`, and code reads them through an alias,
`using Items = Game.Tables.ShopItem;`. There the first two gaps have another
form:

- The adapter did not know what an alias stands for. Of about 2,200 references
  written through one, 45 led to a declaration.
- Every file of a split class holds the name of the class. What only names the
  class was a use of each of its files.
- `new List<int>()` led to a class `List` that one of the tables declares in
  itself, 5,351 times.

## Decision

### `impact` lists what only names a changed file

- `mentions` lists the files that name in their code what a changed file
  declares and that hold no reference to it, one line for each file, as many
  as `maxCallers`. `totalMentions` counts them.
- The names are those of ADR 0061, and in C# also `Entry` for a type
  `EntryAttribute`, as an attribute is written. A type with a plain
  lower-case name is looked for too. Before, such a name was taken for a word
  of the language.
- The word index says which files hold a name, and the text of those is read
  as it is on disk now: at most 200 files for one changed file and 400 for a
  change. Comments are blanked out first. A name in a comment is no use of the
  type and no longer asks for `verify` by itself.
- Such a file asks for `verify` and never for more, as in ADR 0061. So does a
  name that more files hold than were read, also when none of those read uses
  it.
- The warning that a change may have removed something names only what neither
  the file, nor another part of its types, nor a base of theirs declares. A
  call that leads nowhere because two declarations answer it is no sign of
  that.

### C# is read with its aliases, and a split type by its parts

- An alias of a file is recorded as the type that it stands for, in calls,
  declared types, constructions, and base types. A parameter, a local, or a
  field of the same name is nearer and hides it.
- Of a type that several files declare, a file is used by code that names the
  type and a member that this file declares. The other files of the type name
  its members without the type. What names the type alone means the file that
  is called after it, `ShopItem.cs`.
- When code names the type and nothing that the changed part declares, the
  change may have removed what it uses. That asks for `verify`.
- A call that leads nowhere because two methods take as many arguments counts
  for the file that declares them, `Items.Prices.TryGet(1)` for the file that
  declares `Prices`. The name of a member that no file declares any more
  counts for every file of the type, because any of them may have lost it.
- Of a part that is gone, only what is missing now can be told. `impact` lists
  the code that names a member of the type which no file declares any more. The
  reason names the files that still declare the type, because they can use what
  is gone without naming it.
- A type that is declared in another type is found by its bare name only from
  inside of that type and from files that extend it.

### Tables are compared by one key and read under the name of the project

- Two names are one table when they are equal without letter case and
  underscores. `query-config`, `bridges --target`, and `impact` compare them
  this way. The sheets of a workbook, `shop_item.prices`, are also found by
  the name of the workbook, because code reads them through one module.
- Lua that names a table of `Config`, `Cfg`, or `Tables` reads it. The adapter
  records one `reads_config` reference for each line and each longest name in
  it, `Config.ShopItem.prices`, with the table as its target. The lines that
  make the table, a value written to it, a function declared in it, and a
  function of the namespace itself, `Config.Get(…)`, are no reads.
- A read leads to a sheet, or to a module of the language that reads it. With
  every read recorded, a C# class that happens to have the name of a table
  would otherwise become its target. A read of `Config.Skill` leads to no
  module or class `Skill` at all, because that is not what it names.
- A Lua file that makes `Config.ShopItem` is that table for `impact`, as a CSV
  file is. The code that reads a changed table is listed among its callers.
- The rule of ADR 0060 stands: a change to a table that code reads asks for
  `must-review`.

### A miss lists the lines that still write the name

- When a query reads as a name, an id, or a path and no symbol carries it, a
  trace searches the text for it and lists up to 20 lines in `mentions`, code
  before comments and documents. With `also`, every missed name has its own.
- A member is searched behind its owner first, `Bag.Open`. When no line writes
  that, the part of the query that nothing declares is searched, because that
  is what is gone: the name of the member, then its owner. A name that is
  declared elsewhere too is listed only when at most 40 lines hold it.
- The trace stays a miss. It does not start from those lines and returns no
  source for them. A query that is a text or a number is not searched, so what
  ADR 0042 found for such traces still holds.
- `total: 0` says that no indexed file holds the name.

### Lists say what they left out

- `bridges` has `omittedEntries` and `nextOffset`, and takes an `offset`.
- `query-config` has `omittedTables`, `omittedRows`, and
  `omittedCodeReaders`. A search for rows lists the tables of the rows it
  returns and no others.
- An agent is given such a field only where something was left out.

### A list of paths survives PowerShell

`--files`, `--kinds`, and `--add-extensions` take their values separated by
commas or by blanks. A path can hold a blank itself, so `--files` splits at
blanks only when every part is a file or ends as the name of one does. The
skill writes the lists in quotes.

### A rule file names the skill

The documentation recommends one line in the `AGENTS.md` of a project that
has the skill:

> For how code connects - who calls or reads something, what a change or a
> deleted file affects - use the `semantic-trellis` skill before searching
> with `rg` or opening files.

Codex gives its model that file. The line cannot be a part of the skill: an
agent that has not opened the skill does not read it there.

## Alternatives considered

- Record a reference for every use of a type. The index would grow by the
  type of every field, parameter, and local variable, and each would have to
  be resolved. The word index already says where a name is written.
- Lead a call to the first of two methods that take as many arguments. ADR
  0010 leaves such a call open. The first may be the wrong one, and an edge
  reads as a fact. `impact` only has to know which file is meant.
- Count a comment as a mention too. Of the files of the tree that hold the
  name of another file's type, 14% of those that name a C# type and 7% of
  those that name a Lua table do so in comments alone. None of them breaks
  when the type changes.
- A setting for the tables that hold the configuration of a project. The three
  names were recognized before, only not in every place. A project that uses
  another name can still name its reading functions, as in ADR 0058.
- Resolve a read of `Config.ShopItem` to the Lua table that makes it, so that
  a trace follows it. Every function that reads one large table would then be
  two steps from every other one, and a trace of any of them would fill with
  them. `query-config` and `impact` answer who reads a table.
- Ask for `must-review` only from five readers on, as for callers. The rule
  was made for tables whose readers are known, and now they are. Of 549 tables
  495 have a recorded reader and 411 have five, so a threshold would change
  little.
- Start a trace from the lines that hold a missing name. ADR 0042 measured
  that: the answers got longer and the sessions no shorter.
- Count the lines that a search for the missing name would find and leave the
  search to the agent. It costs the request that this saves.
- Let `strellis init` write the line into `AGENTS.md`. The file belongs to the
  project and every agent in it reads it, so a change of it is not a side
  effect of setting up an index.

## Consequences

The tree of the agent test, with release 0.19.0 and with this one:

| | Before | After |
| --- | --- | --- |
| Files named for the two changed files, of 12 | 8 | 12 |
| Recorded reads of tables | 22 | 2,258 |
| Characters of a search of the tables for a text | 27,086 | 4,387 |
| Milliseconds of that search | 117 | 6 |
| Characters of a trace of the deleted class | 124 | 2,239 |
| Lines it lists, of the 6 that still use the class | 0 | 6 |

- The recorded reads were compared with an independent search of the text. It
  finds the same 2,248 lines and two more, which are Lua inside a string.
- Indexing 3,573 Lua files takes 24.6 s instead of 23.8 s, and the index of
  the whole tree is 0.2% larger. After an upgrade every reference is resolved
  again once, and Lua and C# files are read again once.
- `impact` for one changed C# file takes 7.5 ms in the median instead of
  6.4 ms, because it reads the files that hold the name.

The project in C# alone, with a change to each of the 629 files that declare a
part of one of its tables:

| | Before | After |
| --- | --- | --- |
| Files listed, of the 2,358 whose code names the part | 709 | 1,961 |
| Files listed that name another part or none | 496 | 49 |
| References through an alias that lead to a declaration, of about 2,200 | 45 | 1,176 |
| Links to a nested class from code that cannot mean it | 5,353 | 0 |

- Compared with a search of the text that knows the aliases. The 397 files that
  are missing all use one class, which more than 200 files name, and the reason
  says that there are more.
- Each of these files was also taken away once and asked about with
  `--no-refresh`. The same 1,961 files are listed, and 20 that do not name the
  part. With 0.19.0 it was 709 and 496.
- Most references through an alias that still lead nowhere call a method that
  has a second form with as many arguments.

Every one of the 4,821 files of the tree with Lua, taken as a change of its
own:

| | Files | `fast` | `verify` | `must-review` |
| --- | --- | --- | --- | --- |
| C# | 700 | 32 → 33 | 289 → 291 | 379 → 376 |
| Lua | 2,692 | 15 → 20 | 1,756 → 1,751 | 921 → 921 |
| Lua made from tables | 880 | 774 → 1 | 106 → 736 | 0 → 143 |
| Configuration tables | 549 | 0 → 0 | 500 → 46 | 49 → 503 |

- The tiers of code change for 13 files of 3,392. The eight that are `fast`
  now are named by others in comments alone. The two that no longer are
  declare a type with a plain lower-case name. Three are parts of a split
  type, and what was counted for them uses another part.
- Nearly every table asks for `must-review`, because nearly every table has a
  reader. A host that sends changes to people by the tier sends far more of
  its tables.
- Eight Codex sessions with default settings and the line in `AGENTS.md`
  answered three of the six questions with this release: the two changed
  files, the deleted file, and the readers of a table. All eight opened the
  skill in their first request, and every answer was right. Two of them had
  the line in the 73-line rule file of a real project. The question about the
  table took 6 requests in both of its sessions, where it had taken 9.5 on
  average. Two sessions a question say nothing certain about cost.
- Four more sessions on the project in C# alone were asked about a changed and
  a deleted file of two split classes, one session a question with each
  release. 23 files name what is in them. With this release the first read,
  `impact`, held all 23. With 0.19.0 the reads held one of them, a text search
  found the others, and one answer gave a file a wrong name. Three more files
  get a row from a helper, as `out var`, and do not name its type. No read
  listed them, and the agents found them with a text search. They searched the
  text with both releases, and the sessions cost about the same.

Still not covered:

- A table whose name is put together at run time, `Config["Skill" .. id]`, has
  no recorded reader there.
- Code often has other names for the sheets of a workbook than the workbook
  itself. A reader of one sheet is therefore listed for each of them.
- `mentions` names a file and one line of it. Whether that line breaks is for
  the reader to say.
- A nested type that is inherited over two steps, inherited in another file of
  a split type, or opened with `using static` is not found by its bare name.
  Neither tree lost a link to that.
- A miss lists no lines in a repository of more than 20,000 indexed files,
  because a trace does not search the text of one.
