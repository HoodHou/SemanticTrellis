# ADR 0039: A trace can follow the chain; the MCP tool does not

- Status: Accepted
- Date: 2026-12-08

## Context

ADR 0038 found that a session of the agent host it measured costs its number
of requests, about 29,000 tokens each, and that an agent told to trace first
made more of them than the same agent with a text search: 9.8 against 7.8 on
release 0.12.8, six sessions each, on the three call-chain questions of the
private repository of ADR 0034. It made 1.7 tool calls in a request where the
search sessions made 3.5: what a trace returns names the symbol to trace next,
so the traces of a chain cannot be asked together.

### What the agent traced next

The six trace sessions made 39 traces, 33 of them after the first of their
session. Where the agent had the name of each of those 33 from:

| The name was | Traces |
| --- | --- |
| In source that an earlier trace returned | 19 |
| A symbol that an earlier trace listed | 3 |
| In a text search | 9 |
| In a file it read | 2 |

For the 22 that came from an earlier trace, the index was asked what lies
between the symbol that showed the name and the symbol traced next.

| Between the two | Traces |
| --- | --- |
| A resolved reference, one level past the depth that was asked | 10 |
| A resolved reference to a symbol already listed, traced to go one level on | 3 |
| A resolved reference from a caller to another of its callees | 1 |
| No reference: a property that is read, a name in a string, a field that is read | 7 |
| A call the resolver left open | 1 |

So 13 traces went one level further along a chain the index already holds.
The agent had guessed the depth: 2 in 11 traces, 1 in 22, none in 6. The
chains are short. The first traces of the three questions, walked to their
ends, reach 27, 36, and 24 symbols, because half of the calls of that
repository have no resolved target and a chain ends at each.

### What a replay predicted

The sessions were replayed against the index with other settings. A trace was
counted as answered when an earlier result of its session had already returned
its focus whole, and a request as saved when nothing else was asked in it.

| Replayed with | Traces answered | Requests of 59 saved | Characters of all traces |
| --- | --- | --- | --- |
| As recorded | 1 | 0 | 214,044 |
| Depth 8, the limits the agent gave | 9 | 3 | 225,598 |
| Depth 8, callees up to 120 lines | 12 | 5 | 210,973 |
| Depth 8, callees up to 120 lines, 30 symbols | 15 | 6 | 314,312 |
| A followed chain as built, the depths and limits the agent gave | 11 | 5 | 210,968 |
| A followed chain as built, depth 1 and 30 symbols | 14 | 6 | 243,268 |

Two things decide the outcome of a replay. A callee that is cut at 30 lines is
asked for again; returned whole, it is not. And a symbol costs more than its
source: a followed chain of 25 short functions came to 22,571 characters of
which 8,402 were source, the rest ids, lines, signatures, and edges. A byte of
a result costs 0.35 tokens in every later request, so a chain that is followed
without a bound costs what the requests it saves are worth.

### What the agent did with a followed chain

The followed chain was built as the decision below describes it and made the
behavior of the MCP tool: every trace took `depth` levels and then followed
the chain, and a callee was returned up to 120 lines. The agent test was
repeated, six sessions with a text search and six told to trace first.

| Per session | Text search, 0.12.8 | Text search, this run | Trace first, 0.12.8 | Trace first, followed |
| --- | --- | --- | --- | --- |
| Requests | 7.8 | 8.7 | 9.8 | 11.0 |
| Tokens | 227,554 | 251,578 | 274,507 | 332,879 |
| Seconds | 45.9 | 47.2 | 48.7 | 65.2 |

The text search sessions do not call the tool, so their difference, 11% in
tokens, is what two runs of this test differ by. The trace sessions did not
come out ahead of it: they cost 21% more than the text search before and 32%
more after. Their 65.2 seconds include one wait of 44 seconds between two
requests of one session.

| In six trace sessions | 0.12.8 | Followed |
| --- | --- | --- |
| Traces | 39 | 55 |
| Characters they returned | 214,044 | 385,216 |
| The same 55 calls, answered without following | | 282,109 |
| Input tokens of a request | 27,771 | 30,120 |

Of the 55 traces, 26 returned more than they would have without following,
and 16 listed levels past the depth they asked for. In both runs, 22 later
traces took their name from the source or the list of an earlier trace:

| Between the two | 0.12.8 | Followed |
| --- | --- | --- |
| A resolved reference that the earlier trace did not list | 11 | 5 |
| A symbol the earlier trace listed | 3 | 3 |
| No reference | 7 | 10 |
| A call the resolver left open | 1 | 4 |

The 5 that are left all came after a trace the agent itself had cut with a
limit of 3 to 12 symbols. The followed chain did what it was built for: the
agent no longer asked for the next level of a chain the index holds. It did
not make fewer requests. It traced other names instead, and each request
carried more. A likely reason is that a longer answer shows more names that
no edge leads to; the test cannot tell that apart from the way an agent's
path differs from run to run.

