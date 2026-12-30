# Reading the results

Each read prints one line of JSON. A result names every symbol by its id,
`<path>#<kind>:<qualified name>`, which a trace accepts as its query. Line
numbers are 1-based and belong to the file in the id.

A read that had to reparse changed files first adds `refreshed`, with the
number of files parsed and removed and the time it took. It says nothing about
the answer.

A read that could not write the index, as in a read-only sandbox, adds
`"readOnlyIndex": true`. It answered from the index as it was last built and
did not check for changed files, so a symbol added since then is a miss and a
moved line can be off. `strellis structure`, run where the index can be
written, brings it up to date.

`staleFiles` names files that changed or were deleted after the index was
built, when the read needed their text and could not refresh the index: with
`--no-refresh`, or where it cannot be written. What the result says of their
symbols, references, and lines is from the last build, and their text is not
in it: no source, nothing quoted in `mentions` and `owner`, and no match for
the words of a question in Chinese, Japanese, or Korean. Open such a file
directly and look for the symbol by its name. Only a grep searches these
files, as they are now. `omittedStaleFiles` counts those that are not listed.
A changed file whose text the read did not need is not named.

A trace, an outline, and an ask add `curated` when the curated graph of the
repository owns the files they show: the `nodes`, with `locked` on those that
change only by an explicit decision, the `invariants` the code must keep, and
the names of `skills` that govern it. Read the invariants before you propose a
change to that code.

## trace

`trace.symbols` lists each symbol once: the focus first, then its callers and
callees one level at a time, in reading order.

| Field | Meaning |
|---|---|
| `id`, `lines` | The symbol and its first and last line |
| `focus` | Set on the symbols the query named |
| `source.text` | Its source. `source.lines` is given only when the text is not the whole symbol, and `truncated` only when it was cut |
| `source.assignments` | Matching numeric assignments in the same file, with `line` and `text`. Check the scope before relying on a match. |
| `source.directives` | A short block of local feature definitions used by a guard. Verify the active build flags. |
| `signature` | The declaration, where the source does not show it |
| `referencedBy` | The listed symbols that reference this one, by kind of reference: `{"call":["Session.Submit:42,57"]}`. The numbers are the lines of the reference in the file of the symbol that makes it; `+3` says three more lines are not listed |
| `through` | For a C# call such as `session.Player.Bag.Clear()`, the fields and properties it is made through |

A symbol in `referencedBy` is named by its qualified name, or by its id where
two listed symbols share that name. Either one can be traced as written,
without the line numbers.

What the trace says about itself:

| Field | Meaning |
|---|---|
| `found` | False when no symbol carries the name: it was removed, or guessed. `mentions` then lists the lines that still write it, and `suggestions` names close to it |
| `queries` | With `--also`, each distinct name and its zero-based `focus` positions in `symbols`. An empty list means a miss, with `mentions` of its own. `omitted` counts additional matches skipped for that name. |
| `ambiguous` | At least one name matched several symbols. Use the id of the one you mean |
| `omittedSymbols` | Symbols the trace reached and did not list, farther from the focus than the listed ones |
| `members` | What a class or table in the focus declares, by file |
| `users` | For a class or table in the focus: the files that use it or one of its members. See below |
| `omittedUsers` | Further classes of that name, whose users are not given. Trace the id of the one you mean |
| `mentions` | Only for a focus without resolved callers, and for a name that no symbol carries: the lines of text that name it, grouped by the symbol they are in. `total` counts them all, and 0 means that no indexed file holds the name; `pattern` is the regular expression that was searched, which grep accepts |
| `owner` | Only for a method with a common name and no resolved caller: how the class that declares it is used, which of its other methods are referenced and where, and which are not |

An entry of `users` answers for one class. `referencedBy` leads to the class
itself, so it leaves out the code that only calls a method of the class or
reads a field, and that is most of it.

| Field | Meaning |
|---|---|
| `of` | The class |
| `totalFiles`, `totalReferences` | How many files reference the class or a member of it, and how often. The files of the class do not count |
| `files` | The first of them, production code before tests and the most references first. `uses` holds the symbols that reference each member, written as in `referencedBy`: `{"Items.Get":["Shop.Buy:12,40"]}`. `references` is given when the file has more of them than are listed |
| `omittedFiles` | How many of `totalFiles` are not listed. `--limit 60` lists up to 60 |
| `totalMentions`, `mentions` | More files that only name the class, with one line of each: a field of its type, a constant that is read. Missing when another class has the same name, because the text does not say which is meant |
| `omittedMentions` | How many of `totalMentions` are not listed |

The files known to use a class are `totalFiles` and `totalMentions` together.
With both at 0 no other indexed file names the class in its code. A file that
only reads a field or a property of an object it got elsewhere, as in
`session.Clock.IsPaused`, and does not name the class is in neither. Search for
the member that hands the object out, here `Clock`, when that matters.

Mentions are text, not references: a line that names the symbol may mean
another symbol of the same name. A method that nothing is seen to call may
still be called through a receiver the index cannot type; `owner` is what to
look at next to tell.

For numeric handler names, `trace.dispatchCandidate` can show a call
site, the code it calls and quoted members involved in building a name.
Verify the dynamic step from that source. A grouped trace can show
possible receiver calls in `mentions` for a method whose callers could
not be resolved. Treat these as leads.

## grep

