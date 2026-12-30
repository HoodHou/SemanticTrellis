---
name: semantic-trellis
description: Use before grep or reading files whenever a repository has a `.semantic-trellis/` folder and the question is about how its code connects - who calls a function or method, who uses a class, what a function calls, what a change would affect one or two levels up, how much review it needs, which code handles a feature, message text, or protocol number, or what a configuration table holds and which code reads it. Also use when the user names SemanticTrellis or strellis. Runs the `strellis` CLI, whose trace returns a function with its callers, its callees, and their source in one command, for C#, Lua, Python, Erlang, TypeScript, and JavaScript.
---

# SemanticTrellis

SemanticTrellis keeps an index of every symbol in a repository and every
reference between them that it could resolve. One `trace` returns a function
together with its callers and callees two levels out and their source, which
otherwise takes a search and several file reads per level. On a 4,279-file C#
and Lua repository, agents that traced first used about 30% fewer tokens and
half the tool calls for answers of the same quality.

Every read prints one line of JSON with `--agent`. Run the commands from the
repository root; each also takes the path of the repository, after its query
where it has one.

## Setup

Start with the read the question needs. It is also the check that the CLI
works; do not spend a request on checking first.

- **`strellis` is not found:** tell the user that the CLI is installed from a
  clone of SemanticTrellis with `npm install`, `npm run build`, and
  `npm link`. Do not install it without asking.
- **"is not a SemanticTrellis project":** ask the user before running
  `strellis init`. It adds a versioned config and an empty curated graph to
  the repository, and in Git a `.gitignore` entry for the index. When it names
  directories that are not indexed, pass that on.
- **The first read is slow:** it builds the index, tens of seconds on a few
  thousand files. Every later read reparses only the files that changed.
- **`"readOnlyIndex": true`:** the read ran where it cannot write the
  repository, as in a read-only sandbox. It answered from the index as last
  built, so files changed since then are not seen. Where the index is missing
  or the result is out of date, ask the user to run `strellis structure`
  where it can write, and read files directly meanwhile.
- **`staleFiles`:** these files changed after the index was built, and the
  read could not refresh it. Except in a grep, their source is missing from
  the result, and the lines given for them can be off. Open them directly.
- **`unlistedFiles`, or "No .erl file is indexed":** the project was set up
  by a version that did not read this file type yet. Search those files
  directly, and tell the user that `strellis init --add-extensions ".erl,.hrl"`
  indexes them. It changes the versioned config, so ask before running it.
- **`excludedFiles`, or "No file in src/Build is indexed":** the project keeps
  directories of such a name out of its index, and these hold source. Search
  them directly. Tell the user that `source.excludeDirectories` in
  `.semantic-trellis/config.json` names them, in any letter case: without the
  name they are indexed, and those that should stay out are listed by path,
  such as `tools/build`. Ask before changing that file.

## Which read answers which question

| You have | Run first |
|---|---|
| A function or method name | `strellis trace <name> --agent` |
| A class name: which files use it or its members | `strellis trace <name> --agent`, then read `users` |
| Only a description, message text, protocol number, config key, or UI string | `strellis grep "<exact text>" --agent`, then trace the symbols it names |
| A concept with no literal text to search for | `strellis ask "<words>" --agent` |
| A file whose contents you need to see | `strellis symbols <path> --agent` |
| A configuration table: its rows by id or text, and the code that reads it | `strellis query-config --table <name> --id <row id> --agent`, or `--query "<words>"` |
| A configuration table that is a class, as one generated from a workbook | `strellis trace <class> --agent`: `users` are the files that read it |
| One side of a protocol, a table name, or a C# method that Lua may replace | `strellis bridges --target <name> --agent` lists who sends, handles, reads, or replaces it |
| Changed or deleted files: what uses them, and how much review they need | `strellis impact --files "<path>,<path>" --agent` |
| Words that should rank symbol names | `strellis search-symbols "<words>" --agent` |

