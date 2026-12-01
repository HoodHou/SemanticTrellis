# ADR 0032: Offer a query mode for agents that only read

- Status: Accepted
- Date: 2026-12-01

## Context

The MCP server registers 28 tools for the whole life of a curated repository:
bootstrap, projections, sync, review, curation, and reading. Most sessions of
a coding agent only read. Measured on this repository, what the server sends
for its tool list is 69,997 characters:

| Part | Characters |
| --- | --- |
| Output schemas | 49,006 |
| Names, descriptions, and input schemas | 16,001 |
| Of that, the descriptions | 1,782 |

The six tools that read are 15,802 characters of it, 11,552 of them output
schemas. A host decides which of this reaches its model; whichever it
forwards, the tools an agent never calls are most of it, and every tool is
another one the model can choose by mistake.

ADR 0029 left one cost in place. The server returns each result as text and
as structured content, because the protocol requires structured content of a
tool that declares an output schema: the SDK's server and client both reject a
result without it. A host that forwards both copies to its model pays twice
for every result. Dropping the structured copy alone is therefore not
possible; the output schema has to go with it.

## Decision

- The server takes a mode. `full`, the default, is the server as it was.
  `query` is for an agent that reads and never curates.
- In query mode the server registers six tools: `ask`, `trace`, `grep`,
  `file_symbols`, `symbol_search`, and `graph`. None of them writes.
- In query mode a tool declares no output schema and returns its result once,
  as the one-line JSON text that full mode sends next to the structured copy.
  Names, descriptions, input schemas, and the results themselves are those of
  full mode.
- The server instructions in query mode are one sentence about reading. The
  rules about patches and projections belong to tools the mode does not offer.
- The mode is chosen when the process starts: `--mode query` on
  `strellis-mcp` and `strellis mcp`, or the environment variable
  `SEMANTIC_TRELLIS_MCP_MODE`; the option wins. It cannot be changed by a tool
  call, like the repository root.
- The entry points reject an option or a mode they do not know. An ignored
  misspelling would start the full server where the reader's one was meant.
- Every tool is still declared once. The mode is applied where a tool is
  registered, so a tool cannot differ between the two modes by accident.

## Alternatives considered

- Two switches, one for the tool set and one for the result form. Each
  combination would have to be tested and explained, and no use was found for
  the read tools with schemas or for all tools without.
- Dropping only the structured copy, as first proposed. The protocol forbids
  it while a tool declares an output schema.
- Making query mode the default. It would take the curation tools away from
  every existing configuration.
- Trimming the output schemas in full mode. They are what a client validates
  against, and the curation workflow relies on structured results.
- A second server binary. It would be the same code with a different default.

## Consequences

Characters, measured on this repository with an in-process client.

| What an agent is sent | Full mode | Query mode |
| --- | --- | --- |
| Tools | 28 | 6 |
| Tool list | 69,997 | 4,161 |
| Names, descriptions, and input schemas | 16,001 | 3,234 |
| Instructions | 423 | 94 |
| Outline of a large file | 23,992 twice | 23,992 once |
| Ask with four hits | 5,025 twice | 5,025 once |

- Whether a host forwards output schemas, or both copies of a result, to its
  model was not established for any host. Query mode removes both costs
  wherever they are paid and changes nothing where they are not.
- A client that reads `structuredContent` gets none in query mode and has to
  parse the text, which is the same JSON.
- An agent in query mode cannot sync, review, or curate. Those sessions use
  full mode; the two can run side by side on one repository, since each
  process opens the index only while it answers.
- The resources are the same in both modes.
- Existing configurations are unaffected.
