# ADR 0054: An agent skill reads through the CLI

- Status: Accepted
- Date: 2026-12-10

## Context

SemanticTrellis reached agents through one channel, its MCP server. MCP is a
way of delivering the reads, not the reads themselves. Agent hosts such as
Claude Code and Codex also load skills: a folder with a `SKILL.md` that the
host lists by its description and reads when a task matches, and whose
commands the agent runs in its shell. A host that has no MCP server
configured, or a user who would rather not run one, could still be given the
reads and the way to use them.

What an agent is given was tuned for MCP and measured there. The read tools
return compact views that say each fact once (ADR 0040), a trace goes two
levels in both directions with a source budget of 8,000 characters
(ADR 0053), and a trace of a text that names no symbol is a miss (ADR 0042).
The server's instructions say to send every call together and to answer
once the returned source is enough (ADR 0041). In a benchmark of 544 agent
sessions over three hosts and eight models, these reads with a rule to trace
first cut total tokens by 30.8% and tool calls by half on a 4,279-file C# and
Lua repository, at the same accuracy.

The CLI had the same reads with other defaults: a trace of one level,
callers only, without source unless asked, with a source budget of 20,000
characters, and starting from the symbols that hold a text when no symbol
carries it. It printed text for a person, or the complete JSON results that
repeat each path several times. Those are the choices that ADRs 0040, 0042,
and 0053 measured as costing an agent more.

## Decision

- The compact views and the defaults the read tools use move from `src/mcp/`
  to `src/application/agent-views.ts` and `src/application/agent-read.ts`.
  The five read tools call the reads of `agent-read.ts`. What they return
  does not change.
- `strellis grep`, `symbols`, `trace`, `search-symbols`, and `ask` take
  `--agent`. With it they print one line: the text that the MCP read tool of
  the same name returns for the same input, from the same code. A trace then
  goes both ways, two levels, with source, and a text that names no symbol is
  a miss. Without `--agent` every command prints what it printed.
- A skill, `skills/semantic-trellis`, tells an agent when to use the reads,
  which read answers which question, and how to read a repository with them:
  trace first, send every command together, read the returned source before
  asking for more, cross a language boundary by a name the source shows, and
  answer once the source is enough. It names the mistakes seen in agent runs.
  Its references explain the fields of each result, the options, and how the
  curated graph is kept current.
- The skill writes nothing on its own. It asks before `strellis init`, shows
  a patch and obtains approval before `strellis curate`, and leaves the first
  full review, which sends source to the agent, to the MCP server and its
  approval of that disclosure.
- A read that cannot open the index because its folder cannot be written
  opens it as it is stored, with SQLite's `immutable` flag, which takes no
  lock and creates no file. It does not check for changed files, since it
  could not record what it found, and its result says `readOnlyIndex: true`
  (`readOnly` on the build metrics and the grep result of the library). A
  build there fails with a message that says the folder cannot be written and
  that `strellis structure` builds the index where it can.

## Measurement

A test runs each of the five reads through `strellis --agent` and through
the MCP server in query mode with the same input, on one index, and compares
the text. It is the same except for the time a search took. A trace with
`--agent` lists the caller of the focus and its callee with source, where the
plain trace lists the caller alone without source.

On a copy of the 962-file Python repository of that benchmark, an
`--agent` trace took 137 to 147 ms after the first, of which about 105 ms is
the start of the Node.js process. The first took 411 ms.

Codex runs an agent's shell commands in a sandbox, and the configuration on
the test machine makes it read-only. There, on a copy of the 4,279-file
repository, every read failed with "unable to open database file": the index
is in write-ahead-log mode, and SQLite creates a shared-memory file beside it
for every reader, also for one that opens it read-only. Opened as immutable,
the same trace answered in 198 ms. On Linux, where SQLite 3.22 was tried as
a user who cannot write the folder, the ordinary read failed with "attempt to
write a readonly database" and the immutable read worked; the fallback takes
both errors. A test reproduces the failure on Windows with a directory in the
place of the shared-memory file, which Windows refuses to open, and on Linux
and macOS with a folder that cannot be written; Linux opens such a directory
read-only and reads on.

### The skill with agents