The replay had predicted 5 or 6 requests saved in 59. It counts the follow-ups
an answer makes unnecessary and assumes the rest of the session stays as it
was. It does not.

## Decision

- The MCP trace tool does not follow the chain. Its inputs, their defaults,
  its description, and its output are those of release 0.12.8, and a test
  holds it to the depth it is given.
- The tool gets no input that turns following on. An agent writes the
  arguments it is shown, so such an input would be the measured default under
  another name, and it would add to the tool list that every request carries.
- The library and the CLI can follow the chain: `traceProjectStructure` with
  the option `followChain`, `strellis trace` with `--follow`. Without them a
  trace is what it was.
- A followed chain takes `depth` levels, as before, and is then walked on,
  callers of callers upward and callees of callees downward, until nothing is
  left to follow, 8 levels are walked, or it has reached more symbols than it
  may list. The level that passes that room is walked whole and is the last,
  so the walk costs at most one level more than the answer shows. A depth of
  0 returns the focus alone and follows nothing.
- A followed chain lists the symbols nearest to the focus first, as a trace
  with a limit does: 30 unless the caller says otherwise, and of them at most
  12 from past `depth`. The symbols within `depth` are listed as a trace of
  that depth lists them.
- When source is returned, a symbol past `depth` is listed only if it comes no
  later in reading order than the last symbol whose source fitted the budget.
  A followed chain is therefore as long as its source budget, and an answer
  does not name symbols that would have to be asked for again to be read.
- A caller of the library may give a share of lines for the symbols a trace
  reaches downward. Without it they get the share of any neighbor.
- The result says how many levels it lists and how many symbols it reached
  and does not list. For a followed chain that number says that the chain goes
  on, not how far: the walk stopped where it passed its room.
- Only resolved references are followed. The index format does not change.

## Alternatives considered

- Following the chain in every trace over MCP. Built and measured above: no
  request saved, and a trace 37% larger for the same call.
- Following the chain only when no depth is given. This was built first: the
  schema named no default depth and the description said to leave it out. In
  the first two trace sessions of an agent test, 10 of 11 traces still passed
  a depth of 1 or 2, so the chain was followed once.
- Raising the default depth. The agent already passed a depth of 2 in its
  first traces and asked again for the third level. A depth is a guess at the
  length of a chain that the caller has not seen, and a deeper trace is the
  larger answer that was measured.
- Withdrawing the walk and keeping only this record. A reader at the CLI pays
  nothing per request for a longer answer and has no agent to ask the next
  level for them. The walk is one bounded loop behind an option, and the
  measurement can be repeated only while it exists.
- Bounding a followed chain by `limit` alone. With 30 symbols the replay saved
  one request more than with the limits the agent gave and returned 282,362
  characters instead of 210,968, most of them ids and edges of short
  functions. The room of 12 symbols past `depth` brings that to 243,268.
- Listing the symbols the source budget did not reach, without source. Each
  costs its id three times and an edge, and is asked for again to be read.
- Turning around at a caller to list what else it calls. One trace of the 33
  wanted that. ADR 0034 left it out because one shared helper pulls in every
  symbol that uses it, and that has not changed.
- Following a call the resolver left open to the declarations that answer its
  name. In that repository 18,461 unresolved calls have exactly one
  declaration of their name, and a sample showed a logging call of the engine
  bound to an unrelated method of the repository. An edge that may be wrong
  is not followed without saying so, and saying so is the subject of another
  record.
- Saying each id once. Ids are the larger part of a trace and the format
  could carry them once. That lowers what every request carries whatever the
  agent does next, which is the kind of saving this record did not find. It
  changes every trace an agent has learned to read and is left for a record
  of its own.

## Consequences

- An agent sees no change from release 0.12.8: the tool list is the same
  size and a trace returns what it returned.
- `strellis trace <symbol> --direction both --follow --include-body` prints a
  chain to its end or to its source budget. The first line says how many
  levels were followed and how many symbols were reached and are not listed.
- On the private repository, with the settings of the measured tool, a trace
  that lists 2 to 4 symbols at depth 1 lists 12 to 15 over 3 or 4 levels when
  it is followed, and returns 14,000 to 17,000 characters instead of about
  3,000. A trace whose chain ends at its first level, or whose first level
  already passes the limit, is unchanged. Following adds a few milliseconds
  to a trace at most.
- A session that traces first still costs more requests than one that
  searches text. Two records in a row, 0038 and this one, answered a
  follow-up before the agent made it, and neither lowered the number of
  requests: the agent spent the rounds on the next name.
- A change to what a trace returns is judged by an agent run. A replay of
  recorded sessions is an upper bound that this record did not reach.
