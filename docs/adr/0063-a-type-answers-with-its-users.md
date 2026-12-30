# ADR 0063: A type answers with its users

- Status: Accepted
- Date: 2026-12-30
- Amends: ADR 0038, ADR 0040, ADR 0044, ADR 0062

## Context

Release 0.20.0 was set up in a private C# project with 7,458 indexed files.
Two questions got answers there that were incomplete or empty: which files use
this class, and which code reads this table.

### The callers of a class are not its users

A trace follows the references that lead to the symbol it was asked for. For a
class these are constructions, base classes, and aliases. Code that calls a
method of the class refers to the method.

- 5,256 types of the main source folder are used from another file. For 2,236
  of them the references to the type itself come from fewer files than use the
  type and its members.
- For 725 of these the trace named some of the files. A static class that six
  files use had one caller, the file with an alias for it. Nothing said that
  there are five more.
- For the others it named none and searched the text. The name of a static
  class that 667 files use is on 1,611 lines. That is more than a trace trusts
  as mentions of one symbol, so it searched for the name behind its namespace
  and listed 5 lines.

Counted by pairs of a type and a file that uses it, a trace accounted for
9,338 of 29,015.

`impact` on the file that declares the class finds these users since release
0.19.0. It answers for a change of files, though, and an agent that asks about
a class does not think of it.

### Tables that are classes

The tables of that project are workbooks. A generator makes a static class of
each, `ShopItemData` in several files, and code reads the class. No reference
names the table. `query-config --table shop_item` and `bridges --target
ShopItem` therefore returned empty lists, the same as for a table that nothing
reads. An agent that was asked which code reads a table lost its first request
to this and needed 14 commands.

## Decision

### A trace names the files that use a type

- A trace whose callers were asked for answers with `users` for each type in
  its focus, and for each Lua table and module that declares functions. These
  are the files that reference it, a member of it, or a member of a type that
  is declared in it. `totalFiles` and `totalReferences` count all of them.
- What the type does with itself is no use of it. All declarations of a
  partial class are one type, whichever was asked for.
- The list is short and the count is exact. Up to 20 files are listed, or the
  first 8 of more: production code before tests, then those with the most
  references. A file shows up to four uses, each with the member and the
  symbol that uses it. A `limit` other than the default lists as many files as
  it says.
- A value of the type is declared, or a constant of it read, without a
  reference in the index. The word index names the files that hold the name of
  the type. Up to 40 of those that hold no reference are read for the first
  line of code that names it, and `mentions` lists up to 12, or the first 6 of
  more. `totalMentions` counts them. Past the 40 it counts files by their
  words, so a comment counts too.
- Where the name stands for another type as well, the text does not say which
  is meant. There is no `totalMentions` then.
- The library and the CLI answer with the same as the agent tools.
  `referencedBy`, `members`, and `mentions` of a trace are what they were.
- At most eight types of one focus are answered for, and `omittedUsers` counts
  the others.

All of this is read from the index at query time. Nothing new is stored, so an
index that 0.20.0 built answers in the same way.

### An empty answer about a table names the class

- When no code reads the table that `query-config` was asked for, or no entry
  matches the target that `bridges` was asked for, the answer holds `types`:
  the classes that carry the name of the table, each with its `users`.
- A class carries the name when it is equal without letter case, underscores,
  and the words that generators add in front or behind: `cfg`, `conf`,
  `config`, `data`, `table`, `tb`, and `tbl`. `shop_item` finds
  `ShopItemData` and `CfgShopItem`.
- A name in parts, `shop/goods` for the sheet of a workbook, finds the class
  `Goods` that is declared in `ShopData`.
- Where some of the classes are used and others are not, only the used ones
  are listed. `omittedTypes` counts what is left out.
- The view for agents adds a `hint` that names the next read.

The lists of tables, rows, readers, and entries hold what they held before. A
class is not put into any of them.

## Alternatives considered

- Lead the edges of the members to the type, so that the trace itself shows
  them. A trace lists 30 symbols and goes on from each. The users of one class
  would fill it, and `referencedBy` would no longer say what refers to the
  symbol.
- Record a reference for every use of a type. ADR 0062 weighed that: the index
  would grow by the type of every field, parameter, and local variable, and
  the words of each file already say where a name is written.
- Give only the number of the users. Of the types whose members other files
  use, three in four are used by at most four files, and the list of those is
  shorter than another request.
- List every user. The class with the most has 919 files. An agent that is
  asked for all of them can raise the `limit`.
- A read of its own for the users of a type. Its description would cost every
  session, and the agent that traces a class does not know that it should have
  asked something else.
- Record each use of a generated class as a read of a table. The project would
  have to say where its tables are, and the users of the class are the same
  answer.
- Send the agent from an empty table answer to the trace, with the name of the
  class and no users. That is the request the answer can save.

## Consequences

The private C# project, in the index of 0.20.0:

| | Before | After |
| --- | --- | --- |
| Pairs of a type and a file that uses it, counted by a trace of the type, of 29,015 | 9,338 | 29,014 |
| Files known for the static class that 667 files use | 0 | 667 |
| Files known for the table that six files read | 1 | 6 |

- The one file that is not counted refers to a function inside of a method,
  which no other file can call. That link of the index is wrong.
- Of 144 classes that were generated from tables, `query-config` and `bridges`
  now name 143 when they are asked for the table, as `shop_item` and as
  `ShopItem`. No code uses the last one, and two other classes with that name
  are used. 0.20.0 returned empty lists for 142 of them.

What an agent is sent, for 300 types with the most users and 300 random ones:

| | Most used | Random |
| --- | --- | --- |
| Characters of a trace, median | 15,773 → 18,859 | 4,676 → 5,352 |
| Characters of a trace, the longest | 26,144 → 29,879 | 22,847 → 24,944 |
| Milliseconds, median | 10 → 17 | 4 → 10 |

- The answer about a table that is a class has 1,467 characters in the median
  and takes 30 ms. The tool list of query mode grows from 6,721 to 6,972
  characters.
- 1,290 reads of one index were compared with those of 0.20.0, and 1,290 more
  after 707 files had been edited and 47 deleted, all without a refresh. No
  field was removed and no value changed, except that `staleFiles` also names
  a changed file that the list of users would have quoted.

Codex CLI 0.178 answered two questions about that project, in three sessions
with each version. All twelve answers named every file. Means of three:

| | 0.20.0 | 0.21.0 |
| --- | --- | --- |
| Which code reads a table that is a class, commands | 17.0 | 11.3 |
| The same, tokens | 382,590 | 310,490 |
| Which files use a class, commands | 14.0 | 13.7 |
| The same, tokens | 231,446 | 273,222 |

- For the table, each session with 0.20.0 first asked `bridges` or
  `query-config` and got an empty list. With 0.21.0 each traced the class
  first, as the skill now says, so none of them met the new answer of
  `bridges`.
- Objects of the other class are handed out by a property. Every session
  searched the text for that property, with the list of users and without it.
  The list saved no request there. Three sessions are too few to tell what it
  costs.

Still not covered:

- Code that is handed an object of a type and does not name the type, `out var
  item`, counts only where the index resolves what it does with the object. It
  resolves calls. A file that only reads a field or a property of the object,
  `session.Clock.IsPaused`, is in neither list.
- A call of a member that a base class declares counts for the base class.
- Files that only name a type are not counted when another type has the same
  name, and the answer does not say how many there may be.
- Tests are told from production code by their path. Folders that are named as
  C# projects name them, `ShopTests` or `Shop.Tests`, are taken for production
  code, as in every other read.