The skill was run against the server on the block of that benchmark in which
agents use their own tools: the 4,279-file repository, two call-chain
questions and two questions that name a function, two sessions each, with
Claude Code and Claude Sonnet 5.5, and Codex 0.173.0 and GPT-6.2-Sol at
medium effort. The control is the benchmark's arm that mounts the server in
query mode and gives the trace-first rule, run at the same time with this
build. In the skill arms the skill was in the repository copy
(`.claude/skills`, `.agents/skills`), `strellis` was on the path, and no
server was mounted. One arm names the skill in the prompt, "search with the
semantic-trellis skill this round" in the language of the questions, with
nothing of how to read; the other mentions neither the skill nor the index. Claude Code could run `strellis`
and the host's read-only commands in its shell. Codex ran in its read-only
sandbox. Two judges, Claude Opus 5.5 and GPT-6.2-Sol, graded every answer
against the reference facts of the benchmark.

| Eight sessions an arm | Tokens | Requests | Tool calls | Accuracy | Loaded the skill |
| --- | --- | --- | --- | --- | --- |
| Claude Code, server and rule | 97,135 | 4.50 | 5.4 | 0.992 | |
| Claude Code, skill named | 94,304 | 4.38 | 3.8 | 1.000 | 8 |
| Claude Code, skill not named | 131,065 | 6.12 | 6.1 | 0.995 | 7 |
| Codex, server and rule | 222,806 | 6.62 | 12.0 | 1.000 | |
| Codex, skill named | 195,590 | 6.50 | 11.6 | 1.000 | 8 |
| Codex, skill not named | 226,134 | 7.50 | 11.9 | 1.000 | 8 |

With the skill named, a session cost what it costs with the server and the
rule, or less. Without its name, an agent first looks at the repository,
finds `.semantic-trellis/` and the skill, and loads it: a request or two more.
Claude Code then pays the definitions of its shell and skill tools in every
request, which the control's sessions did not have: 12,016 input tokens in
the first request where the control has 8,438.

The skill was changed three times on the way, each time for something a
session showed:

- With the benchmark's prompt for this block, which tells the agent to use
  its own file tools, or `rg` and the like, neither agent ran `strellis`.
  Codex read the skill and went on with `rg`. The skill arms therefore have
  a neutral prompt. A rule file that names the tools to use will keep an
  agent from the skill in the same way.
- Claude Code cut every result with `head -c`, lost the source at its end,
  and read the files again a request at a time. The skill says to keep each
  result whole, and no session of the runs above cut one.
- With the first description, Claude Code loaded the skill in 6 of 8
  sessions without its name, and in neither session of the question that
  asks for the callers of a named function, although it listed
  `.semantic-trellis/`. A description that says to use the skill before grep
  or file reads made that 8 of 8 in a run of its own, and 7 of 8 in the run
  above. Codex checked `strellis version` and the folder in a request of its
  own before the first read; the skill now says to start with the read the
  question needs. With both changes, Codex's sessions with the skill named
  went from 8.12 requests and 252,584 tokens to 6.50 and 195,590, and Claude
  Code's without its name from 7.00 and 146,855 to 6.12 and 131,065.

## Alternatives considered

- A skill that tells the agent to call the MCP tools. It needs the server
  configured, which is what a skill should not need.
- A skill over the plain CLI. Its defaults are those the ADRs above measured
  as worse for an agent, and its output is written for a person.
- Changing the defaults of the plain CLI. A person at the CLI writes the
  options, and the text output serves a reader. ADR 0053 kept the CLI at one
  level for that reason.
- A separate command or binary for agents. It would be a second copy of the
  reads to keep in step; an option of the existing commands shares their
  arguments and help.
- Copying the defaults into the CLI. Two places would have to agree, and
  nothing would tell when they did not.

## Consequences

- An agent that loads the skill receives the same text as one that mounts
  the server. On the measured questions it answered as well, and cost the
  same or less when the prompt named the skill. Without the name it found
  the skill in 15 of 16 sessions and cost up to 1.6 requests more.
  Four questions, two models, and two hosts were measured; a question that
  one search answers was not.
- A prompt or rule file that tells an agent which tools to use keeps it from
  the skill, as the benchmark's prompt did.
- The parity test fails when the MCP tool and the CLI option drift apart.
- A host must allow the agent to run `strellis` in its shell, and the CLI
  must be installed and on the path.
- In a read-only sandbox an agent reads the index as it was last built: a
  symbol added since is a miss, and a line that moved can be off. The result
  says so. The index has to be built, and kept current, outside the sandbox.
- An immutable reader does not see a write that another process makes while
  it reads, and can read a page that a checkpoint is rewriting. A build that
  another process runs outside the sandbox while an agent reads in it can
  therefore make that read fail or answer from a mix of the old and the new
  index. A read takes milliseconds and a build is started by hand; the risk
  is accepted.
- Reading a database from a URL needs Node.js 22.15. On 22.13 and 22.14 the
  read in a read-only folder fails as before.
