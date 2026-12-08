# ADR 0042: A trace can start from a text

- Status: Accepted
- Date: 2026-12-08

## Context

ADR 0041 brought a session that traces first from 9.8 requests to 8.0. Of
those, 2.5 came before the first trace: searches for a name to start from. A
trace took a symbol, and a question often gives something else: a protocol
number, a command value, a word on a button. ADR 0034 said what to do with
such a value: search for it with grep, then trace what the search finds. That
is two rounds before the first source of a chain is read.

A value like that is how one side of a dispatch refers to the other. The
handler is registered in a table under the number, the sender passes the
number to the network layer, and the host waits for it in another language.
No reference connects them, and the text is in all of them.

The 36 sessions that were recorded for ADR 0039 to ADR 0041, twelve for each
of three questions in a private repository, were replayed against the index.

- Before their first trace they sent 53 requests with searches, which
  returned 235,015 characters.
- Those searches held 122 plain texts. The sessions then traced 64 symbols
  first.
- Each text was given to a trace that starts from the symbols that hold it,
  and the result was compared with the symbols the session traced next.

| Replay of 36 sessions | Any symbol that holds the text may start | Only named symbols start when more than 12 hold it |
| --- | --- | --- |
| Texts that start a trace | 60 | 41 |
| Texts whose lines are listed and nothing more | 0 | 19 |
| Characters of a trace that starts | 13,688 | 7,784 |
| Characters of a listing | | 2,505 |
| Characters of all of them | 821,317 | 366,759 |
| Sessions whose first traced symbols all came back with source | 10 | 8 |
| Of the 12 that ask about a protocol number | 9 | 7 |
| Of the 12 that ask about a word on a button | 0 | 0 |
| Of the 12 that describe a behavior | 1 | 1 |

The replay says where a trace from a text can replace a round and where it
cannot. A protocol number is in few symbols, and one of them is named after
it. A word on a button is in a table of texts and is shown through a key, so
the symbols that hold the word are not the ones the chain runs through. A
description gives the agent keywords to guess, and most guesses are common
words.

A limit of 6, 12, or 24 symbols gave the same sessions and nearly the same
characters.

## Decision

In the CLI and the library, a trace whose query names no symbol searches the
query as fixed text in the indexed source and starts from the symbols that
hold it. The MCP tool does not: there such a query stays a miss with
suggestions. The reason is the agent test under Consequences.

- The symbols are put in the order a chain is likely to start in: one whose
  own name holds the text; then a function, a method, a constructor, or an
  operator; then the one more symbols reference; then the one that holds more
  of the matching lines.
- The first 6 are the focus (`maxAnchors`). The trace takes `depth` levels
  from each of them, as it does from a name.
- A focus that was found by a text is shown around its first line that holds
  it, in the room of a neighbor, 30 lines by default: the line is what the
  trace is about, and the symbol may be a whole file. One that is named after
  the text is shown as a focus is.
- The result says where the focus came from. `anchor` holds the pattern that
  was searched, which a search accepts, the count of matching lines, the
  count of symbols that hold one, and the up to 12 symbols that come after
  the focus (`maxAnchorLines`), each with its first matching line. The CLI
  prints the same.
- A number that is part of a longer number is another number: a text that
  begins or ends with a digit does not match where a digit stands next to it.
- A text that more than 12 symbols hold (`maxAnchorHolders`) is a common word
  and not a place. The trace then starts only from the symbols that are named
  after it. Where none is, the trace stays a miss and still carries the
  listing of the first lines.
- Such a trace has no members and no mentions, and it is not followed past
  its depth. `ambiguous` is false: the focus was never one name that several
  symbols carry.
- A name wins. Text is searched only when the query resolves to no symbol.
  A query with a `#` is an id and is not searched, nor is a text of more than
  200 characters or of more than one line, nor any text in a repository with
  more indexed files than a search for mentions may read (`maxMentionFiles`,
  20,000). `maxAnchors: 0` turns the search off, and the MCP tool sets it.
- A search reports `totalGroups`, the symbols that hold a hit whether their
  group is returned or not, and takes a function that may refuse a match. The
  trace uses both.

Nothing is stored. The search runs at query time on the indexed source, as
the search for mentions of ADR 0038 does.

The instructions of the MCP server, the description of its trace tool, its
results, and its tool list are those of release 0.13.1.

## Alternatives considered

- Leaving the value to a search in the CLI and the library too. A person who
  holds a number gets the handler, the sender, and their callers from one
  command.
