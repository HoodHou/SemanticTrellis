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
| `found` | False when nothing carries the name; `suggestions` then lists names close to it |
| `queries` | With `--also`, each distinct name and its zero-based `focus` positions in `symbols`. An empty list means a miss. `omitted` counts additional matches skipped for that name. |
| `ambiguous` | At least one name matched several symbols. Use the id of the one you mean |
| `omittedSymbols` | Symbols the trace reached and did not list, farther from the focus than the listed ones |
| `members` | What a class or table in the focus declares, by file |
| `mentions` | Only for a focus without resolved callers: the lines of text that name it, grouped by the symbol they are in. `total` counts them all; `pattern` is the regular expression that was searched, which grep accepts |
| `owner` | Only for a method with a common name and no resolved caller: how the class that declares it is used, which of its other methods are referenced and where, and which are not |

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
