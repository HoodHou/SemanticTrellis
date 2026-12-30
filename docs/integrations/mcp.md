# MCP integration

SemanticTrellis exposes one curated repository through a local stdio Model
Context Protocol server.

## Build

```bash
npm install
npm run build
```

Start the server manually:

```bash
node dist/mcp/stdio.js /absolute/path/to/repository
```

The process waits for an MCP host on standard input. Standard output is reserved
for protocol messages; diagnostics are written to standard error.

The server instructions say which read tool answers which question and how to
ask: send together every call that can already be written, and answer once the
returned source is enough. In full mode the approval rule stands first and the
projection rule last; see [Artifact projections](../artifact-projections.md).
What an agent must read stands in the first 247 characters, because a host may
show its model no more; see [Rules for the agent](#rules-for-the-agent).

Structural tools read TypeScript, JavaScript, C#, Python, Lua, and Erlang
source, Protocol Buffers definitions, and CSV tables through the same
fixed-repository index; see [What is indexed](#what-is-indexed). Dynamic calls
of Python, Lua, and Erlang are exposed as conservative `invoke` edges.

## Tools

| Tool | Effect |
|---|---|
| `semantic_trellis_bootstrap_preview` | Preview the source disclosure set without source content |
| `semantic_trellis_bootstrap_start` | Freeze or resume the approved full AI review |
| `semantic_trellis_bootstrap_status` | Read chunk/file coverage and reuse metrics |
| `semantic_trellis_bootstrap_next_batch` | Read the next frozen source chunks |
| `semantic_trellis_bootstrap_submit_chunk_summaries` | Checkpoint Agent chunk summaries |
| `semantic_trellis_bootstrap_next_rollups` | Read completed chunk summaries plus structural evidence |
| `semantic_trellis_bootstrap_submit_file_summaries` | Checkpoint Agent file-level rollups |
| `semantic_trellis_bootstrap_context` | Page complete file summaries for curation |
| `semantic_trellis_bootstrap_complete` | Complete only after clean graph application |
| `semantic_trellis_unsupported_list` | Page every Git-visible artifact outside the eligible-text policy |
| `semantic_trellis_projection_status` | Read current, stale, invalid, unprojected, and orphaned projection state |
| `semantic_trellis_projection_validate` | Validate and normalize a source-bound projection without writing |
| `semantic_trellis_projection_register` | Register the exact validated projection without modifying its source |
| `semantic_trellis_status` | Read project, graph, file, and review counts |
| `semantic_trellis_graph` | Read the complete graph or a directional neighborhood |
| `semantic_trellis_search` | Search curated nodes and source provenance |
| `semantic_trellis_review_queue` | Read pending semantic review work |
| `semantic_trellis_review_context` | Read structural deltas, a safe candidate patch, and a draft patch |
| `semantic_trellis_audit` | Read integrity, provenance, and coverage findings |
| `semantic_trellis_sync` | Update disposable snapshot state and review queue |
| `semantic_trellis_structure` | Incrementally refresh symbols, references, and edges |
| `semantic_trellis_grep` | Search source with stale repair, columns, fair grouping, and optional bounded context/body, reading only the files that can match |
| `semantic_trellis_file_symbols` | Read the extracted symbols of one file, functions and types before fields, within a budget, and optionally bounded bodies |
| `semantic_trellis_trace` | Follow callers upward and callees downward from one symbol, with bounded source and miss suggestions; the line of each reference, the members a call goes through, the members of a class, and for a symbol without callers the lines that mention it and how its owner is used |
| `semantic_trellis_symbol_search` | Rank symbols by natural-language terms, signatures, graph importance, and curated provenance |
| `semantic_trellis_ask` | Return a ranked top-4 with query-aware eight-line cruxes; full bodies are opt-in |
| `semantic_trellis_query_config` | Find rows of configuration tables by table, row id, or text, with the fields of each table, the tables it refers to, and the code that reads it |
| `semantic_trellis_bridges` | List references that cross a layer: xLua hotfixes, protocols sent and handled, and tables read |
| `semantic_trellis_impact` | Say how much review a change to some files needs, and why |
| `semantic_trellis_validate_patch` | Validate a patch without writing |
| `semantic_trellis_apply_patch` | Apply the exact validated patch to the canonical graph |

## Query mode

```bash
node dist/mcp/stdio.js /absolute/path/to/repository --mode query
```

Query mode is for an agent that reads a repository and never curates it. The
server then registers nine tools: `semantic_trellis_ask`,
`semantic_trellis_trace`, `semantic_trellis_grep`,
`semantic_trellis_file_symbols`, `semantic_trellis_symbol_search`,
`semantic_trellis_graph`, `semantic_trellis_query_config`,
`semantic_trellis_bridges`, and `semantic_trellis_impact`. None of them
changes the graph or the source. They declare no output schema
and return each result once, as the one-line JSON text that the full server
sends next to its structured copy. Inputs, descriptions, and results are
otherwise those of the full server.

The mode can also be set with the environment variable
`SEMANTIC_TRELLIS_MCP_MODE=query`; the option wins when both are given. Without
either the server runs in full mode, as before. Bootstrap, sync, review, and
curation need full mode. See
[ADR 0032](../adr/0032-query-mode-for-agents-that-only-read.md).

| What an agent is sent | Full mode | Query mode |
|---|---|---|
| Tools | 31 | 9 |
| Tool list, characters | 91,786 | 6,721 |
| Of which names, descriptions, and input schemas | 19,544 | 5,687 |
| A result | text and structured content | text |

## Servers that do not refresh

```bash
node dist/mcp/stdio.js /absolute/path/to/repository --mode query --no-refresh
```

A server repairs a stale index before each read. A host that keeps several
servers over one repository, or that refreshes the index itself, can start
them with `--no-refresh`, or with `SEMANTIC_TRELLIS_NO_REFRESH=1` in the
environment. Reads then answer from the index as it is stored. They check no
file, repair nothing, and start no watch; only a missing index is built, by
the first read. `strellis structure` brings the index up to date. The reads
of the CLI take the same option.

What such a read makes of a repository that changed since the index was built:

| Read | A file that changed or was deleted |
|---|---|
| Trace, outline, ask, symbol search | Its symbols and references are those of the last build. Its text is left out, and `staleFiles` names it when the answer needed that text: as source, for the lines that name a symbol, or for the words of a question in Chinese, Japanese, or Korean |
| Grep | Is searched as it is now and named in `staleFiles`. A word that is new in it can be missed |
| Configuration tables, bridges | Is answered for as it was, and is not named |
| Impact | Is named in `staleChangedFiles`, and the tier is at least `verify` |

Open a file that `staleFiles` names to see what it holds now, and look for a
symbol there by its name: except in a grep, the lines in the answer are those
of the last build. At most 20 files are listed, those the answer shows
something of first, and `omittedStaleFiles` counts the others. A changed file
whose text the answer did not need is not named. A server whose index cannot
be written, as in a read-only sandbox, answers in the same way, and so does
any read when a file changes while it runs.

A file created since then is not known to any of them. An index of another
schema version is refused with the advice to run `strellis structure`. See
[ADR 0060](../adr/0060-curated-context-invariants-aliases-and-impact.md) and
[ADR 0061](../adr/0061-an-answer-says-what-it-did-not-look-at.md).

## Tracing a call chain

`semantic_trellis_trace` takes a symbol name or id and answers how that
symbol is reached and what it calls. One call returns the edges, the symbols
on them, and their source, so an agent does not have to search for the name
and then read each file.

When you already know related names, put them in one call so their shared
callers, callees and source appear once. This request starts from a UI event
and two known handlers on its path.

```json
{"query":"View.onClick","also":["Bridge.submit","Session.Submit"]}
```

The names share one graph, symbol limit and source budget. `trace.queries`
maps each distinct input to zero-based positions in `trace.symbols`. An empty
`focus` means that name missed. Multiple positions mean several matches.
Aliases share positions. The first match of every name gets a place before
additional matches, even with a smaller `limit`. A name's `omitted` counts
matches left out of the walk. `trace.omittedSymbols` counts reached neighbors
left out of the result. The source budget is shared across the focus symbols
first, then spent on their nearest neighbors.

For grouped lookups, `found` means at least one name matched and `ambiguous`
means at least one name matched multiple symbols. Trace a single name to
investigate a miss or a symbol without callers in isolation. Each edge
requires a resolved reference, including between requested names.
See [ADR 0055](../adr/0055-group-related-trace-names.md).

When an excerpt uses an upper-case name or an explicit numeric constant,
`source.assignments` may list assignments elsewhere in its file.
`source.directives` can include a short, complete block of local feature
definitions used in a conditional branch. Each item has its original
`text` and one-based `line`. Together they use at most 480 characters or
10% of the source budget, whichever is smaller. Check scope and active
build flags before interpreting a runtime value.

For a method such as `Worker.Finish_42`, `trace.dispatchCandidate` can
show where another method of the same class passes `42` to a call. The
resolved target must contain the literal prefix `"Finish_"` followed by
concatenation. `site` gives the source line of the call, `target` the
implementation, and `quotedMembers` short same-owner methods named in
strings in that implementation. Use those snippets to check how the
runtime dispatch works. Only the call from the site to the target is
resolved. This optional evidence uses at most 1,200 characters left after
the trace excerpts. Setting `includeBody: false` suppresses all of these
supplementary snippets.

| Input | Default | Meaning |
|---|---|---|
| `direction` | `both` | `incoming` for callers, `outgoing` for callees. Words such as `in`, `callers`, and `upstream`, or `out`, `callees`, and `downstream`, are taken for them |
| `also` | none | Up to seven related names or ids to include in this trace |
| `depth` | 2 | Levels to follow from the focus on each side |
| `limit` | 30 | Symbols to list, nearest to the focus first. Another number is also that of the files to list for a class, in `users` |
| `includeBody` | true | Return source |
| `maxSourceCharacters` | 8,000 | Budget for all returned source |

- Callers are followed upward and callees downward. A trace does not turn
  around at a symbol it reached, so a helper that the focus calls does not
  bring in the helper's other callers. Ask for the helper to see those.
- Symbols come in reading order, each with its source: the focus, then its
  callers and callees in turn, one level at a time. A focus symbol is given
  up to 120 lines and any other symbol up to 30. A caller that is longer is
  shown around the line of its reference.
- When the trace reached more symbols than `limit`, `omittedSymbols` says how
  many are not listed.
- A trace takes `depth` levels and stops. The CLI can follow a chain to its
  end with `--follow`; the tool does not, because in an agent test that saved
  no request and made every answer larger. See
  [ADR 0039](../adr/0039-a-trace-can-follow-the-chain.md).
- A trace that names no depth takes two levels. With one level an agent
  walked a chain a level at a time and paid a request for each: in an agent
  test, two levels took 1.8 requests out of a session of 9.9. A symbol whose
  source a trace returned does not have to be traced again. The CLI and the
  library keep a default of one level. See
  [ADR 0053](../adr/0053-an-mcp-trace-takes-two-levels.md).
- The symbol may be written as an id, a qualified name, the end of one
  (`Session.Submit`), or a Lua method with its colon (`Proxy:Send`).
- A name that several symbols carry traces all of them and sets `ambiguous`.
  Where two languages use the same name on both sides of a bridge, that one
  trace shows both sides.

A trace says each symbol once, in `trace.symbols`:

| Field | Meaning |
|---|---|
| `id`, `lines` | `<path>#<kind>:<qualified name>`, and the first and last line |
| `focus` | Set on the symbols the query named; they come first |
| `source` | The text. `lines` is given only when it is not the whole symbol, `truncated` only when it was cut |
| `signature` | The declaration, where the source does not show it: a symbol without source, or a caller shown around its call |
| `referencedBy` | The listed symbols that reference this one, by kind of reference, each with the line of the reference: `{"call":["Session.Submit:42"]}` |
| `through` | The fields, properties, and events that listed calls of this symbol are made through; `omittedThrough` counts the rest |

A symbol in `referencedBy` is named by its qualified name, which is the end of
its id and which trace accepts as a query. It is named by its id where two
listed symbols carry the same qualified name, and when it is a file. An id is
therefore written once, where its symbol is listed: a path is most of an id,
and an agent is sent every character of a result again with each request that
follows. See [ADR 0040](../adr/0040-a-trace-says-each-symbol-once.md).

The number behind the name is the line of the reference, in the file of the
symbol that makes it. A symbol that references this one on several lines is
one entry with all of them, `Session.Submit:42,57`; past four lines the entry
says how many more there are, `:42,57,60,71+3`. The name without its lines is
what trace accepts.

A C# call made through members, as in `session.Player.Bag.Clear()`, is an edge
because of the types those members are declared with. `through` lists them on
the symbol the call reaches, each with its id, its line, and its declaration,
in the order the call writes them, up to 6. A receiver that the calling file
declares is not listed: that file says its type. See
[ADR 0044](../adr/0044-a-trace-shows-what-it-rests-on.md).

An edge exists where a reference was resolved. A call through a protocol
number or a command value has none; search for the value with grep. See
[ADR 0034](../adr/0034-trace-answers-a-call-chain-in-one-call.md).

`staleFiles`, beside `trace`, names files that are newer than the index. Their
source is missing from the trace, and so is what `mentions` and `owner` would
quote from them. See
[Servers that do not refresh](#servers-that-do-not-refresh).

The CLI and the library can start a trace from such a value: a query that
names no symbol is searched as text, and the trace starts from the symbols
that hold it. The tool does not, and such a query is a miss with suggestions.
In an agent test, sessions that were told to trace a number or a label reached
their first trace one request sooner, made as many requests in all, and cost
more tokens. See [ADR 0042](../adr/0042-a-trace-can-start-from-a-text.md).

A miss on a name also says what is left of it. When the query reads as a name,
an id, or a path, `mentions` lists the lines that still write it, up to 20,
code before comments and documents: that is where a deleted class is still
used. With `also`, each name without a symbol has `mentions` of its own in
`queries`. A `total` of 0 means that no indexed file holds the name. A member
that no line writes behind its owner is searched by the part of the query that
nothing declares, and `narrower` gives the search that found none. For a whole
file that is gone, `semantic_trellis_impact` answers with the references
themselves. See [ADR 0062](../adr/0062-a-read-answers-for-what-is-only-named.md).

A trace still answers where there is no edge to follow:

- A focus that is a class or a table lists its `members` by file, in the form
  of a file outline: functions and methods first, up to 40, with
  `omittedMembers` for the rest. A class whose returned source is whole
  already shows its members and does not list them again.
- Such a focus also says who uses it, in `users`, when its callers were asked
  for. An edge leads to the class itself: it is a construction, a base class,
  or an alias. Code that calls a method of the class or reads a field of it is
  not among those, so a class that hundreds of files use can have no caller.

  | Field | Meaning |
  |---|---|
  | `of` | The qualified name of the class, or its id where the answer holds two of that name |
  | `totalFiles`, `totalReferences` | All files that reference the class or a member of it, and their references. What the class does with itself does not count, and the files of a partial class are one class |
  | `files` | The first of these files: production code before tests, then the most references first. `uses` holds the symbols that reference each member, written as in `referencedBy`: `{"Items.Get":["Shop.Buy:12,40"]}`. `references` is given when the file has more of them than its listed lines |
  | `omittedFiles` | How many of `totalFiles` are not listed |
  | `totalMentions`, `mentions` | Further files that name the class in their code and hold no reference to it, with one line of each: a field of its type, a constant that is read, a call that could not be resolved. Absent when the name stands for another class as well, because the text does not say which is meant |
  | `omittedMentions` | How many of `totalMentions` are not listed |

  Up to 20 files are listed, or the first 8 of more, and up to 12 or the first
  6 of those that only name the class. A `limit` other than the default lists
  as many files as it says. At most eight classes are answered for, and
  `omittedUsers` counts the others. A file that only reads a field or a
  property of an object it got elsewhere, as in `session.Clock.IsPaused`, and
  does not name the class is in neither list. See
  [ADR 0063](../adr/0063-a-type-answers-with-its-users.md).
- A focus without a resolved caller lists its `mentions`: the lines of text
  that name it outside its own declarations, grouped by the symbol they are
  in. This finds a property that is only read, a method that is handed over by
  its name in a string, and a class that a table of names or another language
  refers to. Up to 12 lines are listed, at most 3 of one symbol; `total` counts
  all of them, and `pattern` is the regular expression that was searched, which
  grep accepts.
- A name that is on more than 40 lines is searched again behind the class or
  table that declares it, as in `Recorder.State`, and behind the fields,
  properties, and events that are declared with that class as their type, as
  in `recorder?.State`. When such lines exist they are the ones listed, and
  `broader` gives the search for the name alone and its count. When none
  exists, `narrower` gives the search that found none, and a member lists only
  the lines of its own file: a line of another file mostly means another
  symbol of that name.
- A function or method in that last case, with a name too common to tell
  apart and no line that writes it behind its class or a holder, also answers
  with its `owner`, the class or table that declares it:

  | Field | Meaning |
  |---|---|
  | `of` | The qualified name of the owner |
  | `mentions` | The lines that name the owner outside its declarations, up to 4, in the form of `mentions` above |
  | `referenced` | Its other functions and methods that a resolved reference leads to, the most referenced first, up to 4: `member`, the symbol `by` which it is referenced, the `line`, and its `text`; `references` when there is more than that one |
  | `unreferenced` | The names of its other functions and methods that no resolved reference leads to, up to 12 |
  | `omittedReferenced`, `omittedUnreferenced` | How many of each are not listed |

  A method that nothing is seen to call may still be called through a
  receiver the index cannot type. A type that is held in one place, whose
  holder is used on one line, leaves little room for that; a type that is
  held everywhere leaves a lot. The owner is what a reader would look up
  next to tell the two apart.

Mentions are textual clues. Check for other symbols of the same name.
They are searched when callers were requested, the depth is positive and
the repository has at most 20,000 indexed files. A single-name trace
searches for them when it found no callers. A group that includes source
can also show up to three possible receiver calls to one method with no
incoming references, even when other methods have callers. This fallback
requires the method name to occur in two to 24 files and skips names
with more than 12 matching lines. The search reads only the files whose
indexed words include the name. See
[ADR 0038](../adr/0038-a-trace-without-callers-still-answers.md),
[ADR 0044](../adr/0044-a-trace-shows-what-it-rests-on.md), and
[ADR 0049](../adr/0049-index-the-words-of-each-file.md).

## Rules for the agent

Model requests and tool invocations are different units. An agent can
issue several independent calls in one request. Waiting for each answer
before deciding what to look up next carries the conversation history
into another request, including any cached input. In the controlled
read-only experiment in ADR 0056, the first request averaged about
19,800 input tokens. The amount depends on the host and tool configuration.

The server includes this guidance in its instructions.

> Send all independent calls at once. Prefer defaults. Stay on the
> requested path. Skip steps already shown. Cite briefly.

In the earlier single-name experiment in ADR 0041, asking for independent
calls together reduced requests from 9.8 to 8.0 over six sessions.

A host may show its model only the start of a server's instructions. Codex CLI
0.173.0 shows 250 characters of them, the last three of them dots, and shows no
tool description before the first call. The query instructions fit in 241
characters. In full mode the approval rule, tool choices and batching advice
fit before the cut. An agent that reads through the skill needs a line in its
rule file with Codex 0.178; see [Agent skill](skill.md#codex-needs-a-line).

A rule in the rule file of the host, such as `AGENTS.md` or `CLAUDE.md`, is
read with every task. A rule can also explain how to use a grouped trace.

```text
Send independent calls together. When you know a function name, trace it.
Use the trace's also array for known endpoints still missing, up to seven. For a
description or a number, search the candidate keywords together, then trace
the relevant names. Check the returned source against the question. Read
specific lines for a missing condition and trace again only for a missing
relationship. Answer when the evidence covers the question.
```

The test gave the rule in the language of its questions. Write it in the
language the agent is asked in. See
[ADR 0041](../adr/0041-instructions-fit-what-a-host-shows.md).

## Resources

- `semantic-trellis://status`
- `semantic-trellis://graph`
- `semantic-trellis://review-queue`

## One server, one repository

Each MCP process receives one repository root and cannot be redirected by a
tool argument. Run a separate process for each repository. Three servers bound
to three roots in one test process keep their indexes, asks, sync results, and
review queues apart (`test/multi-instance.test.ts`).

## First review

1. `semantic_trellis_bootstrap_preview`. Show the disclosure manifest to the user.
2. After explicit approval, `semantic_trellis_bootstrap_start` with
   `sourceDisclosureApproved: true`.
3. For each `fastPath` unit from `semantic_trellis_bootstrap_next_batch`, submit
   one file summary. Other files use chunk summaries, then
   `semantic_trellis_bootstrap_next_rollups` and file summaries.
4. Page `semantic_trellis_bootstrap_context`, propose a sourced graph patch,
   `semantic_trellis_validate_patch`, obtain approval, then
   `semantic_trellis_apply_patch`.
5. `semantic_trellis_bootstrap_complete`.

Details are in `docs/ai-bootstrap.md`.

## Daily maintenance

1. `semantic_trellis_sync`.
2. `semantic_trellis_review_context`.
3. Apply `candidatePatch` for implementation-only edits and pure file moves.
4. Edit `draftPatch` for signature changes, cross-file reference changes,
   additions, and removals. Add `mark-reviewed` only after the node text is
   updated. Do not apply an unchanged draft as if the review were finished.
5. `semantic_trellis_validate_patch`.
6. Show the patch to the user and obtain approval.
7. `semantic_trellis_apply_patch` with the same patch and token.

Never call `semantic_trellis_apply_patch` without that validation. The server
rejects the write if the graph, patch, or a review entry selected by
`mark-reviewed` changed. Unrelated review items do not invalidate the token.

Use `semantic_trellis_trace` to see how a named function, method, or class is
reached and what it calls. Use `semantic_trellis_ask` to discover by meaning
and grep to find text. Ask and symbol search rank by identifiers; a
question written in Chinese, Japanese, or Korean is also matched against
comments and bodies in source text.

## Host configuration

Copy [mcp.json.example](mcp.json.example) and replace both absolute paths.
The first argument is this package's `dist/mcp/stdio.js`. The second is the
repository to bind. Cursor reads `.cursor/mcp.json`. Claude Code reads
`.mcp.json` in the project root. Both use the same `mcpServers` object.

## Memory

The server needs Node.js 22.13 or newer and no raised heap limit. The
structural index is a SQLite database that is read through indexes instead of
being loaded into the JavaScript heap, so heap use does not grow with the
repository; see [ADR 0024](../adr/0024-sqlite-structural-store.md). Versions
before 0.11.0 held the index in the heap and needed
`--max-old-space-size` for large repositories.

Native parser memory is released during a build and is not governed by the
heap limit; see [ADR 0023](../adr/0023-bounded-structural-build-memory.md).

## Watching a repository without Git

On Windows, for a repository without Git, the server watches the directories
of the repository that a scan enters. While nothing is reported as changed, a
read is answered without checking the indexed files; a change is seen by the
next read. The server holds one directory handle for the repository root and
one for each directory in it that is neither excluded nor ignored, for as
long as it runs; while it runs the repository root cannot be renamed. The
tree itself is still checked every thirty seconds, and the server stops
relying on the watch if such a check finds a change the watch did not report.

The server makes that check beside the calls, so that a call does not wait
for it: once when it starts, and again every 15 to 20 seconds while calls
keep coming. A minute after the last call it stops; the next call then makes
the check itself. See
[ADR 0048](../adr/0048-check-a-watched-tree-beside-its-reads.md).

Set `SEMANTIC_TRELLIS_WATCH=0` to turn the watch and those checks off; every
read then checks the indexed files, as on other platforms and with Git. See
[ADR 0033](../adr/0033-watch-as-a-witness-without-git.md).

## Ignore files in a repository without Git

Without Git, the scan follows the `.ignore` and `.rgignore` files of the
repository, as ripgrep does, with the rules of a `.gitignore`. A directory
they ignore is not indexed, not walked, and not watched. A repository that
keeps a copy of some of its source, build output, or the scratch directories
of other tools inside its root names them there once, for its searches and
for this index. With Git the files are the ones Git lists, and these files
are not read. See
[ADR 0046](../adr/0046-follow-ignore-files-without-git.md).

Copies of a declaration that no ignore file names are told apart by their
place: a reference resolves to the copy whose path shares the most
directories with its own file. See
[ADR 0047](../adr/0047-the-nearest-copy-is-meant.md).

## Searching text

`semantic_trellis_grep` returns the lines that match, grouped by the symbol
they are in. The default search treats punctuation literally. To match
either of two names, use `{"pattern":"openFile|closeFile","fixed":false}`.

| Input | Default | Meaning |
|---|---|---|
| `fixed` | true | Set to false for regular expressions |
| `limit` | 2,000 | Hits to list |
| `maxHitsPerGroup` | 6 | Maximum number of hits listed per symbol, up to 500 |
| `maxHitCharacters` | 6,000 | Budget for hit text, symbol ids and optional trace targets, up to 400,000 |
| `maxSourceCharacters` | 8,000 | Budget for source requested with `includeBody` or `contextLines` |

For literal input the agent tools prioritize matching function names,
numeric handlers, calls with that number and named assignments. A number
inside a longer number still matches, with lower priority. Regex mode
uses the same ranking when the pattern is a single literal. The first
matching file header with another matching symbol can offer a sample
of `callables` as `name:line`. Use the name to trace the entry. The
sample uses space left after the hits and never displaces a hit.

These limits apply to MCP and `strellis grep --agent`. To request the
previous budgets, pass `maxHitsPerGroup: 50`, `maxHitCharacters: 40000`
and `maxSourceCharacters: 20000`. The ordinary CLI and library defaults
are unchanged. See [ADR 0056](../adr/0056-evidence-for-agent-reads.md).

A hit carries at most 240 characters of its line. A longer line, as a bundled
or generated file has, is cut to a window around the match, and the hit says
`truncated: true`; `column` and `matchLength` still refer to the whole line.
The hits that do not fit a budget are counted in `truncatedHits`. See
[ADR 0045](../adr/0045-a-search-result-has-a-bound.md).

A search reads only the files that can match, where the index can name them.
A pattern that holds a run of three letters, digits, or underscores, a whole
word, or two adjacent CJK characters is answered from the words of each
file: a name, a number, names joined by `|`, a name between `\b`, a call
with its punctuation. A pattern with no such text, or with a part that more
than 1,024 words hold, reads every file as before. The result is the same
either way, and `filesSearched` counts every indexed file under the prefix.
See [ADR 0051](../adr/0051-a-search-reads-the-files-that-can-match.md).

A search says what it did not look at. These fields are absent when there is
nothing to say:

| Field | Meaning |
|---|---|
| `unlistedFiles` | Only when nothing matched: the files that could be indexed and are not, because the project configuration does not list their type, counted by extension. The text may be in one of them; see [What is indexed](#what-is-indexed) |
| `excludedFiles` | Only when nothing matched: the files that could be indexed and are not, because they lie in a directory that the project configuration excludes by its name, counted by directory. With `pathPrefix`, only directories in or around it |
| `excludedFilesTruncated` | Set when there are more such files than `excludedFiles` counts |
| `staleFiles` | The files that are newer than the index, as without a refresh or where the index cannot be written. Their hits are current; the symbol a hit is put under is the one that was at that line. At most 20 are listed, and `omittedStaleFiles` counts the others |
| `unindexedTruncated` | Only without a refresh, where a search also reads text files that no adapter reads, such as JSON and YAML: at most the 2,000 nearest to the root, or to `pathPrefix`, and 16 MiB of them. Set when some were left out; a narrower `pathPrefix` leaves out fewer |

A search that refreshes reads indexed files alone. `strellis grep` reads every
other text file too with `--include-unindexed`, which in a tree of 41,693 such
files takes 1.5 seconds or more a search.

## The outline of a file

`semantic_trellis_file_symbols` lists the symbols of one file, each with its
kind, its name, its lines, and its signature. What the file is made of and
what can be called comes first: modules, types, functions, methods, and
headings in file order, and after them fields, properties, events, and
variables in file order.

| Input | Default | Meaning |
|---|---|---|
| `file` | | A path, or a file name that only one indexed file has |
| `offset` | 0 | Symbols to skip, to go on where an outline was cut |
| `includeBody` | `false` | Return the source of the listed symbols |
| `maxSourceCharacters` | 20,000 | Budget for that source |

An outline has a budget of 40,000 characters. A symbol costs its name, its
signature, and 60 characters for the rest of its entry. An outline that does
not fit is cut where the budget ends, so what is left out is data first, and
it says so before its symbols:

| Field | Meaning |
|---|---|
| `omittedSymbols` | How many symbols come after the listed ones |
| `omittedKinds` | How many of each kind |
| `nextOffset` | The `offset` that lists them |

An outline that fits has none of these fields. The budget is not an input of
the tool; `strellis symbols` takes it as `--max-symbol-characters`. A file
name that several files have is refused with up to eight of their paths. See
[ADR 0050](../adr/0050-an-outline-has-a-bound.md).

When source was asked for and the file is newer than the index, the outline is
that of the last build, without source, and names the file in `staleFiles`. See
[Servers that do not refresh](#servers-that-do-not-refresh).

## What is indexed

| Files | What is read from them |
|---|---|
| `.ts` `.tsx` `.js` `.jsx` `.mjs` `.cjs` | TypeScript and JavaScript: declarations, calls, and imports, with `export … from`, `import("…")`, and `require("…")` among them |
| `.cs` | C#: types, members, calls, and the types that members are declared with |
| `.py` `.pyi` | Python modules, packages, and stubs |
| `.lua` | Lua modules, classes, and calls, into a C# host as well |
| `.erl` `.hrl` | Erlang modules, functions, records, types, macros, and OTP behaviours. Trace a function as `module:function/arity` |
| `.proto` | Protocol Buffers messages, enums, services, their methods and fields, and imports |
| `.csv` | Configuration tables with their fields and rows |
| `.md` | Headings, tables, and links |
| `.strellis.json` `.strellis.md` | Projections of files that cannot be read as text |

A file is indexed when `source.extensions` in `.semantic-trellis/config.json`
lists its extension. `strellis init` writes the list that its version knows,
so a project set up by an older version does not index the types that were
added later. `strellis structure` and `strellis status` name them:

```text
Not indexed: 3 file(s) whose type source.extensions does not list: .erl (2), .hrl (1).
To index them: strellis init --add-extensions ".erl,.hrl" "/path/to/repository"
```

They are not added without that command, because the list also decides which
files `semantic_trellis_sync` puts up for review and which files an AI
bootstrap may disclose. A read that refreshes sees a change of the
configuration and scans again. See
[ADR 0057](../adr/0057-erlang-structural-contributions-and-cli-operands.md)
and [ADR 0061](../adr/0061-an-answer-says-what-it-did-not-look-at.md).

`source.excludeDirectories` leaves directories out. A name such as `build`
matches a directory of that name anywhere, in any letter case. An entry with a
slash, such as `tools/build`, is a path from the root of the repository and
matches only there, and `/build` is the directory `build` in the root.

The list that `strellis init` writes names directories that mostly hold what a
program wrote. When one of them holds files of an indexed type, `strellis
init`, `strellis structure`, and `strellis status` say so:

```text
Not indexed: 4 file(s) of an indexed type in directories that source.excludeDirectories excludes by name, in any letter case: src/Ui/Build (3), src/Data/Build (1).
To index them, remove the name from that list in "/path/to/repository/.semantic-trellis/config.json", and list by path, such as "/build" or "tools/build", each directory of that name that should stay out.
```

A search that finds nothing, the outline of a file that is not indexed, and
`semantic_trellis_impact` name such a directory too. A directory that the list
names by its path is left out without a notice. So are the directories of
tools, such as `node_modules`, what Git or an ignore file leaves out, and files
that a C# build writes, such as `Shop.AssemblyInfo.cs`. The counts are those of
the last scan. Without Git a scan reads only the upper levels of the excluded
directories, and says "at least" when there is more. See
[ADR 0065](../adr/0065-a-set-up-says-what-it-leaves-out.md).

## Configuration tables

`semantic_trellis_query_config` finds rows in the tables that code reads: CSV
files, `.strellis.json` projections of workbooks, and Erlang modules that hold
a data table, such as `data_skill.erl`.

| Input | Default | Meaning |
|---|---|---|
| `table` | none | A part of a table name, in any letter case and with or without underscores: `ShopItem` finds `shop_item` |
| `rowId` | none | The exact id of a row |
| `query` | none | Texts separated by spaces, in any letter case. A row must hold all of them, in a value, the name or description of a field, or the name of its table |
| `limit` | 20 | Rows to list, up to 200 |

| Field | Meaning |
|---|---|
| `tables` | The tables of the rows that a search by `rowId` or `query` found. Without one, or when it finds no row of a table that was named, each table that `table` matches, or every table, up to 100: `tableName`, `path`, `rowCount`, `fields`, and `foreignKeys`, the tables its fields refer to |
| `rows` | The rows that match everything asked for, each with its `rowId`, its `line`, and the `row` itself. Without any input none are listed |
| `codeReaders` | With `table`: the code that reads a table of such a name, up to 50 places, each with what it `reads`, such as `Config.ShopItem.prices` |
| `omittedTables`, `omittedRows`, `omittedCodeReaders` | How many of each match and are not listed. Given only where a list was cut |
| `types` | With `table`, when no code reads a table of that name: the classes that carry it, each with the files that use it, in the form of `users` of a [trace](#tracing-a-call-chain). `omittedTypes` counts further ones, and `hint` says what to read next |

A CSV table is called after its file. Its first row names the fields. A row
of types and a row of descriptions may follow and are recognized. The id of a
row is in the column named `id`, `key`, or `code`, else in the first one. A
field refers to another table when its type says so, as in `ref:Buff`, or its
name does, as in `buff_id` or `buffId`. The text has to be UTF-8, or UTF-16
with a byte order mark. See
[ADR 0059](../adr/0059-config-table-schema-and-row-index.md).

In some projects a generator makes a class of each table, and code uses the
class. To the index that is a class like any other, so there is no reader of a
table to list. `types` then names it: `shop_item` finds `ShopItemData` and
`CfgShopItem`, because words such as `Data`, `Config`, `Cfg`, and `Table` around
the name do not count, and `shop/goods`, the sheet of a workbook, finds `Goods`
in `ShopData`. Trace the class for its members and for more of its users. See
[ADR 0063](../adr/0063-a-type-answers-with-its-users.md).

## References that cross a layer

Some links between the parts of a program are a name and not a call: a Lua
script replaces a C# method, a client sends a protocol that a server handles,
code reads a table by its name. The index records them as references of a
kind of their own, and `semantic_trellis_bridges` lists them.

| Kind | Recorded for |
|---|---|
| `hotfixes` | Lua: `xlua.hotfix(CS.Game.Unit, "Hit", …)` and its form with a table of functions |
| `sends_proto` | Lua and Erlang: a call of a function that sends, with the protocol it names |
| `handles_proto` | Lua: a call that registers a handler. Erlang: a function whose head matches a record such as `cs_login`, `s2c_login`, or `m_101_tos`, or a handler function whose head matches a protocol number |
| `reads_config` | Lua: `GetConfig("Skill")`, `data_skill.get(…)`, and the like, and every place that reads a table kept in `Config`, `Cfg`, or `Tables`, as `Config.ShopItem.prices[id]` does. Erlang: a call into a module named like `data_skill`, `cfg_skill`, or `skill_config` |

| Input | Default | Meaning |
|---|---|---|
| `kinds` | the four above | Kinds of reference to list |
| `target` | none | A part of the name that is referred to. The name of a table finds its readers in either spelling, `shop_item` or `ShopItem` |
| `limit` | 100 | Entries to list, up to 500 |
| `offset` | 0 | Entries to pass over, to go on where a list was cut |

An entry has its `kind`, the `path` and `line` of the reference, the symbol it
is in, and what it refers to: `targetName`, and `targetQualifier` with the
layer in front, such as `proto::CS_CAST_SKILL` or
`config::Config.ShopItem.prices`. When the list was cut, `omittedEntries`
counts the entries after it and `nextOffset` is the `offset` that lists them.
The names of both ends of a protocol can be compared even when the client and
the server are different repositories.

A table that Lua keeps in `Config`, `Cfg`, or `Tables` is read once for each
line and each part of it that the line names. The lines that make the table,
values written to it, functions of the namespace such as `Config.Get(…)`, and a
name computed at run time, `Config[name]`, are not reads. See
[ADR 0062](../adr/0062-a-read-answers-for-what-is-only-named.md).

When no entry matches `target` and `kinds` holds `reads_config`, the answer
names the classes that carry that name in `types`, as
`semantic_trellis_query_config` does.

Which functions send, handle, and read is recognized by name. A project that
calls them otherwise says so in `.semantic-trellis/config.json`; its names are
added to the known ones:

```json
"structural": {
  "luaHostAliases": { "NetMgr": "Game.NetManager" },
  "protoSenders": ["Net.Push"],
  "protoHandlers": ["Net.Listen"],
  "configReaders": ["Sheets.Load"]
}
```

`luaHostAliases` names the global Lua variables that stand for a C# type, as
after `NetMgr = CS.Game.NetManager` in a start-up file, so that a call on one
resolves to the C# member. See
[ADR 0058](../adr/0058-xlua-hotfix-host-aliases-and-bridge-anchors.md).

## The impact of a change

`semantic_trellis_impact` takes the repository-relative paths of the changed
files, up to 500, and says how much review the change needs. The answer is
computed from the index and the curated graph; no model is asked.

| `reviewTier` | Given when |
|---|---|
| `must-review` | Five or more references from other files lead to what changed; a changed file is gone and something still refers to it; the change touches an xLua hotfix, a protocol, a table that code reads, a locked curated node, or an invariant |
| `verify` | Up to four references from other files lead to it; other files only name it in their code; it touches another table, a curated node, or the files of a skill; more than two files changed; or something could not be examined |
| `fast` | None of that, and every changed file was examined as it is on disk |

`reasons` says why, the gravest first. What could not be examined is a reason
of its own: a file that is not in the index, that is newer than the index,
that the parser could not read in full, or that is not on disk.

| Field | Meaning |
|---|---|
| `changedFiles`, `indexedChangedFiles` | The files asked about, and those that the index holds |
| `missingChangedFiles` | Those that are not on disk: deleted, renamed, or mistyped |
| `staleChangedFiles` | Those that are newer than the index, only without a refresh |
| `totalUpstreamCallers`, `upstreamCallers` | References from other files, up to `maxCallers` of them, 40 unless given. The code that reads a changed table is among them, as `reads_config` |
| `totalMentions`, `mentions` | Other files that name in their code what a changed file declares and hold no reference to it, with one line each: a field of its type, or its name in a string. As many as `maxCallers` |
| `hotfixRisks`, `protocolTouches`, `configTouches` | The hotfixes, protocols, and tables involved, each with its place |
| `curatedContext` | The curated nodes that own the files, their invariants, and their skills |

A use is found by a resolved reference or, where there is none, by the name
it is written with. This is what still finds the callers of a file or a
function that the change deleted: the entry then has the name as
`toName`, and `toSymbolId` is the file. The name has to say so. After a
refresh, `impact` does not notice that a changed file lost a global Lua
function, a C# extension method, or a C# type that is not called after its
file. See [ADR 0061](../adr/0061-an-answer-says-what-it-did-not-look-at.md).

A file that only speaks of a changed type in a comment does not count. The
text of other files is read as it is now, at most 200 files for one changed
file and 400 for a change, and the reason says when there are more. A Lua file
that makes a table of `Config`, `Cfg`, or `Tables` is a table like a CSV file,
so its readers are listed.

Several C# files can declare one type, such as `Shop.cs` and `Shop.Items.cs`.
For `Shop.Items.cs` a file is listed when it names one of the members that are
declared there. A file that names `Shop` alone is listed for `Shop.cs`. When
`Shop` is named and nothing that the changed part declares now, the change may
have removed what is used, and the tier is `verify`. When `Shop.Items.cs` is
gone, code is listed that names a member of `Shop` which no file declares any
more. See
[ADR 0062](../adr/0062-a-read-answers-for-what-is-only-named.md).

## Curated knowledge in a read

A trace, an outline, and an ask carry `curated` when nodes of the curated
graph own the files they show: `nodes` with their `id`, `name`, `kind`, and
`locked`, `invariants` with a summary each, and the `skills` that govern those
files. A repository without a curated graph gets no such field. How a node is
given its skills, and other names it is known by, is described in
[Curation patches](../curation-patches.md).

## Codex project configuration

Codex supports project-scoped MCP servers through `.codex/config.toml` in a
trusted project. Copy and edit the example below with absolute paths:

```toml
[mcp_servers.semantic_trellis]
command = "node"
args = [
  "C:\\absolute\\path\\to\\SemanticTrellis\\dist\\mcp\\stdio.js",
  "C:\\absolute\\path\\to\\the\\target-repository"
]
cwd = 'C:\absolute\path\to\SemanticTrellis'
startup_timeout_sec = 30
tool_timeout_sec = 120
enabled = true
default_tools_approval_mode = "writes"
```

The `writes` approval mode lets read-only context tools run normally while the
host asks before tools that update local state or the canonical graph.

For an agent that only reads, add `"--mode", "query"` after the repository
path in `args`.

Restart Codex after changing MCP configuration. The ChatGPT desktop app, Codex
CLI, and IDE extension share the same Codex-host configuration.

Official Codex MCP documentation:
<https://developers.openai.com/codex/mcp>

## Generic MCP host configuration

Hosts using the common JSON shape can launch the same server:

```json
{
  "mcpServers": {
    "semantic_trellis": {
      "command": "node",
      "args": [
        "/absolute/path/to/SemanticTrellis/dist/mcp/stdio.js",
        "/absolute/path/to/the/target-repository"
      ]
    }
  }
}
```

## Inspector

Use the official MCP Inspector for interactive development:

```bash
npx @modelcontextprotocol/inspector node dist/mcp/stdio.js /path/to/repository
```
