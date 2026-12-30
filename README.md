# SemanticTrellis

SemanticTrellis is a curated semantic graph for large codebases. It performs an
intentional full bootstrap once, lets an agent organize the result into stable
systems and relationships, and then maintains only the affected part of the
graph as the repository changes.

## Measured with coding agents

In a benchmark of 544 agent sessions, three coding agents answered
code-navigation questions (follow a call chain, find every caller, assess the
impact of a change) with and without the SemanticTrellis query tools over MCP.
On a private 4,279-file C# + Lua codebase (Project A):

- **All eight agent-model combinations used fewer tokens** across Claude Code,
  Antigravity, and Codex: 31% fewer in total and half the tool calls, with 89
  of 112 paired runs cheaper.
- **Accuracy held**: answers covered 99.2% of the reference facts without the
  index and 99.5% with it, graded blind by two judges from different vendors.
- **The saving holds against each agent's own tools**: 29% fewer tokens and 39%
  fewer model requests than Claude Code's Read/Grep/Glob or Codex's shell alone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/benchmark-token-change-dark.svg">
  <img alt="Change in total tokens with the SemanticTrellis index for eight agent-model combinations. Project A with shared tools: every combination saved, from 9% to 52%, 30.8% over all. Project A with each agent's own tools: 13% to 53% saved, 29.0% over all. Project B, a smaller Python repository: from 15% saved to 31% more, 0.4% saved over all." src="docs/assets/benchmark-token-change-light.svg">
</picture>

| Setting | Paired runs | Tokens | Model requests | Tool calls | Score without → with |
| --- | ---: | ---: | ---: | ---: | ---: |
| Project A, shared tools, trace-first rule | 112 | −30.8% | −27.9% | −50.0% | 99.2% → 99.5% |
| Project A, shared tools, free choice | 112 | −25.6% | −27.7% | −30.7% | 99.2% → 99.6% |
| Project A, each agent's own tools, trace-first rule | 40 | −29.0% | −39.4% | −46.0% | 99.7% → 99.9% |
| Project B, shared tools, trace-first rule | 64 | −0.4% | −6.9% | −8.8% | 84.3% → 82.6% |

The trace-first rule tells the agent to start from a trace; with free choice
the agent is only told to use the index at least once, and every such session
did. The effect depends on the repository and the host. On a smaller 962-file
open-source Python repository (Project B), Claude Code and Antigravity mostly
saved 9% to 15%, but both Codex models used about 30% more: on one question
they made 10 to 12 index calls and then still read the source piece by piece.
Project A's questions are near the ceiling for every model, so the differences
there show in cost rather than correctness.

How it was measured:

- Eight combinations at medium reasoning effort: Claude Code with Fable 5.2,
  Opus 5.5, and Sonnet 5.5; Antigravity with Gemini 4 Neon, Gemini 4 Hydrogen,
  and Claude Opus 5.5; Codex with GPT-6.2-Sol and GPT-6.2-Astra.
- Every session is a fresh process. Both arms get the same source-reading
  tools, and the index arm adds the query-mode MCP server. Each index run is
  paired with the same agent and model on the same question and repeat. All
  544 sessions completed.
- Tokens are input, including cached input, plus output, as each host reports
  them.
- Claude Opus 5.5 and GPT-6.2-Sol grade every answer fact by fact without
  knowing which arm wrote it. They agreed exactly on 87% of facts, but on only
  54% of Project B's longer facts.
- The index is built once, outside the sessions: 33.5 s for Project A, then
  139 ms to confirm it is unchanged. The agents' trace calls took a median of
  0.02 s.

Both repositories are anonymized. The
[full benchmark report](benchmarks/reports/2026-12-09-multi-agent-benchmark.md)
has every cell, the per-question scores, the judges' agreement, and the
limitations.

## Product thesis

Most code intelligence systems repeatedly rediscover the same repository.
SemanticTrellis treats repository understanding as a durable asset:

