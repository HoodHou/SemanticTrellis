# ADR 0053: An MCP trace takes two levels by default

- Status: Accepted
- Date: 2026-12-09

## Context

The MCP trace tool took one level by default. ADR 0039 measured a trace that
follows its chain to the end, found that it saved no request, and left the
tool as it was. It also turned down a default of two levels, by argument and
without a run: the agent had passed a depth of 2 in its first traces and
asked again for the third level. It closed with the rule that a change to
what a trace returns is judged by an agent run.

A benchmark on a private repository then looked at what an agent asks for
when it is told to trace first. Of 97 traces, 87 asked for one level, and 64
of the 88 traces that were not the first of their session returned no
reference line that an earlier trace of the session had not returned. The
agent walked a chain one level at a time and paid a request for each.

A session costs its requests, about 25,400 tokens each (ADR 0047), and a
character of a result about 0.12 tokens in each later request (ADR 0041).

## Measurement

Two builds that differ in the default of `depth` and in the first sentences
of the tool's description:

| | Default | The description begins |
| --- | --- | --- |
| A | 1 | Follow a call chain from one symbol name or id: its callers upward, what it calls downward, and their source. One call instead of a search and the reads after it. |
| B | 2 | Follow a call chain two hops from one symbol name or id: callers upward, callees downward, and their source. Reuse returned source before tracing a symbol again. |

Both answered the three call-chain questions of ADR 0039 on a copy of that
repository, 13,994 indexed files, three sessions a question and build, the
builds in turn, on one index, with the agent host of ADR 0038 and a rule
that tells the agent to trace first.

| A session | A, default 1 | B, default 2 |
| --- | --- | --- |
| Requests | 9.89 | 8.11 |
| Requests by question | 11.0, 8.0, 10.7 | 9.3, 6.0, 9.0 |
| Tokens | 331,081 | 260,573 |
| Traces | 12.8 | 10.4 |
| Searches | 4.4 | 5.3 |
| Bytes of all traces | 57,061 | 52,484 |
| Bytes of one trace | 4,466 | 5,025 |

| Of all traces | A, default 1 | B, default 2 |
| --- | --- | --- |
| Asked for one level | 52 | 18 |
| Asked for two levels | 11 | 1 |
| Left the depth out | 52 | 75 |
| All | 115 | 94 |

The reference answers hold 36 facts over the nine sessions of a build. A
named every identifier and file of 34 of them and B of 35.

Requests fell by 18% and tokens by 21%, in each of the three questions.
Sessions of one build differ by about 11%. A trace grew by an eighth and a
session made a fifth fewer of them, so it carried less trace text than
before, not more.

In B the agent left the depth out in four traces of five and so took two
levels. The description says how far a trace goes, and the agent stopped
writing a guess of its own.

What a default of two levels returns was also measured without an agent, on
240 functions and methods that have a resolved reference, spread over that
index, each traced at both depths with the other inputs at their defaults:

| | Depth 1 | Depth 2 |
| --- | --- | --- |
| Characters, mean | 4,460 | 6,226 |
| Characters, median | 3,372 | 4,525 |
| Characters, largest | 20,465 | 22,486 |
| Symbols listed, mean | 4.6 | 7.3 |

58 of the 240 return the same at both depths: their chain ends at the first
level. A trace of two levels takes 184 ms in the median where one level
takes 182.

## Decision

- The `depth` input of `semantic_trellis_trace` defaults to 2.
- The description of the tool says that a trace goes two hops and that
  returned source is to be used before a symbol is traced again. The
  sentence that a trace stands for a search and the reads after it gives its
  place to them, and the tool list is one character shorter.
- The CLI and the library keep a default of one level. A reader at the CLI
  writes the depth, and a library caller is code.
- The tool does not follow a chain past its depth. In that, ADR 0039 stands.
- This replaces what ADR 0039 says of raising the default depth.

## Alternatives considered

- Keeping one level. It is build A.
- Three levels or more. Not run with an agent, and the change that is made
  is the one that was run. The limit of 30 symbols and the source budget of
  8,000 characters bound a trace at any depth.
- Changing the default alone, or the description alone. The run does not
  tell the two apart, and each would take a run of its own. They are made
  together as they were measured. The description costs nothing: it is as
  long as it was.
- Following the chain when no depth is given. ADR 0039 built it; the agent
  wrote a depth in 10 of 11 traces. Here it wrote one in 19 of 94, which the
  description may account for, and a followed chain was not run again.

## Consequences

- A trace over MCP that names no depth returns two levels: on the sample,
  1,766 characters more in the mean, about 210 tokens in each later request.
  An agent that wants one level writes `depth: 1`.
- On the measured questions a session costs 1.8 requests fewer.
- The run used one agent host, one rule, and questions that ask for a chain.
  A question that one search answers calls no trace and does not change. A
  host that shows its model the description at another time, or not at all,
  was not measured.
- The reason ADR 0039 gave against a default of two levels did not hold in
  a run. Its rule did: the change was judged by an agent run.
