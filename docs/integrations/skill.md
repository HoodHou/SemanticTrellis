# Agent skill

`skills/semantic-trellis` is an agent skill: a `SKILL.md` and three reference
files that teach an agent how to read a repository with SemanticTrellis. The
agent runs `strellis` in its shell, so no MCP server has to be configured.
Claude Code, Codex, and other hosts that read `SKILL.md` folders can load it.
Codex has to be told when; see [Codex needs a line](#codex-needs-a-line).

The reads run with `--agent`, which prints the text the MCP read tools
return for the same input, from the same code. The skill and the server give
an agent the same results; they differ in how the agent reaches them. See
[ADR 0054](../adr/0054-an-agent-skill-reads-through-the-cli.md).

## Install

1. Put the CLI on the path, from a clone of this repository:

   ```bash
   npm install
   npm run build
   npm link
   ```

   `strellis version` then prints the version.

2. Copy the skill folder to where the host reads skills:

   | Host | Folder |
   |---|---|
   | Claude Code, one project | `<project>/.claude/skills/semantic-trellis` |
   | Claude Code, every project | `~/.claude/skills/semantic-trellis` |
   | Codex, one repository | `<repository>/.agents/skills/semantic-trellis` |
   | Codex, every repository | `~/.agents/skills/semantic-trellis` or `~/.codex/skills/semantic-trellis` |

   ```bash
   cp -r skills/semantic-trellis ~/.claude/skills/
   ```

   ```powershell
   Copy-Item -Recurse skills/semantic-trellis "$HOME/.claude/skills/"
   ```

   A symbolic link keeps the skill in step with the clone where the host
   follows links.

3. Allow the agent to run `strellis` in its shell if the host asks for
   permission per command.

4. In the repository to read, run `strellis init` once. It adds a versioned
   `.semantic-trellis/config.json` and an empty curated graph. The index lives
   in `.semantic-trellis/local/`. In a Git repository `init` adds that folder to
   the `.gitignore`; under another version control system, keep it out
   yourself. `init` also names directories that hold source and are not
   indexed because they are called `build`, `Library`, or the like, and says
   how to change that. The first read builds the index. A repository that an
   older version set up may not index every file type that this one reads;
   `strellis status` names those types with the command that adds them.

Ask the agent who calls a function in that repository. It should load the
skill and run `strellis trace <name> --agent`.

## Codex needs a line

An agent opens a skill when it sees that a task matches the description of the
skill. Claude Code shows its model that description. Codex CLI 0.178 shows only
the name, `semantic-trellis`, and with nothing else to go by it searched with
`rg` instead. Codex does show its model the `AGENTS.md` of a repository, so put
a line there:

```text
For how code connects - who calls or reads something, what a change or a deleted
file affects - use the `semantic-trellis` skill before searching with `rg` or
opening files.
```

In a private C# and Lua tree eight sessions with this line were asked about two
changed files, a deleted one, and a table. All opened the skill in their first
request and used the read that fits the question. Two of them had the line in
the 73-line rule file of a real project. Of two sessions without it neither
opened the skill. See
[ADR 0062](../adr/0062-a-read-answers-for-what-is-only-named.md).

Two other ways work too. Name the skill in the prompt, or start Codex with
`--disable omit_skill_descriptions`, which brings the descriptions of all
skills back.

Take care with rules that name other tools for a search: an agent follows them
and leaves the skill alone.

## In a read-only sandbox

Codex runs an agent's shell commands in a sandbox, which can be read-only.
There `strellis` cannot write `.semantic-trellis/local/`, so a read answers
from the index as it was last built, without checking for changed files, and
says `"readOnlyIndex": true`. A symbol added since the last build is then a
miss. Where a read needs the text of a file that changed since, it answers
without that text and names the file in `staleFiles`; a grep searches the file
as it is. Build the index, and refresh it after changes, outside the sandbox:

```bash
strellis structure
```

A host whose sandbox lets the agent write the workspace, such as Codex in
`workspace-write` mode, keeps the index current by itself. Reading the index
in a read-only folder needs Node.js 22.15 or later.

## What the skill tells the agent

- When to use it: a question about how code connects, in a repository with a
  `.semantic-trellis/` folder or where the user names SemanticTrellis.
- Which read answers which question: trace for a name, grep for a literal
  text, ask for a concept, symbols for a file outline, query-config for a row
  of a table and for the code that reads it, bridges for the other side of a
  hotfix or a protocol, and impact for changed and deleted files.
- How to read: trace first, send every command it can already write in one
  shell call, read the returned source before asking for more, cross a
  language boundary with a name the source shows, read files only for what
  the index cannot show, and answer once the source is enough.
- The mistakes to avoid: raising the budgets, following a look-alike module,
  taking no resolved caller for no caller or no hit for no such text, and
  tracing a common name as if it were one symbol.

The references explain the fields of each result (`references/results.md`),
the options of each read (`references/options.md`), and how to keep the
curated graph current (`references/maintenance.md`).

## Skill or MCP server

| | Skill | MCP server |
|---|---|---|
| Results | The same text | The same text |
| What the host needs | A shell the agent may use, and `strellis` on the path | The server configured |
| Cost when not used | The skill's one-line description, or its name and the line in `AGENTS.md` | The tool definitions, with every request |
| A read | A process, about 140 ms on a 962-file repository, about 105 ms of it to start Node.js | A call to a running server |
| Several reads at once | Commands in one shell call, separated by `;` | Tool calls in one message |
| Rules for the agent | `SKILL.md`, read when the task matches | Server instructions, which a host may cut short |
| Curated graph | `strellis curate` after the user approves the patch | Validate, approve, then apply with a token |
| First full review | Not covered: it discloses source and runs through the server | Supported, with the user's approval of the disclosure |

An agent test on the 4,279-file repository of the README's benchmark ran the
skill against the server with its trace-first rule, eight sessions an arm,
every answer graded against reference facts:

| | Tokens a session | Requests | Accuracy |
|---|---|---|---|
| Claude Code, server and rule | 97,135 | 4.50 | 0.992 |
| Claude Code, skill named in the prompt | 94,304 | 4.38 | 1.000 |
| Claude Code, skill not named | 131,065 | 6.12 | 0.995 |
| Codex, server and rule | 222,806 | 6.62 | 1.000 |
| Codex, skill named in the prompt | 195,590 | 6.50 | 1.000 |
| Codex, skill not named | 226,134 | 7.50 | 1.000 |

Without its name the agents found and loaded the skill in 15 of 16 sessions,
at the cost of a request or two for looking around first. That was with Codex
0.173, which still showed the description. A prompt or rule file that tells the
agent which tools to use keeps it from the skill: with the benchmark's own
prompt, which names the agent's file tools, neither agent ran `strellis`. See
[ADR 0054](../adr/0054-an-agent-skill-reads-through-the-cli.md).

## Keeping the skill in step

`test/cli-agent-mode.test.ts` compares each `--agent` read with the MCP tool
of the same name. A change to a read tool's defaults changes the CLI option
with it, because both call `src/application/agent-read.ts`. A change to the
rules in the server's instructions or the tool descriptions belongs in
`SKILL.md` too.