1. **Bootstrap** - inventory the complete repository and prepare it for semantic
   classification.
2. **Curate** - let an agent propose stable nodes, ownership boundaries, and
   typed relationships; review uncertain decisions explicitly.
3. **Sync** - detect file deltas and update only the affected nodes and edges.
4. **Audit** - occasionally verify the curated graph against the complete
   repository without regenerating it by default.

## Non-negotiable properties

- Curated node identities are stable across file moves and symbol renames.
- Generated facts and curated meaning live in separate layers.
- Routine maintenance is proportional to the change set, not repository size.
- An automated refresh never overwrites an approved classification silently.
- Every semantic claim carries source provenance.
- Local caches are disposable; approved graph data is reviewable and versioned.
- AI providers are adapters, not dependencies of the domain model.

## Current milestone

The current implementation provides a working local vertical slice:

- initialize the project metadata;
- inventory source files with content hashes;
- create a bootstrap review queue;
- compute added, changed, and removed files incrementally;
- apply reviewed graph patches;
- audit graph integrity and source coverage;
- expose the workflow through the `strellis` CLI.
- expose the curated graph and guarded maintenance workflow over MCP.
- teach an agent the reads through an agent skill that runs the CLI.
- say how much review a change needs, from what uses it and what it touches.
- drive a resumable, full-repository AI review through an MCP-connected Agent.

Agent-driven AI bootstrap and MCP are available, and structural extraction of
TypeScript, JavaScript, C#, Python, Lua, Erlang, Protocol Buffers, and
configuration tables in CSV. Direct model-provider adapters, additional
languages, and a visual curator remain later milestones.

Bootstrap preview also inventories every Git-visible artifact outside the
eligible-text policy. A format-aware Agent host can validate and register a
deterministic `.strellis.json` or `.strellis.md` projection without modifying
the original. Source, projection, and target hashes are concurrency-bound, and
only projections for changed sources become stale.

## Quick start

Requirements: Node.js 22.13 or newer and npm. The structural index uses the
SQLite module built into Node.js, so no database needs to be installed.

```bash
npm install
npm run verify
```

Run the CLI from source:

```bash
npm run dev -- help
npm run dev -- init /path/to/repository
npm run dev -- bootstrap-preview /path/to/repository
npm run dev -- bootstrap /path/to/repository --allow-source-disclosure
npm run dev -- status /path/to/repository
```

Or build it first:

```bash
npm run build
node dist/cli/index.js help
```

## CLI workflow

```text
strellis init [repository] [--add-extensions ".erl,.hrl"]
strellis bootstrap-preview [repository]
strellis bootstrap [repository] --allow-source-disclosure
strellis bootstrap-status [repository]
strellis curate <patch-file> [repository]
strellis sync [repository]
strellis audit [repository]
strellis status [repository]
strellis structure [repository]
strellis grep <pattern> [repository] --in src --context-lines 2 --include-body
strellis symbols <file> [repository] --include-body
strellis trace <symbol or text> [repository] --direction incoming --depth 2 --include-body
strellis trace <symbol> [repository] --direction both --follow --include-body
strellis search-symbols <query> [repository]
strellis ask <query> [repository] --in src
strellis query-config [repository] --table Skill --id 101
strellis bridges [repository] --kinds hotfixes --target BattleUnit
strellis impact --files "<path>,<path>" [repository]
strellis mcp [repository] [--mode query] [--no-refresh]
```

The `curate` command consumes an explicit JSON patch. This is the first durable
seam for a future curator agent: the agent proposes operations, the domain layer
validates them, and only then does the canonical graph change.

`impact` says how much review a change needs, from what uses the changed files
and what they touch. It answers `must-review`, `verify`, or `fast`, each with
its reasons, and `fast` only when it could look at every changed file:

