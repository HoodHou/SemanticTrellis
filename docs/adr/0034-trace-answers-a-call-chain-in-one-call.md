# ADR 0034: Let a trace answer a call chain in one call

- Status: Accepted
- Date: 2026-12-01

## Context

A coding agent was given this server next to an ordinary text search and a
file reader, on a private repository of 4,279 source files, and asked three
questions that each follow a call chain. In 24 sessions it called the server
once per session, the least its instructions allowed, with a search it could
have run as text, and then read the files itself: 18.0 tool calls a session
against 18.7 without the server. It never called `trace`. Time and tokens were
no lower with the server.

A session there was about 45 seconds and 18 tool calls. Each call is a round
trip in which the host sends the whole conversation again, about 11,000 tokens.
An index query takes 0.15 to 0.3 seconds. Making queries faster cannot change
that result; an answer that replaces several calls can.

`trace` already held most of such an answer. Measured with the same build on
the same index, one trace of the name a chain crosses a language boundary with
returned source covering 51 of 92 and 42 of 57 of the reference lines of two
of the questions in 3,600 characters, about one and a half file reads. Three
things kept it from being that answer.

- It did not return source unless asked, and by default it followed callers
  only.
- With `both` it walked back from a callee to that callee's other callers. One
  helper that 169 functions call made a trace of depth 2 return 176 symbols
  in 78,803 characters, and the source budget was then spread so thin that
  the same trace covered 29 of the 92 lines.
- Source was given in the order of symbol ids, which is the order of paths.
  With a budget smaller than the trace, the focus could be left out.

Nothing told an agent when to use it: the instructions said "grep or trace for
an exact lookup".

## Decision

- A trace follows callers upward and callees downward from its focus. A symbol
  reached downward is not asked for its other callers, and one reached upward
  is not asked for what else it references. `incoming` and `outgoing` are
  unchanged; `both` is the two of them together.
- An edge carries the line of its reference. The index already stores it.
- The source of a trace is given in reading order: the focus, then one level
  at a time; within a level callers and callees take turns; symbols that use
  their neighbor come before those that only import it, and production paths
  before test paths. A symbol that is connected by imports alone gets no
  source.
- A caller can be given a share of lines. A caller longer than its share is
  shown around the line of its reference to the symbol it reaches.
- A caller of the use case can ask for the nearest symbols only. The result
  keeps the first symbols in reading order and the edges between them, and
  says how many symbols it left out. The focus is always kept.
- Over MCP a trace returns source unless told otherwise, follows both
  directions, and lists at most 30 symbols. The source budget is 8,000
  characters, a focus symbol gets up to 120 lines, and any other symbol up to
  30. Every one of these is an input or follows from one.
- The description of the tool and the instructions of the server say which
  question a trace answers.
- The CLI and the library keep their defaults: callers only, no source unless
  asked, whole symbols, every symbol. Source they are asked for comes in
  reading order.

## Alternatives considered

- Leaving the walk as it was and capping the result. The cap would have kept
  an arbitrary part of what a shared helper pulls in.
- Skipping symbols with many callers during the walk. Whether a symbol is a
  helper depends on the question; asked for the helper itself, every caller is
  the answer. Following one direction per side needs no such judgment.
- Centering a caller on the first line that contains the name of the symbol
  it reaches. That is the import line when a file calls at module level, and a
  comment when one mentions the name first.
- Returning whole symbols over MCP. One long caller would use the budget that
  the focus and the other callers need.
- Making the same defaults the CLI's. A person at a terminal asks for one
  thing at a time and reads the edge list first.
- A new tool for call chains. It would be a second way to ask the same
  question, and one more tool for an agent to choose between.

## Consequences

Measured on a copy of the repository above: the text of one MCP result, and
how many lines of the reference answer its source covers.

| One trace call | Before | After |
| --- | --- | --- |
| A bridge method, only the name given | 1,066 characters, 0 of 92 lines | 4,908 characters, 51 of 92 lines |
| The same, both directions, depth 2, with source | 176 symbols, 78,803 characters, 29 of 92 lines | 6 symbols, 6,122 characters, 51 of 92 lines |
| A second bridge method, only the name given | 1,132 characters, 0 of 57 lines | 5,721 characters, 42 of 57 lines |
| A helper with 167 callers, only the name given | 49,757 characters, no source | 19,998 characters, source of 19 symbols |

- A result is about 20,000 characters at most with the defaults. An agent that
  wants every caller of a widely used symbol asks for a larger `limit`.
- A trace of depth 2 or more with `both` returns fewer symbols than before. A
  caller that relied on the sideways walk asks for the helper itself.
- An edge in the CLI and library results has one more field, `line`.
- What an agent is sent for the tool list grows by 184 characters, and the
  instructions by about 120.
- Whether an agent calls `trace` first because of this was not measured. That
  needs sessions of a real agent.
- Two limits of the chain remain. An edge from one language into another
  exists only when both sides use the same name, and a call through a local
  variable is not resolved for every language. Where a chain goes through a
  protocol number or a command value, no call graph follows it; a text search
  for the value does.
