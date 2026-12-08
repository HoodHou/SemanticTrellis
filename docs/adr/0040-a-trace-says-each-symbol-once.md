# ADR 0040: A trace says each symbol once

- Status: Accepted
- Date: 2026-12-08

## Context

ADR 0038 and ADR 0039 each answered a follow-up before the agent made it, and
neither lowered the number of requests in a session. What is left to lower is
what a request carries. The agent host that was measured sends every tool
result again with each later request.

What a character of a result costs there is known only within bounds. The
input of a session beyond the fixed part of its requests, divided by the
characters it carried, gives 0.26 to 0.41 tokens, the figure ADR 0038 used.
That is too high: it counts the prompt and the agent's own text as results. A
fit over the 30 sessions recorded so far, with a constant for each request,
gives 0.12 tokens a character and 5,800 to 6,200 tokens a request beyond the
19,465 that ADR 0038 found fixed. Text of this kind is about 0.3 tokens a
character when all of it reaches a model.

ADR 0029 made a trace `symbols`, `edges`, and `sourceContexts`. A symbol id
is `<path>#<kind>:<qualified name>`, and the trace wrote it in each of the
three: where the symbol is listed, at each end of each of its edges, and at
its source. ADR 0039 found a followed chain of 25 short functions to be
22,571 characters of which 8,402 were source.

The 39 traces of the six sessions that traced first on release 0.12.8, on
the private repository of ADR 0034, were taken apart. They list 193 symbols
and 159 references between them, in 228,337 characters.

| Part | Characters | Share |
| --- | --- | --- |
| Source text | 108,668 | 47.6% |
| Ids | 73,852 | 32.3% |
| Signatures | 9,980 | 4.4% |
| Lines of text that name the focus, ADR 0038 | 7,014 | 3.1% |
| Keys, line numbers, and punctuation | 28,823 | 12.6% |

An id is 100 characters on average, most of them its path. Of the 73,852
characters of ids, 19,313 are in `symbols`, 19,313 in `sourceContexts`,
31,203 in `edges`, and 4,023 in `focus`. Outside its source and those lines
of text, a symbol cost 583 characters.

Two more things were said twice. Every one of the 193 symbols came with
source. In 186 of them the source starts at the declaration and so shows the
signature that is also given beside it. In 170 the source is the whole
symbol, and its two line numbers are those of the symbol.

The recorded answers were written again in other forms:

| Form | Characters | Of the recorded |
| --- | --- | --- |
| As recorded | 228,337 | 100% |
| Source inside its symbol; edges as they are | 207,704 | 91.0% |
| Each symbol once, what references it named by id | 190,765 | 83.5% |
| The same, named by qualified name | 180,164 | 78.9% |
| And no signature beside a source that shows it | 167,964 | 73.6% |
| And no lines of a source that is the whole symbol | 163,284 | 71.5% |
| And the symbols grouped under the path of their file | 162,574 | 71.2% |

No two symbols of one of the 39 traces carried the same qualified name.

## Decision

Over MCP a trace says each symbol once. `symbols` is a list in reading order,
the focus first and then level by level, and an entry holds everything the
trace says about its symbol:

- `id` and `lines`, as before.
- `focus`, set on the symbols the query named. The list `focus` is gone.
- `source`, the text that `sourceContexts` held. Inside it, `lines` is given
  only when the text is not the whole symbol, and `truncated` only when the
  text was cut. The list `sourceContexts` is gone.
- `signature`, only where the source does not show it: a symbol without
  source, a caller shown around the line of its call, and a source that was
  cut inside the declaration.
- `referencedBy`, the listed symbols that reference this one, by the kind of
  reference and once each: `{"call":["Session.Submit"]}`. The list `edges` is
  gone.

A symbol in `referencedBy` is named by its qualified name. That is the end of
its id, it tells the entry it means, and a trace accepts it as a query. Where
two listed symbols carry the same qualified name, both are named by their
id, and a file is always named by its id. So an id is written where its
symbol is listed and nowhere else, unless a name would not tell two symbols
apart.