A name can be an id from an earlier result (`<path>#<kind>:<qualified name>`),
a qualified name, the end of one (`Session.Submit`), a Lua method with its
colon (`Proxy:Send`), or an Erlang function (`login:handle/2`). A trace needs a
name: a text that names no symbol is a miss, so search text with grep. For a
name that nothing declares any more, a trace lists the lines that still write
it. Where no code reads a table by its name, `query-config` and `bridges` name
in `types` the classes that carry it, with the files that use them. Keep the
quotes around a list of paths or kinds: PowerShell splits it at the commas
otherwise.

## How to read a repository

1. **Trace first when you have a name.** A trace goes two levels both ways:
   callers upward and callees downward, the focus with up to 120 lines of
   source and every other symbol with up to 30, about three file reads in all.
   Start with one name. If another endpoint is already known and still
   missing, use `strellis trace View.onClick --also Bridge.submit --agent`
   so shared symbols and source appear once. Add up to seven names.
2. **Send together every command you can already write.** Put them in one
   shell call, separated by `;`. What a session costs grows with the requests
   it makes far more than with the size of the results.
3. **Keep each result whole.** A read prints one line of JSON that its budget
   already bounds: a trace carries at most 8,000 characters of source. Do not
   pipe it through `head`, `cut`, or `Select-Object`. A cut line loses the
   source at its end and sends you back to the files, one request at a time.
4. **Read the returned source before asking for more.** For a missing
   condition in a known file, read the relevant lines. Trace again only for
   a missing relationship. Send independent follow-ups together.
5. **Check the boundary between languages.** Follow a resolved edge into the
   host when the trace shows one. For a dynamic bridge or a handler registered
   by name, take the missing endpoint from the source and search for it on
   the other side.
6. **Check the evidence in the current result.** A grep can show
   `callables` for a file header. A trace can include numeric assignments
   in `source.assignments` and local feature flags in `source.directives`.
   Check any `dispatchCandidate` against its source before citing a dynamic
   call. Read only missing lines, such as a branch the trace cut.
7. **Answer once the returned source is enough.** Do not spend a request
   confirming what you have already read. Cite repository-relative paths and
   line numbers from the results.

## Mistakes to avoid

- **Raising the budgets to read everything at once.** Agents that raised
  `--max-source-characters` or `--depth` still read the files afterwards and
  spent about 30% more. Keep the defaults and trace the next name instead.
- **Following a look-alike.** A repository can hold two modules with similar
  names and different jobs. Check that the chain you followed connects to the
  entry point you started from before you describe it.
- **Concluding that nothing calls a symbol.** No `referencedBy` means no
  resolved reference. Read `mentions`, the lines that name the symbol, and
  `owner`, how its class is used: a call through a string, reflection, or an
  untyped receiver shows up there.
- **Taking the callers of a class for its users.** `referencedBy` holds what
  names the class itself, such as a construction. Code that calls one of its
  methods is in `users`, with the number of all files; a higher `--limit`
  lists more of them.
- **Taking no hits for no such text.** A search reads indexed files only.
  JSON and YAML are never indexed: add `--include-unindexed` to search them.
  `unlistedFiles` counts files of a type that the project does not list, and
  `excludedFiles` those in directories that it leaves out by name. No option
  of a search reads either, so search them with another tool.
- **Treating a common name as one symbol.** A trace of a name that several
  symbols carry sets `ambiguous` and covers all of them. Trace the id of the
  one you mean.

## Reference

- [references/results.md](references/results.md) explains the fields of each
  read's JSON, such as `referencedBy`, `mentions`, `owner`, and `omittedSymbols`.
- [references/options.md](references/options.md) lists the options of each read.
- [references/maintenance.md](references/maintenance.md) covers keeping the
  curated graph current: sync, review, patches, and audit. Read it before you
  change anything under `.semantic-trellis/`.
