# ADR 0045: Bound what a search returns, and take the direction words agents write

- Status: Accepted
- Date: 2026-12-09

## Context

A benchmark of version 0.14.0 on a private repository reported two faults of
the tools themselves.

A search for one word, with `limit: 20`, returned 774,634 bytes. A hit
carried the whole matching line, with the spaces at its ends removed. A
bundled or generated file is one line, and every match on that line is a hit
that carries the line again. The limit counts hits, so twenty of them could
hold twenty copies of a file. An agent pays for every character of a result
in each later request of its session.

The same benchmark found sessions that called the trace tool with
`direction: "out"` and `direction: "callees"`. The tool takes `incoming`,
`outgoing`, and `both`. A call with another word fails, and the agent spends
a request to learn the word.

## Decision

### A hit shows a part of a long line

- A hit carries at most 240 characters of its line. A longer line is cut to a
  window of that length around the match, and the hit says `truncated: true`.
  `column` and `matchLength` still describe the whole line, so the place of
  the match in the file is as before.
- A line of 240 characters or less is returned whole, as before.
- The CLI prints a cut line between two ellipses.

### A search has a budget for its hits

- `maxHitCharacters` bounds the hits of one result: 40,000 by default,
  at most 400,000. A group costs the length of its symbol id and a hit the
  length of its text.
- The best groups are listed until the budget is spent. A hit that does not
  fit ends the list. The hits that are not listed are counted, as those
  beyond `limit` are: in `truncatedHits` of their group, and in the totals of
  the result.
- The first hit of a result is listed whatever it costs, so a search that
  matched never answers with nothing.
- Returned source keeps its own budget, `maxSourceCharacters`.
- The CLI takes `--max-hit-characters`.

### A direction can be named by the words agents use

- `direction` of the trace and graph tools, and `--direction` of the CLI,
  also take these words, in any letter case:

  | Meaning | Words |
  | --- | --- |
  | `incoming` | `in`, `inbound`, `callers`, `caller`, `up`, `upward`, `upstream`, `dependents` |
  | `outgoing` | `out`, `outbound`, `callees`, `callee`, `down`, `downward`, `downstream`, `dependencies` |
  | `both` | `all`, `either`, `bidirectional` |

- The declared input stays the three names with `both` as the default, so the
  tool list an agent is sent does not grow. Another word is refused as
  before.
- The words are a rule of the domain, `traceDirectionOf`, used by the MCP
  schema and by the CLI.

## Alternatives considered

- Cutting the line to its first characters. The match is what the reader
  asked for, and in a one-line file it is seldom at the start.
- Leaving out a hit on a long line. The search then says nothing where the
  text is, which is what was asked.
- A budget in bytes of the encoded result. The result is encoded by each
  transport; the text of the hits is what grows without bound, and counting
  it is exact in every transport.
- Listing the aliases in the declared input. Every session would be sent
  them with the tool list, to save the few sessions that guess a word.

## Consequences

- Measured on a generated file of one line with 2,000 functions: a search
  with `limit: 20` returned 2,317,202 characters and now returns 6,020; with
  the default limit it returned 5.79 MB and now returns 14,743 characters.
- The input schema of the search tool is 83 characters longer. The tool list
  is 74,509 characters in full mode and 4,628 in query mode.
- A caller that read `text` as the whole line now reads a part of a line
  longer than 240 characters, marked `truncated`. The whole line is in the
  file at `line`.
- The outline of a file is not bounded by this change: `file_symbols` of that
  generated file returns 165,988 characters, one entry for each function.
  The source budgets bound a trace and an ask.