`groups` holds the hits by the symbol they are in, with `inDegree`, the number
of resolved references that lead to that symbol. Test files drop out when a
production file matches. Each hit has its `line` and `text`; `truncated` marks a long line
shown around the match. `totalHits` and `truncatedHits` appear when hits were
cut. With `--include-body` a group also carries the `source` of its symbol.

What a search did not look at is in fields of its own:

| Field | Meaning |
|---|---|
| `unlistedFiles` | Given when nothing matched: files of a type that the project configuration does not list, counted by extension. The text may be in one of them, so search those files directly |
| `excludedFiles` | Given when nothing matched: files in directories that the project configuration leaves out by name, counted by directory. The text may be in one of them too |
| `excludedFilesTruncated` | There are more such files than `excludedFiles` counts |
| `staleFiles` | Files that changed since the index was built. Their hits are current, but a new word in them can be missed, and the symbol a hit is put under is the one that was at that line |
| `unindexedTruncated` | With `--no-refresh`, which also searches the text files outside the index that are nearest to the root: some were left out. `--in` leaves out fewer, and `--include-unindexed` none |

Look first for named handlers of a numeric code. A file header that
matches can include a sample of `callables` written as `name:line`.
Trace a name without its line suffix. A sample may be incomplete.

## ask

`hits` ranks symbols by the words of the query, each with its id, lines,
`score`, the fields that matched, and `inDegree`. `sourceContexts` gives short
source for the best hits, and `calleeCruxes` up to two functions they call.
`curatedNodes` lists nodes of the curated graph that match, when there is one.

## symbols

`path` is the file the request resolved to; a unique base name is accepted.
`symbols` lists functions, types, and methods before fields, each with its
`kind`, `name`, and `lines`. The id of a symbol is `<path>#<kind>:<name>`
unless the entry gives an `id`. A long outline is cut: `omittedSymbols` and
`omittedKinds` say what is left and `nextOffset` where to go on with
`--offset`.

## search-symbols

`hits` as in ask, without source.

## query-config

`tables` lists the tables of the rows that were found, or without a search for
rows those whose name matched, each with its `path`, `rowCount`, `fields`, and
`foreignKeys`, the tables its fields refer to. `rows` holds the matching rows,
each with `tableName`, `rowId`, `line`, and the `row` as one object. With
`--table`, `codeReaders` names the code that reads the table, each place with
what it `reads`, such as `Config.ShopItem.prices`. Follow a foreign key with
another `query-config` on that table.

`omittedTables`, `omittedRows`, and `omittedCodeReaders` count what matched and
is not listed. Without them the list is complete.

When no code reads a table of that name, the table can be a class, as one
generated from a workbook is. `types` then names the classes that carry the
name, each with its users in the form of `users` in a trace, `omittedTypes`
counts further ones, and `hint` says what to read next. `bridges` answers a
`--target` that nothing matches in the same way. Without `types` no class
carries the name either.

## bridges

Each of the `entries` has its `kind`, the `path` and `line` of the reference,
the symbol it is in (`ownerSymbolId`, which a trace accepts), and what it
refers to: `targetName`, and `targetQualifier` with its layer in front, such
as `cs::Game.Unit.Hit`, `proto::CS_CAST_SKILL`, or
`config::Config.ShopItem.prices`. When the list was cut, `omittedEntries`
counts the rest and `nextOffset` is the `--offset` that lists it. No entry
means that no reference was recognized, not that there is none: a project can
send, handle, or read through functions of other names, and a table that is
looked up by a computed name, `Config[name]`, is not recognized. A table that
is a class is used like any other class: `types` names it, as in
`query-config`.

## impact

| Field | Meaning |
|---|---|
| `reviewTier` | `must-review`, `verify`, or `fast`. `fast` means that every changed file was examined and nothing uses or governs it |
| `reasons` | Why, the gravest first. A file that could not be examined is a reason of its own |
| `totalUpstreamCallers`, `upstreamCallers` | The references from files outside the change, each with where it comes from and what it leads to. Code that reads a changed table is among them, as `reads_config` |
| `totalMentions`, `mentions` | The other files that name in their code what a changed file declares, one line each: a field of its type, or its name in a string. The index holds no reference for them, so read the line |
| `missingChangedFiles` | Files that are not on disk: deleted, renamed, or mistyped. Check the spelling before you call one deleted |
| `staleChangedFiles` | With `--no-refresh`: files that are newer than the index. Their present content was not examined |
| `hotfixRisks`, `protocolTouches`, `configTouches` | Hotfixes, protocols, and tables that the change involves |
| `curatedContext` | The curated nodes that own the files, with their invariants and skills |

An entry of `upstreamCallers` whose `toSymbolId` ends in `#file` and whose
`toName` is a name such as `Bag.Open` was found by that name: the index holds
no single declaration for it. It can have been removed by the change, so look
for it in the changed file; `reasons` names those that nothing declares. Uses
that do not name the file, its type, or its table are not found, such as
`Stock.Find(id, out var item)`, which hands out an object of the type. Trace a
caller that passes the type on like this to find who uses it further out.

Several C# files can declare one type, such as `Shop.cs` and `Shop.Items.cs`.
For `Shop.Items.cs` only code that names something declared there is listed, and
when it is gone, code that names a member of `Shop` which no file declares any
more. Ask for all files of the type when the question is about the type.