```text
$ strellis impact --files cs/Unit.cs
Impact review tier: must-review (1/1 indexed files).
  - Intersects 1 xLua hotfix override boundary(ies).
  - 1 external caller(s) depend on changed symbols.
  [hotfix:csharp-target-hotfixed] lua/skill.lua:L6 -> Game.Unit.Hit
  [caller:hotfixes] lua/skill.lua (lua/skill.lua:L6) -> Game.Unit.Hit
```

It also lists the files that only name what changed, as the type of a field or
in a string, and for a configuration table the code that reads it. For a
deleted file it lists what still uses it. Write a list of paths in quotes:
PowerShell splits it at the commas otherwise.

A `trace` of a class names the files that use it, through a member too, and
says how many there are:

```text
$ strellis trace Prices
Trace "Prices": 1 symbols, 0 edges.
Users of cs/Prices.cs#class:Game.Prices, by a reference to it or to a member: 4 references in 2 files.
  cs/Shop.cs · 3 · Of from Game.Shop.Buy L5; Tax from Game.Shop.Buy L5; Of from Game.Shop.Sell L6
  cs/Bill.cs · 1 · Of from Game.Bill.Total L5
Files that only name it: 1.
  cs/Catalog.cs:L5 · public System.Type Source = typeof(Prices);
```

A project keeps the list of file types that `strellis init` wrote for it.
After an upgrade that reads more types, `strellis status` names the ones that
the project does not list yet, with the command that adds them. It also names
the directories that hold source and are left out because of their name, such
as a feature called `Build`.

The full AI bootstrap is Agent-driven: preview the disclosure set, obtain user
approval, review every frozen source chunk, roll those summaries up per file,
page through the complete curation context, and apply an audit-clean graph
patch. See [AI bootstrap](docs/ai-bootstrap.md).

## MCP for coding agents

SemanticTrellis ships a local stdio MCP server. Build the project, then start it
for one fixed repository:

```bash
npm run build
node dist/mcp/stdio.js /path/to/repository
```

The server exposes curated graph search, graph neighborhoods, status, audit,
review queue access, incremental sync, and guarded curation. Canonical writes
require a validation token tied to the exact patch and current graph state.

An agent that only reads the repository can start the server with
`--mode query`. It then offers the nine read tools, declares no output schema,
and returns each result once, as text, which makes the tool list about
fourteen times smaller and halves every result for a host that forwards both
copies to its model. With `--no-refresh` it answers from the index as it is
stored, for a host that refreshes the index itself.

The disposable structural layer uses the TypeScript Compiler API for TypeScript
and JavaScript and the ast-grep Node API with a prebuilt Tree-sitter grammar for
C#, Python, and Lua; Erlang, Protocol Buffers, and CSV have small parsers of
their own. Python support includes `.py` and `.pyi`, packages, relative
imports, decorators, async and nested functions, and conservative dynamic
`invoke` edges. Lua support includes module tables, dot and colon methods,
anonymous callbacks, `require` imports, and calls into a C# host. Erlang
support includes functions by arity, records, macros, headers, and OTP
behaviours. References that cross a layer, which are xLua hotfixes, protocols
sent and handled, and configuration tables read, have kinds of their own.
Each file owns its symbols, parser
diagnostics, and unresolved references; unchanged contributions are reused by
stat-assisted content hashes. The index is a local SQLite database that
queries read through indexes instead of loading it into memory. Queries repair
stale deltas automatically, cache verified source within a fixed budget, decode
byte-order-marked source, and can return bounded context or complete symbol
bodies. `ask` combines IDF-weighted natural-language
ranking and query-aware eight-line source cruxes in one call; `--full` opts into
complete definitions. Call arity reduces safe overload ambiguity,
equivalent C# partial types resolve as one logical target, and a target-name
reverse index limits edge re-resolution to changed and affected files.

See [MCP integration](docs/integrations/mcp.md) for Codex and generic host
configuration.

## Agent skill

MCP is one way to give an agent these reads. The skill in
[`skills/semantic-trellis`](skills/semantic-trellis/SKILL.md) is another: it
teaches the agent which read answers which question and how to read a
repository with them, and the agent runs the CLI in its shell.