The lines of text that name a focus, the members of a class or table, and
the suggestions for a name that was not found are as before. The CLI and the
library return the complete result, as before. No storage format changes.

## Alternatives considered

- Naming a symbol by its position in the list or by a short handle. ADR 0029
  left this out because an agent has to count or look up to read it, and a
  handle is not a query. A qualified name is both readable and a query.
- Grouping the symbols under the path of their file, as a file outline does.
  It saved 0.3% more on the recorded traces, because the symbols of a chain
  are mostly in different files, and it gives up the reading order.
- Naming what references a symbol by id. It keeps one rule and costs 4.6% of
  the recorded characters more than the name.
- Listing what a symbol calls instead of what references it. Each reference
  is one entry either way. The calls of a symbol can be read in its source;
  its callers cannot, so they are what is put beside it.
- One field `callers` for calls, invocations, and constructions. It reads
  well and loses the kind, and an import or an inheritance is not a call.
- Leaving out `focus`, since the focus comes first. A name that several
  symbols carry has several, and a reader would have to know how many.
- A shorter id, with a path that leaves out what all paths share. The id is
  a query and names a file to open; a shortened one is neither.
- The same change for `ask` and `file_symbols`, which also give source beside
  a list of symbols. Traces were 74% of the result characters of the sessions
  that trace first. It is left for a record of its own.

## Consequences

The 39 recorded traces were asked again from this build, with the arguments
the agent gave, and compared with the recorded answers.

| | Before | After |
| --- | --- | --- |
| Answers that say the same symbols, references, and source | | 39 of 39 |
| Characters of the 39 answers | 228,337 | 162,119 |
| Characters outside source and lines of text, a symbol | 583 | 240 |
| Characters sent in later requests, a session | 156,500 | 109,205 |
| References named by qualified name | | 159 of 159 |
| Signatures still given | 193 | 7 |
| Sources that give their lines | 193 | 23 |

- A trace is 29.0% smaller, and what a session sends again because of its
  traces 30.2% smaller: 47,295 characters a session. At 0.12 to 0.3 tokens a
  character that is 5,700 to 14,000 tokens of the 274,507 a session cost, 2
  to 5%, and the fit says the lower end. Most of what a session costs on that
  host is the fixed part of each request, which this does not touch.
- The output schema of the trace tool changed: `focus`, `edges`, and
  `sourceContexts` are gone, and `symbols` is in reading order instead of the
  order of ids. A client that reads `structuredContent` by the old field
  names has to follow. Version 0.13.0 marks the change.
- A trace in which two listed symbols share a qualified name names those two
  by id wherever they reference something. Nothing is lost; that trace saves
  less.
- The description of the trace tool is 15 characters longer. The tool list
  is 4,470 characters in query mode, where it was 4,455, and 71,892 in full
  mode, where it was 72,090, because the output schema is shorter.
- The saving is smaller than what two runs of the agent test differ by, 11%
  in ADR 0039, so an agent run cannot show it; it is measured on the recorded
  answers. An agent run was made to see that an agent reads the new form:
  six sessions that trace first, the same questions, model, effort, prompt,
  and tools as on release 0.12.8.

| Six sessions that trace first | 0.12.8 | This build |
| --- | --- | --- |
| Requests a session | 9.8 | 9.8 |
| Tokens a session | 274,507 | 272,561 |
| Input tokens of a request | 27,771 | 27,579 |
| Seconds a session | 48.7 | 45.8 |
| Traces | 39 | 31 |
| Queries written as a name, and found | 39 of 39 | 31 of 31 |
| Characters of the traces | 228,337 | 155,895 |
| The same traces in the form before | | 213,265 |

- The agent made as many requests, wrote every query as a name, and missed
  none. Its 31 traces are 26.9% smaller than the same 31 in the form before.
  The tokens of a session are inside what two runs differ by.
- Four traces started from a symbol that an earlier trace of the session had
  returned whole; the run on 0.12.8 had one. Each started at a symbol near
  the end of the earlier answer and asked for two or three levels below it,
  the step along a chain that ADR 0039 describes: 29 of the 38 symbols the
  four listed were new.
