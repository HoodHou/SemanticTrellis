# ADR 0029: Send agents compact read results

- Status: Accepted
- Date: 2026-12-01

## Context

An agent pays for every character a tool returns. A comparison of working with
and without the index, on this repository and on a private one, found that the
read tools of the MCP server returned more text than the files they describe:

- The outline of a 51,264-character file with 139 symbols was 72,178
  characters of JSON, and 94,692 as the server sent it.
- A two-level trace of 49 symbols and 101 edges was 110,191 characters of
  JSON, 79,231 of them in the edges, and 127,012 as the server sent it.

Three things caused it.

- The server indented the JSON of every result. Indentation was 13 to 31
  percent of the text.
- A symbol repeated its identity. Its id is `<path>#<kind>:<qualified name>`,
  and next to it stood the path, the name, the qualified name, the kind, and
  the id of its parent, which is the id of the file in most cases. Id and
  parent id were 36 percent of a symbol.
- An edge repeated its ends. Its id is the two symbol ids, the kind, and the
  reference id joined together, and the reference id starts with the id of
  the referencing symbol. Edge id and reference id were 71 percent of an edge.

The server also returns each result twice, as text and as structured content,
as the protocol asks of a tool that declares an output schema. A host that
forwards both to its model pays twice for whatever the result holds.

## Decision

The MCP server returns a compact view of the results of `file_symbols`,
`trace`, `grep`, `symbol_search`, and `ask`. The views are built in
`src/mcp/compact.ts`. The application use cases, the CLI, and the library keep
the complete results.

- The text of every tool result is JSON on one line.
- A symbol is `{ id, lines, signature }`, where `lines` is the first and the
  last line. Path, kind, and qualified name are read from the id. A file
  symbol has no signature. `partial` appears only when true.
- A file outline names its one path once, and each symbol by `kind` and
  `name`, the qualified name. The id is `<path>#<kind>:<name>` and is given
  only where that rule does not hold, as for the second symbol of a name.
- A trace lists its focus as ids, each symbol once, and its edges grouped by
  target and kind: `{ to, kind, from }`, where `from` holds every referencing
  symbol once. Two call sites in one symbol are one entry.
- A grep group names its symbol by id and each hit by `line` and `text`. The
  hit count of a group is the length of `hits`; `totalHits` and
  `truncatedHits` appear only when hits were cut.
- A search or ask hit is the symbol with `score`, `matchedFields`, and
  `inDegree` beside it instead of around it.
- A source excerpt is `{ symbol, lines, text }`, with `truncated` only when
  true.
- Empty lists of curated node ids are left out.
- The build metrics of a read are replaced by `refreshed`, with the parsed
  and removed file counts and the duration, present only when the read had to
  refresh the index. The `structure` tool still returns the full metrics.

## Alternatives considered

- Only removing the indentation. It is the safe part and is included, but it
  leaves an outline larger than its file.
- Referring to symbols by position in a list. It is the smallest form, and an
  agent has to count to read it. Ids are longer and cannot be misread.
- Returning the result only as text, or only as structured content. A host
  that reads only the other form would receive nothing.
- A flat list of `{ from, to, kind }` edges. It repeats the target once per
  caller, which is most of the edges of the usual question, who calls this.

## Consequences

Characters of the text a tool returns, before and after, for the same calls.
The first five rows are this repository; the others are a private repository
of 3,898 Lua files.

| Call | Before | After |
| --- | --- | --- |
| Outline, 139 symbols, file of 51,264 characters | 94,692 | 21,025 |
| Trace, 50 symbols and 103 edges | 129,677 | 19,847 |
| Grep, 11 hits in 10 groups | 5,751 | 2,275 |
| Symbol search, 20 hits | 17,606 | 5,924 |
| Ask, 4 hits | 9,734 | 5,024 |
| Outline, 60 symbols, file of 21,871 characters | 34,245 | 7,932 |
| Trace, 42 symbols and 47 edges | 60,605 | 11,278 |
| Grep, 182 hits in 155 groups | 96,552 | 40,067 |
| Symbol search, 20 hits | 17,324 | 4,846 |
| Ask, 4 hits | 6,918 | 3,216 |

- An outline is now 36 to 41 percent of its file instead of 157 to 185
  percent.
- The output schemas of the five tools changed. A client that read
  `structuredContent` by the old field names has to follow. Version 0.12.0
  marks the change.
- A trace no longer tells call sites in one symbol apart, and a grep hit no
  longer carries its column and match length. The CLI still returns both.
- A host that forwards text and structured content still pays twice, now for
  the smaller result.
- The tool descriptions grew by two short sentences that state the id rule
  and the direction of an edge.
