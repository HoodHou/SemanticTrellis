# ADR 0041: The instructions fit what a host shows and say how to ask

- Status: Accepted
- Date: 2026-12-08

## Context

ADR 0038, ADR 0039, and ADR 0040 found that a session costs the agent host
that was measured about as much as the requests it makes: some 25,400 tokens
a request that no result changes, and 0.12 tokens for a character of a result
it carries along. Three changes to what a trace returns did not lower the
number of requests.

A change to the rule text that the test gives the agent did. The rule of the
sessions that trace first says in which order to search. One sentence was
added to it: put every query that can be sent into one script each round, do
not send one call a round, and answer once the evidence is enough. Six
sessions on release 0.13.0, the same questions, model, effort, and tools as
in ADR 0040:

| Six sessions | Requests a session | Tokens a session |
| --- | --- | --- |
| Trace first, the rule as it was | 9.8 | 272,561 |
| Trace first, the rule with the sentence | 7.3 | 218,088 |
| Search only, the rule as it was, two runs | 7.8 and 8.7 | 227,554 and 251,578 |
| Search only, the rule with the sentence | 6.5 | 193,100 |

A mechanical check of the answers against the reference facts found the same
in every row: 97 to 100% of the identifiers named, every file cited, 22 to 24
of 24 facts complete.

That rule text belongs to whoever configures the agent. What the product owns
is the instructions of its server and the descriptions of its tools. ADR 0034
put a sentence about reading into both. Whether a host shows its model either
of them had not been established.

It was established for this host with a server made for the purpose.

- A fact written only in the instructions of the server was known to the
  model before it called a tool. A fact written only in the description of
  the tool was not.
- Instructions of 1,233 characters that count upward were known up to
  character 247, and the model saw three dots behind it. The host shows its
  model 250 characters of a server's instructions, the last three of them
  dots.
- The host first asks `server/discover`, is told that the method is not
  found, and then sends `initialize`, whose answer carries the instructions.

The instructions were 211 characters in query mode and were shown whole. In
full mode they were 544: the sentence about reading stood first, and what the
model saw ended in "Use review_context after sync. Never apply a p". The
approval rule had been behind the cut since ADR 0034, release 0.12.4. Most of
the projection rule always was.

The sentence about asking was first appended, which made the instructions of
query mode 449 characters. The model saw them end in "Send together every
call you can al". Six sessions with that build made 10.0 requests and cost
296,363 tokens a session, no fewer than before. They put 2.3 calls into a
request that calls a tool, where they had put 1.7, and made 110 calls where
they had made 78: the fragment made the agent put more calls into a request,
and it made as many requests.

## Decision

What an agent must read stands in the first 247 characters of the
instructions, in both modes. A test holds the limit.

The instructions say how to ask, in two sentences: "Send together every call
you can already write, not one at a time." and "Answer once the returned
source is enough."

Query mode, 242 characters:

> One fixed repository, read-only. Use trace for a named symbol's callers,
> callees, and source, ask to find by meaning, grep for text. Send together
> every call you can already write, not one at a time. Answer once the
> returned source is enough.

Full mode puts the approval rule first, then the same sentences. Its first
247 characters end with the sentence about sending calls together. The
sentence about answering, the sentence about `review_context`, and the
projection rule follow, as before, for a host that shows more.

The sentence about reading names the three tools in 99 characters where it
took 178. It still says which question a trace answers.

The documentation gives the sentence as a rule for the rule file of a host,
because a rule that the agent is given with its task did more than the
instructions do.

No tool, result, or storage format changes.

## Alternatives considered

- The description of the trace tool. The host that was measured does not show
  a description before the first call, and the first requests of a session
  are the single searches this is about.
- Appending the sentences. That was the first attempt; a host that cuts shows
  a fragment or nothing.
- A hint inside each result. It would be carried along with every later
  request, and it arrives after the first rounds. It was not tried.
- Documenting the rule and leaving the instructions alone. An agent that is
  configured with the server and nothing else would keep asking one call at
  a time.
- Naming a script, a message, or a turn. Hosts differ in how several calls
  are sent at once; "together" holds for all of them.
- Answering `server/discover`. The host falls back to `initialize` and reads
  the instructions from there.
- Keeping the projection rule inside the limit in full mode. It is 254
  characters by itself. The server enforces the validate-token-register
  workflow whatever a model was shown.

## Consequences

Six sessions that trace first with this build, the rule as it was, without
the sentence in it. One small session confirmed beforehand that the model
could restate both sentences.

| Six sessions that trace first | 0.13.0 | Sentence behind the cut | This build | Sentence in the rule |
| --- | --- | --- | --- | --- |
| Requests a session | 9.8 | 10.0 | 8.0 | 7.3 |
| Requests of each session | 11, 11, 9, 12, 8, 8 | 9, 14, 8, 10, 9, 10 | 8, 8, 8, 6, 10, 8 | 7, 7, 7, 10, 7, 6 |
| Tokens a session | 272,561 | 296,363 | 228,716 | 218,088 |
| Calls | 78 | 110 | 88 | 131 |
| Calls in a request that calls a tool | 1.7 | 2.3 | 2.4 | 4.1 |
| Requests before the first trace | 3.0 | 2.7 | 2.5 | 2.0 |
| Requests after the last trace, the answer among them | 3.3 | 1.8 | 1.2 | 1.0 |
| Seconds a session | 45.8 | 54.7 | 45.8 | 48.8 |
| Identifiers named, of the reference facts | 97% | 97% | 99% | 99% |
| Facts with every identifier and file | 22 of 24 | 22 of 24 | 23 of 24 | 23 of 24 |

- A session that traces first makes 1.8 requests fewer and costs 16% fewer
  tokens, with the same answers by the mechanical check. It now costs what a
  session that only searches cost under the same rule, 227,554 and 251,578
  tokens in two runs.
- Six sessions are few. Two runs of one build differed by 11% in tokens in
  ADR 0039, and the build with the sentence behind the cut came out 9% above
  release 0.13.0. The twelve sessions that were not shown the whole sentence
  made 9.9 requests with a spread of 1.8; these six made 8.0 with a spread of
  1.3.
- The same sentence in the rule did more: 7.3 requests. It says "one script"
  and "each round" in the language of the task. The instructions cannot name
  the host's way of sending calls.
- Sessions that only search gain from the sentence as well, 15% in the rule
  experiment, and they are not shown these instructions. With the sentence in
  the rule of both, tracing first cost 218,088 tokens and searching 193,100.
  The instructions close the difference that the rule as it was left open,
  not that one.
- The agent stops sooner more than it starts faster. The requests after the
  last trace fell from 3.3 a session to 1.2, and one of those is the answer.
  The requests before the first trace fell from 3.0 to 2.5: they are single
  searches for a name to start from, and the sentence in the rule brought
  them to 2.0.
- The question about a protocol number, whose handlers are registered through
  tables, made 8 and 6 requests where it had made 11 and 12.
- In full mode a host that cuts now shows the approval rule whole, where it
  showed its first three words. The projection rule is behind the cut on that
  host, as it was.
- The instructions are 242 characters in query mode, where they were 211, and
  575 in full mode, where they were 544.
- The limit is that of one host in one version. A host that shows less would
  cut the last sentences first. What other hosts show was not measured.
