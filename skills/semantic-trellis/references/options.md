# Options of the reads

Every read takes `--agent`, which prints the compact JSON that the
SemanticTrellis MCP read tools return, with the same defaults. Without it the
commands print text for a person.

The defaults were measured with agents. Change one only for a reason the
result gives you, such as an `omittedSymbols` count that hides a caller you
need.

## trace

```text
strellis trace <name> [repository] --agent [--also <name>]... [--direction incoming|outgoing|both] [--depth N] [--limit N] [--no-body] [--max-source-characters N]
```

| Option | Default | Meaning |
|---|---|---|
| `--direction` | `both` | `incoming` for callers only, `outgoing` for callees only |
| `--also` | none | Repeat up to seven times for related names or ids in the same trace. The budgets are shared. |
| `--depth` | 2 | Levels on each side of the focus |
| `--limit` | 30 | Symbols to list, nearest to the focus first |
| `--no-body` | off | Leave out source |
| `--max-source-characters` | 8,000 | Budget for all returned source |

A trace does not turn around at a symbol it reached: a helper that the focus
calls does not bring in the helper's other callers. Trace the helper for them.

## grep

```text
strellis grep "<text>" [repository] --agent [--regex] [--ignore-case] [--in <path>] [--kinds <kind,kind>] [--context-lines N] [--include-body]
```

The pattern is fixed text unless `--regex` is given. For alternatives, use
`strellis grep "openFile|closeFile" --agent --regex`. `--in` limits the search
to a path prefix, and `--kinds` to symbols of the given kinds, such as
`function,method`. `--context-lines` adds lines around each hit, and
`--include-body` the source of each symbol with a hit.

By default an agent search lists six hits per symbol, up to 6,000
characters of hit text and ids, and 8,000 characters of requested source.
Use `--max-hits-per-group`, `--max-hit-characters` and
`--max-source-characters` to raise a limit when relevant matches were cut.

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