- Offering it over MCP. That was built and tested; see Consequences.
- Keeping it in the MCP tool without naming it in the instructions. An agent
  that is not told does not give a trace a text: of 400 traces in 42 recorded
  sessions 10 missed, nine with a guessed name of a symbol and one with the
  name of a message. It would rarely run, and what it would do to a session
  was not measured.
- A tool of its own. The host that was measured shows its model no tool
  description before the first call and 247 characters of instructions; one
  more tool to choose from has to be explained in the same room.
- An input that says "this is a text". The caller would have to know which of
  the two it holds. A query that named no symbol was a miss before, so
  nothing that had an answer changes.
- Starting from every symbol that holds the text. In the replay such a trace
  was 13,688 characters, three times what a search returns, and the words
  that many symbols hold were the ones that led nowhere.
- Refusing a text that many symbols hold. A handler that is named after a
  number is the place to start however many notes repeat the number.
- The order of a search, by hits. The name of a symbol and whether it can be
  called say more about where a chain starts than how often a line repeats.
- A regular expression. Whoever writes one wants the lines, and a pattern has
  no symbol that is named after it.
- Following the chain past the depth. ADR 0039 found that it saves no request
  over MCP.

## Consequences

The agent test of ADR 0041 was repeated with a build that had the search in
the MCP tool: the same questions, model, effort, and tools, six sessions that
trace first in each run. In that build the instructions read "Use trace on a
name, a number, or a label for callers, callees, and source; ask finds by
meaning.", the description of the tool said how such a query is answered, and
the result named the listing `fromText`. One small session confirmed
beforehand that the model could restate the sentence.

The rule of the test says to search first when the question gives only a
description or a protocol number. One run kept it. The other run changed that
clause: with a function name, a protocol number, or a text of the interface,
give it to a trace as the query.

| Six sessions that trace first | Release 0.13.1 | The search in the tool, the rule as it was | The search in the tool, the rule says to trace a number or a text |
| --- | --- | --- | --- |
| Requests a session | 8.0 | 8.5 | 9.3 |
| Requests of each session | 8, 8, 8, 6, 10, 8 | 7, 10, 8, 10, 9, 7 | 8, 10, 9, 11, 9, 9 |
| Tokens a session | 228,716 | 238,442 | 276,524 |
| Calls | 88 | 88 | 97 |
| Traces | 58 | 62 | 75 |
| Traces that started from a text | 0 | 0 | 7 |
| Traces of a text that listed lines and did not start | 0 | 0 | 4 |
| Requests before the first trace | 2.5 | 2.7 | 1.5 |
| Requests after the last trace, the answer among them | 1.2 | 1.2 | 1.5 |
| Seconds a session | 45.8 | 44.8 | 48.7 |
| Identifiers named, of the reference facts | 99% | 99% | 97% |
| Facts with every identifier and file | 23 of 24 | 23 of 24 | 22 of 24 |

- Under the rule as it was, no session gave a trace a text. The rule says to
  search first, and the sentence in the instructions did not change what a
  rule in the task says. The two runs differ as two runs of one behavior do.
- Told to, the sessions traced a text, and their first trace came 1.2
  requests sooner. They did not end sooner. On the question about a protocol
  number, the trace of the number returned the handler and the side that
  waits for it, and the sessions then still searched for how a handler is
  bound to its number: that is in neither of them. They made 10 and 11
  requests where the sessions that searched first made 10 and 10.
- A trace that started from a text was 7,245 characters, one from a name
  4,233. The sessions also gave a trace command values and a whole message
  text later on. Four of the eleven traces of a text were listings: the word
  on a button, which many symbols hold, and a command value.
- A session cost 16% more tokens than with the rule as it was, and 21% more
  than on release 0.13.1, for the same answers by the mechanical check.
- Six sessions are few, and two runs of one build differed by 11% in tokens
  in ADR 0039. The replay promised one request on one question of three.
  This test cannot show a saving that small. It shows that there is no large
  one and that the answers get longer.
- The MCP tool therefore keeps a query that names no symbol a miss, as ADR
  0039 kept it from following a chain. An agent sees what it saw on release
  0.13.1.
- `strellis trace <text>` and `traceProjectStructure` start from the symbols
  that hold the text. `--json` and the library result carry `anchor`, which
  is null for a name, and a search result carries `totalGroups`.
- The focus of such a trace is text. Nothing says that the text means the
  same thing in each symbol that holds it, and the result says where the
  focus came from for that reason.
- What an agent without a rule in its task does with these instructions, and
  what other hosts do, was not measured.