```bash
npm install && npm run build && npm link
cp -r skills/semantic-trellis ~/.claude/skills/    # or ~/.codex/skills/
```

Claude Code loads the skill when a task matches its description. Codex CLI
0.178 shows its model only the names of skills, so tell it in the `AGENTS.md`
of the repository when to use this one:

```text
For how code connects - who calls or reads something, what a change or a deleted
file affects - use the `semantic-trellis` skill before searching with `rg` or
opening files.
```

With that line Codex opened the skill at once in eight of eight sessions, and
without it in none of two.

The skill runs each read with `--agent`, which prints the text the MCP read
tool returns for the same input, from the same code:

```bash
strellis trace Session.Submit --agent
strellis trace Session.Submit --also Bridge.submit --agent
strellis grep "LOGIN_FAILED" --agent; strellis ask "retry after reconnect" --agent
```

For a protocol number or UI label, start with `strellis grep` in agent
mode. A matching file header can list functions to trace. Look for numeric
assignments in the returned source before searching again. Follow only the
missing steps of the requested path. See the
[read limits and result fields](docs/integrations/mcp.md#searching-text).

In a three-question regression test with Codex CLI, the latest local
build and ordinary search both covered all 36 facts. With trace guidance,
the local build used 54 model requests and 1.43 million tokens over nine
sessions, compared with 62 requests and 1.76 million tokens for ordinary
search. Five of nine pairs improved on both time and tokens. See
[ADR 0056](docs/adr/0056-evidence-for-agent-reads.md) for the other
controls and the separate test with tool choice left to the agent.

In an agent test on the 4,279-file C# and Lua repository, a session with the
skill named in the prompt cost what it costs with the MCP server and its
trace-first rule, or less: Claude Code 94,304 tokens against 97,135, Codex
195,590 against 222,806, at the same accuracy. See
[Agent skill](docs/integrations/skill.md) for the install per host, the
sandbox, and the test.

## Repository layout

```text
src/
  adapters/          Compiler and future provider implementations
  application/       Use cases and workflow orchestration
  cli/               Command-line adapter
  domain/            Stable graph and change-set rules
  infrastructure/    File system, hashing, and JSON persistence
  mcp/               Agent-facing MCP tools, resources, and stdio transport
  ports/             Interfaces for future AI and parser adapters
  structural/        Language-neutral contribution resolution and queries
docs/
  adr/               Architecture decision records
  architecture/      System and storage design
skills/
  semantic-trellis/  Agent skill that reads through the CLI
test/                 Domain and end-to-end tests
```

When SemanticTrellis initializes a target repository, it creates:

```text
.semantic-trellis/
  config.json         Versioned project policy
  graph.json          Versioned curated semantic graph
  local/
    snapshot.json     Disposable repository fingerprint
    review-queue.json Pending local review work
    structural-index.sqlite Disposable per-file symbols and references
    agent-bootstrap.json Resumable AI-review checkpoints and coverage
    projection-index.json Disposable unsupported hashes and projection status
```

Only `.semantic-trellis/local/` is ignored. The config and curated graph are
intended to be reviewed and committed.

## Documentation

- [Architecture overview](docs/architecture/overview.md)
- [Storage model](docs/architecture/storage-model.md)
- [Roadmap](docs/roadmap.md)
- [MCP integration](docs/integrations/mcp.md)
- [Agent skill](docs/integrations/skill.md)
- [AI bootstrap](docs/ai-bootstrap.md)
- [Artifact projections](docs/artifact-projections.md)
- [Contributing](CONTRIBUTING.md)

## Language policy

All repository content is maintained in English: source code, identifiers,
comments, documentation, configuration, tests, issue text, and commit messages.

## License

SemanticTrellis is licensed under the [MIT License](LICENSE). The npm package
remains marked private to prevent accidental publication during early
development.
