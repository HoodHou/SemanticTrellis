# Options of the reads

Every read takes `--agent`, which prints the compact JSON that the
SemanticTrellis MCP read tools return, with the same defaults. Without it the
commands print text for a person.

The defaults were measured with agents. Change one only for a reason the
result gives you, such as an `omittedSymbols` count that hides a caller you
need.

Every read brings the index up to date before it answers. `--no-refresh` keeps
a read from that: it answers from the index as it is stored. Use it only when
the user asks for it or something else refreshes the index, because files that
changed since are not seen as they are now. `staleFiles` names those whose
text the read needed.

## trace

```text
strellis trace <name> [repository] --agent [--also <name>]... [--direction incoming|outgoing|both] [--depth N] [--limit N] [--no-body] [--max-source-characters N]
```

| Option | Default | Meaning |
|---|---|---|
| `--direction` | `both` | `incoming` for callers only, `outgoing` for callees only |
| `--also` | none | Repeat up to seven times for related names or ids in the same trace. The budgets are shared. |
| `--depth` | 2 | Levels on each side of the focus |
| `--limit` | 30 | Symbols to list, nearest to the focus first. Another number is also the number of files that `users` lists for a class; by default those are up to 20, or the first 8 of more |
| `--no-body` | off | Leave out source |
| `--max-source-characters` | 8,000 | Budget for all returned source |

A trace does not turn around at a symbol it reached: a helper that the focus
calls does not bring in the helper's other callers. Trace the helper for them.

## grep

```text
strellis grep "<text>" [repository] --agent [--regex] [--ignore-case] [--in <path>] [--kinds "<kind>,<kind>"] [--context-lines N] [--include-body] [--include-unindexed]
```

The pattern is fixed text unless `--regex` is given. For alternatives, use
`strellis grep "openFile|closeFile" --agent --regex`. `--in` limits the search
to a path prefix, and `--kinds` to symbols of the given kinds, such as
`"function,method"`. `--context-lines` adds lines around each hit, and
`--include-body` the source of each symbol with a hit.

By default an agent search lists six hits per symbol, up to 6,000
characters of hit text and ids, and 8,000 characters of requested source.
Use `--max-hits-per-group`, `--max-hit-characters` and
`--max-source-characters` to raise a limit when relevant matches were cut.

A search reads the files of the index: source, `.md`, `.csv`, and `.proto`.
`--include-unindexed` also reads the other text files of the project, such as
JSON and YAML. Each of them costs a read, so add `--in <path>` in a large
repository.

## ask

```text
strellis ask "<words>" [repository] --agent [--limit N] [--in <path>] [--no-body] [--full]
```

Four hits by default. `--full` returns whole definitions instead of the lines
that match. A question written in Chinese, Japanese, or Korean is also matched
against comments and bodies.

## symbols

```text
strellis symbols <path> [repository] --agent [--offset N] [--include-body]
```

## search-symbols

```text
strellis search-symbols "<words>" [repository] --agent [--limit N] [--in <path>]
```

Twenty hits by default.

## query-config

```text
strellis query-config [repository] --agent [--table <name>] [--id <row id>] [--query "<words>"] [--limit N]
```

Finds rows of configuration tables: CSV files, workbook projections, and
Erlang data modules. `--table` takes a part of a table name, `--id` the exact
id of a row, and `--query` words that a row must all hold. Without any of them
the tables are listed, and no rows. Twenty rows by default.

The name of a table is found in either spelling, `shop_item` or `ShopItem`,
and with it the code that reads the table. A search by `--id` or `--query`
lists the tables of the rows it found and no others. Where no code reads a
table of that name, the classes that carry the name are given in `types`.

## bridges

```text
strellis bridges [repository] --agent [--kinds "<kind>,<kind>"] [--target <text>] [--limit N] [--offset N]
```

Lists references that cross a layer. The kinds are `hotfixes` for a C# method
that Lua replaces, `sends_proto` and `handles_proto` for the two ends of a
protocol, and `reads_config` for code that reads a table. `--target` takes a
part of the name that is referred to: `ShopItem` finds every read of that
table, `ShopItem.prices` those of one part of it. A hundred entries by
default, and `--offset` goes on where a list was cut.

## impact

```text
strellis impact --files "<path>,<path>" [repository] --agent [--max-callers N]
```

Takes the changed files as repository-relative paths, such as those that
`git diff --name-only` prints, joined by commas and in quotes. A deleted file
can be named too. Forty callers are listed by default, and as many other files
that name what changed.
