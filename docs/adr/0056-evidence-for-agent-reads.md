# ADR 0056: Keep entry points and constant values in an agent's first reads

- Status: Accepted
- Date: 2026-12-14

## Context

In the paired experiment in ADR 0055 the grouped build made 77 tool calls
instead of 143. Grouping had a smaller effect on the number of times an
agent waited for a result. The CLI log recorded 52 runs of overlapping
calls instead of 47. Two calls are in the same run if their active intervals
overlap or they both overlap the same run. Those counts are a proxy for
serialization. The original log did not record individual model requests.

The grouped build used 40,156 fewer uncached input tokens, 121,600 more
cached input tokens and 1,121 more output tokens. The net increase was
82,565 tokens. Searching for one protocol number accounted for much of
the increase. Highly referenced code containing comments displaced the
actual handler from a small result. Other traces returned the test of a
constant without the line that assigned its value.

## Decision

- Rank entries before selecting the bounded set of groups. For an agent's
  literal search, a callable with the requested name takes priority.
  For a numeric identifier of two to 32 digits, prefer handlers with that
  digit sequence between digit boundaries, then calls and named assignments.
  Hits inside longer numbers still count. Preserve the usual ranking inside
  each priority, the separation of production and tests and all filters.
- An opening file comment and a second matching symbol in the file can
  identify the module that describes a feature. One matching header can
  include a sample of up to 24 callable names and their declaration lines.
  The sample uses at most 720 characters left after the actual hits.
- Limit an agent grep by default to six hits per group, 6,000 characters
  of hits and 8,000 of optional source. The original explicit overrides
  and counts of omitted matches remain available. A user asking for every
  match can raise the budgets or restrict the file prefix.
- In verified files up to 12,000 lines long, look for simple assignments
  of numbers to upper-case names or explicit constants. Return the lines
  and their numbers. Omit repeated names and long or incomplete assignments.
  Also check up to 12 leading directives for local feature definitions
  used by a shown branch. Together these hints use at most 480 characters
  and at most a tenth of the requested source budget. In a grouped lookup
  the focus excerpts have first claim on the budget.
- For a numeric handler name, consider a registration only if a call in
  its owner passes that number and the resolved implementation constructs
  the corresponding name prefix. Return the exact lines separately in
  `dispatchCandidate`, with up to three quoted methods from the target's owner
  whose names contain the stem. Use only space left after the trace, up
  to 1,200 characters. No trace without bodies can return these snippets.
- When some methods in a group have callers and another has no resolved
  incoming reference, look for receiver calls to one uncommon name.
  Search only when the term occurs in two to 24 indexed files. Return
  up to three text matches and skip results with more than 12 matching
  lines. An indirect call is a clue for the reader to verify.
- Apply the same defaults to MCP and the CLI agent mode. Tell the agent
  to send independent calls together, start with the defaults, and follow
  only the part of the requested path still missing.

## Consequences

A matching assignment can be in another lexical scope. It is a line of
source for the reader to check. It supplies no reference edge or assertion
about a runtime value. Assignment lines can take space from later neighbor
excerpts. A short grep can list fewer repeated hits than the previous
default. File headings and numeric names are optional clues, and a
consumer must still handle a result that contains neither.

All hints come from a query's existing symbol outlines and verified source.
There is no new storage, global cache, session history or index migration.
An ordinary CLI read or library call keeps its previous defaults.

## Verification

Compare complete sessions with the same corpus, questions, scoring points,
model, reasoning effort and tool routing. Count input including cache hits
plus output. Include cold process starts and retries in elapsed time.
Use individual response counters that sum to each CLI session's totals.
Overlapping MCP, tool wrapper and model intervals cannot be added together.
Report the source evidence and the end-to-end measurements separately.

### First controlled comparison

The first compact build used a 12,000-character grep hit budget, upper-case
numeric assignments, and no dispatch or conditional compilation clues.

