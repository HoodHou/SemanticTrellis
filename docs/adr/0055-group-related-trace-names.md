# ADR 0055: Walk related trace names together

- Status: Accepted
- Date: 2026-12-14

## Context

A source search often gives an agent both ends of a call or dispatch. Sending
one trace per name repeats the index check, the walk through common neighbors,
and their source in the conversation. Two calls can overlap even with a depth
of one. In nine earlier sessions on a private Lua and C# repository, agents
made 97 trace calls. Of the 88 responses after the first of each session,
64 covered no new line of the source ranges used to grade the answers.

## Decision

An agent can include up to seven more names or ids with the first name in
`semantic_trellis_trace`. The optional input is `also`. The equivalent CLI
form is `strellis trace Entry --agent --also Handler --also Submit`.

The reader resolves each distinct name in the same snapshot. The first
match of each name gets a place before the second match of any name. A
symbol known by two names takes one place. The existing walk starts at the
union of the matches, follows callers upward and callees downward, and
emits each symbol and edge once. Each edge still requires a reference in
the index. As with one name, the tool follows two levels by default.

In a grouped result, `trace.queries` maps each name to its positions in the
focus, the leading entries of the compact symbol list. An empty list is a
miss. The count of additional matches left out of a name is distinct from
the count of neighbors the walk reached and left out. A name that matches
several symbols makes the result ambiguous. Two different names that each
match one symbol do not.

The whole result shares the usual symbol and source budgets. Each focus
gets a share of the remaining source first. A short definition gives unused
space back to clipped definitions before any neighbors are read. A partial
excerpt cites the lines actually returned, including when the limit fell
inside a line. Split source lines are retained for up to sixteen files at
a time during one read and never reused across requests.

## Alternatives and consequences

- Remembering what a connection has already seen would make the same
  request depend on connection history, concurrent calls and edits. A group
  is explicit and self-contained, and works in a single CLI process too.
- Every extra name competes for source space. Group endpoints found in the
  source. A single name gets its own budget and is a better way to inspect
  one unresolved caller or a large method in isolation.
- Names that miss get an empty focus. In a group with no matches the
  suggestions concern the primary name. Caller evidence collected for the
  whole focus can differ from that of individual traces.
- Index contents, refresh rules, source-hash checks and write workflows
  are independent of grouping.

## Measurement

On the same frozen 4,279-file Lua and C# corpus, three sets of known
endpoints held three, four and three names. For each set the grouped
trace returned exactly the union of the symbol ids and reference edges
from separate traces. The single shared source budget changed which
neighbor excerpts fit. The ten responses took 76,871 UTF-8 bytes in all
and the three grouped responses took 42,354.

Two in-process MCP clients used the same index in query mode with the
Windows change watch active. The baseline sent the separate requests
concurrently. Each case ran twice to warm up, then 16 times per build in
alternating order. The table shows medians.

| Names | Separate, ms | Grouped, ms |
| ---: | ---: | ---: |
| 3 | 19.08 | 8.69 |
| 4 | 21.46 | 6.34 |
| 3 | 22.93 | 3.90 |

The cost of discovering the endpoints matters. In a separate comparison
on those three questions, Codex CLI 0.173.0 with GPT-6.2-Sol at low effort
was asked to trace and to group related names when supported. Three
repetitions per question gave nine sessions per build. Both builds
covered 36 of 36 reference facts. The new build made 77 tool calls instead
of 143 and used 218,908 uncached input tokens instead of 259,064, but took
411.2 seconds against 372.8 and used 4.5% more total tokens including
cached input. It asked about 133 names in 41 traces where the baseline
asked about 77 names. Grouping is optional. The tool advises starting
with one entry and grouping only known endpoints.

In another nine sessions per build, the prompt required one index read and
left tool choice to the agent. No session grouped names. Both builds covered
all 36 facts. The elapsed totals were 432.5 seconds for the baseline and
422.9 for the new build, with 3.9% more total tokens in the latter. These
small samples support the direct tool measurements and show no consistent
end-to-end time and token saving from asking the agent to group names.