Four routes used the same snapshot of 4,279 Lua and C# files and the
three questions in ADR 0055. Codex CLI 0.173.0 ran each question three
times per route with GPT-6.2-Sol at low effort. Each run started a fresh
client. The indexed routes shared the on-disk index and the same instruction
to trace known symbols. Each model response was metered independently and
the counters matched the CLI totals for all 36 sessions.

| Route, nine sessions | Facts | Calls | Model requests | Seconds | Total tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ordinary search and reads | 36/36 | 164 | 61 | 406.6 | 1,734,191 |
| 0.18.0 | 36/36 | 134 | 62 | 389.2 | 1,716,325 |
| Grouped trace from ADR 0055 | 36/36 | 85 | 71 | 419.7 | 1,955,511 |
| Compact reads described above | 36/36 | 63 | 63 | 362.3 | 1,748,750 |

The compact build saved both time and tokens in five of the nine pairs
against the grouped build. Model request windows accounted for 319.5 of
362.3 seconds. Tool execution outside those windows accounted for 1.2
seconds. In comparison with ordinary search it made 101 fewer tool calls
and two more model requests. Total tokens were 0.8% higher. These are
measurements of one model, host and question set.

### Independent comparison with the extended evidence

The second comparison used fresh sessions and the same prompts, index
and scoring points. It rotated the order of five routes. The additional
build tightened the grep hit budget to 6,000 characters and added the
dispatch, constant, receiver and build flag evidence above. To adopt it
we required all 36 facts and lower total time and tokens than the compact
build in the same comparison.

| Route, nine sessions | Facts | Calls | Model requests | Seconds | Total tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ordinary search and reads | 36/36 | 167 | 62 | 397.6 | 1,764,497 |
| 0.18.0 | 36/36 | 131 | 61 | 391.3 | 1,696,246 |
| Grouped trace from ADR 0055 | 36/36 | 74 | 62 | 378.6 | 1,756,311 |
| First compact build | 36/36 | 61 | 59 | 360.0 | 1,621,588 |
| Extended evidence | 36/36 | 55 | 54 | 335.7 | 1,432,537 |

The extended build met all three criteria. Against the grouped build,
all nine pairs improved on time and total tokens. The 323,774-token
reduction included 299,008 cached input tokens. The window for model
requests before the final answer shrank from 188.5 to 146.3 seconds.
Tool execution outside all request windows shrank from 2.7 to 1.0 seconds.

Against ordinary search, both totals fell in each round of three
questions, but only five of nine individual pairs improved on both.
One question needed 22 model requests across three runs against 18 with
ordinary search, adding 96,433 tokens. Results varied across stages even
for unchanged builds. The questions informed the design, so these runs
measure regression on a fixed workload and do not establish a general
speedup or the separate effect of each hint.

### How much of the saving depends on tool choice?

A separate 18 sessions required at least one indexed read and otherwise
left tool choice to the agent. The same three questions ran three times
per build. Both scored 36 of 36 facts. The grouped build made no trace
call and took 438.1 seconds and 2,103,470 tokens. The extended build
traced once and took 419.1 seconds and 2,045,162 tokens. This smaller
difference cannot be attributed to trace behavior alone.

With the existing index, the extended build took a median 539 ms to
start a new stdio server, connect and answer the first query. A repeat
in the same process took 21 ms. Six representative queries each served
as the first request twice per build. The two builds took 21.1 and 22.0
ms respectively on subsequent mixed queries. The main saving in guided
sessions was fewer model round trips.

On three new copies of that snapshot, initialization and first index
creation together took a median 35.77 seconds. A second structure check
reused all 4,273 supported files and took a median 0.14 seconds. Given
the observed saving of 6.87 seconds per guided question against ordinary
search, six questions of the same mix would offset the initial build.
This estimate assumes an unchanged repository. It excludes time spent
editing the project and does not predict reindexing cost after changes.
