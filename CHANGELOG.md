# Changelog

## 0.21.0 - 2026-12-30

### Added

- A trace of a class says who uses it. `users` names the files that reference
  the class or one of its members, with the number of all of them, and the
  files that only name it. The callers of a class are its constructions and
  base classes, so a trace named none of the 667 files of a private C# project
  that use one static class. The CLI prints the users, and they are in the
  JSON of `strellis trace` and of `semantic_trellis_trace`. A `limit` other
  than the default lists as many files as it says. See ADR 0063.
- When no code reads a table by its name, `query-config` and `bridges` name in
  `types` the classes that carry the name, each with its users. The tables of
  that project are generated classes, and both reads returned empty lists for
  them. See ADR 0063.
- `strellis init`, `strellis structure`, and `strellis status` name the
  directories that hold files of an indexed type and are left out by their
  name alone, and say how to index them. The default name `build` hid 39
  source files of that project in directories called `Build`, without a word. A
  search without a hit counts such files in `excludedFiles`, and `symbols` and
  `impact` name the directory of a file that is left out. See ADR 0065.

### Fixed

- A pointer that is cast and followed, as in `ready ? *(int*)p : 0`, or an
  `#if` around a part of a statement, such as an `else if`, made the C# reader
  lose the namespace of a class and the members after it. In that project 41
  files lost a namespace or a type and 5 still do. 10,471 more references lead
  to a declaration, 8,940 of them to the base class of its tables. A statement
  is no longer taken for a function called `if`. See ADR 0064.
- An entry of `source.excludeDirectories` with a slash at its start, such as
  `/build`, is the directory in the root. It left out every directory of that
  name. See ADR 0065.
- `strellis init` writes no `.gitignore` in a tree that is not in Git, and says
  what to keep out of version control. See ADR 0065.

### Changed

- A trace of a class is longer by its users. For the 300 classes with the most
  users in that project the median is 18,859 characters, where it was 15,773,
  and for a random class 5,352, where it was 4,676. The tool list of query mode
  has 6,972 characters where it had 6,721.
- The first read after the upgrade reads every C# file again once. In that
  project, with 6,621 of them, this takes two minutes. A host that reads with
  `--no-refresh` gets the users of a class from the old index too, and what the
  C# reader had lost only after `strellis structure` has run.

## 0.20.0 - 2026-12-30

### Added

- `impact` also lists files that only name what changed. `mentions` has one
  line of code for each, and `totalMentions` counts them: the type of a field,
  a class in a table of names, a name in a string. For two changed files of a
  private C# and Lua tree it now names all 12 files that use them, where it
  named 8. A name in a comment alone no longer asks for a look. For a changed
  configuration table the callers include the code that reads it. See ADR
  0062.
- Every read of a configuration table that Lua keeps in `Config`, `Cfg`, or
  `Tables` is recorded, with the part that is read, as in
  `Config.ShopItem.prices`. The index of that tree now holds 2,258 reads, where
  it held 22. See ADR 0062.
- A trace of a name that nothing declares any more lists the lines that still
  write it, up to 20, in `mentions`. A deleted class was a miss without a hint
  before.
- `strellis bridges` and `semantic_trellis_bridges` take an `offset`.
  `omittedEntries` and `nextOffset` say when a list was cut: it stopped at 500
  entries without a word. `query-config` counts what it left out in
  `omittedTables`, `omittedRows`, and `omittedCodeReaders`.

### Fixed

- PowerShell passes an unquoted `--files a.cs,b.cs` on as `a.cs b.cs`, and
  `impact` took that for one path that nothing uses. `--files`, `--kinds`, and
  `--add-extensions` now take blanks between their values too.
- A configuration table is found by both spellings of its name, `shop_item` as
  its file and `ShopItem` as the code writes it, in `query-config`, `bridges`,
  and `impact`.
- A search of the configuration tables for a text or a row lists the tables of
  the rows it found. It listed up to 100 tables, whether they held a row or
  not. One such search went from 27,086 characters to 4,387, and from 117 ms
  to 6.
- A C# call through an alias, `using Items = Game.Tables.ShopItem;`, leads to
  the type behind the alias. In a private C# project 1,176 of about 2,200
  references through an alias now lead to a declaration, where 45 did.
- `new List<int>()` in C# led to any class `List` that the project declares
  inside of another class. In that project 5,353 links were wrong this way.
- For one file of a C# type that several files declare, `impact` lists what
  uses that part of the type, and no longer all that uses another part. When
  that file is gone, it lists the code that still names what was only there. It
  found nothing before.
- The documentation said that Codex loads the skill when a task matches. Codex
  CLI 0.178 shows its model only the names of skills. The README and
  `docs/integrations/skill.md` now give a line for `AGENTS.md`. With it Codex
  opened the skill at once in eight of eight sessions.

### Changed

- A change to a configuration table asks for `must-review` when code reads the
  table, as before. Because the readers are known now, 503 of the 549 tables of
  the private tree ask for it, where 49 did, and so do 143 of 880 Lua files that
  are made from such tables.
- The tool list of query mode has 6,721 characters where it had 6,489.
- The resolver version is 10. The first read after the upgrade resolves every
  reference again and reads every Lua and C# file again once. A host that reads
  with `--no-refresh` gets the answers of the old index, without a hint, until
  `strellis structure` has run.

## 0.19.0 - 2026-12-29

### Added

- `strellis impact --files <path,path>` and `semantic_trellis_impact` say how
  much review a change needs: `must-review`, `verify`, or `fast`, with the
  reasons. They look at what uses the changed files, at the xLua hotfixes,
  protocols, and configuration tables that the change touches, and at the
  curated nodes, invariants, and skills that own the files. `fast` is given
  only when every changed file could be examined as it is on disk and nothing
  uses or governs it. What still calls a deleted file, or a function that the
  change removed, is found by the name it uses. On 535 files of a private C#
  and Lua tree, each taken as a change of its own, 175 need review, 258 a
  look, and 102 are `fast`, in a median of 6 ms. See ADR 0060 and ADR 0061.
- Erlang files, `.erl` and `.hrl`, are indexed: modules, functions by arity,
  records, types, macros, headers, and OTP behaviours, with calls between
  modules. A trace takes `module:function/arity`. See ADR 0057.
- References that cross a layer by a name are recorded: an xLua hotfix that
  replaces a C# method, a protocol that Lua or Erlang sends or handles, and a
  configuration table that code reads. `strellis bridges` and
  `semantic_trellis_bridges` list them. Messages, enums, and services of
  `.proto` files are indexed. A project names its own functions for this, and
  the global Lua variables that stand for a C# type, under `structural` in
  its configuration. See ADR 0058.
- Configuration tables are indexed by row: `.csv` files, projections of
  workbooks, and Erlang data modules. `strellis query-config` and
  `semantic_trellis_query_config` find rows by table, id, or text and name the
  fields, the tables they refer to, and the code that reads the table. See
  ADR 0059.
- A trace, an outline, and an ask carry `curated` when nodes of the curated
  graph own the files they show: the nodes, their invariants, and the skills
  that govern them. A node takes optional `aliases`, which a search of the
  graph finds, and `skills`. See ADR 0060.
- `strellis mcp --no-refresh`, or `SEMANTIC_TRELLIS_NO_REFRESH=1`, serves
  reads from the index as it is stored, for a host that pools servers and
  refreshes the index itself. A search without a refresh also reads the text
  files outside the index that are nearest to the root, at most 2,000 files
  and 16 MiB, and says when it left some out. `strellis grep
  --include-unindexed` reads all of them.
- `strellis init --add-extensions .erl,.hrl` lists more file types in an
  existing project. `strellis structure`, `strellis status`, and a search
  without a hit name the types that could be indexed and are not listed.
  They are never added unasked, because the list also decides which files
  are put up for review and which an AI bootstrap may disclose. See ADR 0061.
- An entry of `source.excludeDirectories` that holds a slash, such as
  `tools/build`, is a path from the root of the repository.
- Trace related names in a single indexed read with MCP `also` or repeated
  `strellis trace --agent --also` options. The result maps names to focus
  symbols and shares one source budget across the whole call chain.
  See [ADR 0055](docs/adr/0055-group-related-trace-names.md).

### Fixed

- With `--no-refresh`, a trace, an outline, or an ask failed when it had to
  show source from a file that had changed or was deleted since the index was
  built. In a read-only sandbox they failed the same way, and so did every
  search that read such a file. They now answer with everything else and name
  the file in `staleFiles`; a search still reads the file as it is. The lines
  that name a symbol without callers were all missing when one of their files
  had changed, and a search in Chinese, Japanese, or Korean skipped such a
  file without a word. In a C# and Lua tree with every tenth file edited, 14
  of 90 traces failed and 38 more lost those lines. See ADR 0061.
- A file that Git reports as changed and that a scan leaves out, because it
  is deleted or over the size limit, made every read refresh the index: 70 to
  150 ms a read in a repository of two files, where a read of an unchanged one
  takes 2 to 6 ms. A read now judges a changed file by the rule of the scan.
- A change of `source.extensions`, `source.excludeDirectories`, or
  `source.maxFileBytes` went unnoticed until something else made the index
  stale. The next read that refreshes now scans again.
- `export … from`, `import x = require("…")`, `import("…")`, and
  `require("…")` in JavaScript and TypeScript were not recorded as imports,
  and `./ui` did not lead to `ui/index.js`. A trace of such a module did not
  show the files that load it.
- A string with a long run of escapes and no end could stop a build: 24
  escapes took 3 seconds and each further one doubled that.
- `--no-refresh` had no effect together with `--agent`.
- A client that checks results against their schemas rejected every read of an
  MCP server in full mode whose index cannot be written: no schema declared
  the `readOnlyIndex` that such a result carries.
- An argument after `--` was taken for an option when it began with a dash, so
  `strellis grep -- "-record(" <repository>` did not search for that text.
- Source excerpts now cite only the lines that fit the character budget.
  Traces, outlines and answers reuse the lines of a file within a read.

### Changed

- Agent searches prioritize named handlers, numeric dispatch sites and
  file descriptions. They list six hits per symbol by default, within
  6,000 characters of hits and 8,000 of optional source. Raise the limits
  explicitly for exhaustive reads. A trace can show same-file numeric
  assignments, local feature directives and evidence for numeric dispatch
  inside its existing source budget. Possible calls stay separate from
  resolved references.
  See [ADR 0056](docs/adr/0056-evidence-for-agent-reads.md).
- MCP grep instructions spell out literal matching and how to request a
  regular expression for alternatives.
- `strellis init` lists `.cjs`, `.csv`, `.erl`, and `.hrl` too in a new
  project. An existing project keeps its list; `strellis status` says what it
  leaves out.
- The full MCP server offers 31 tools where it offered 28, and query mode
  nine where it offered six. The tool list of query mode has 6,489 characters
  where it had 4,801.
- The structural cache schema is version 15 and the resolver version 9. Every
  index is rebuilt once.

## 0.18.0 - 2026-12-10

### Added

- An agent skill, `skills/semantic-trellis`, gives an agent the reads
  without an MCP server. It tells the agent when to use them, which read
  answers which question, and how to read a repository with them: trace
  first, send every command together, read the returned source before asking
  for more, cross a language boundary with a name the source shows, and
  answer once the source is enough. It names the mistakes seen in agent runs.
  Its references explain the fields of each result, the options, and how the
  curated graph is kept current. It writes nothing without the user's
  approval. Claude Code and Codex load it from their skill folders. In an
  agent test on four questions, eight sessions an arm, a session with the
  skill named in the prompt cost 94,304 tokens in Claude Code and 195,590 in
  Codex, where the MCP server with its trace-first rule cost 97,135 and
  222,806, at the same accuracy. Without its name the agents loaded the
  skill in 15 of 16 sessions and cost up to 1.6 requests more. See
  `docs/integrations/skill.md` and ADR 0054.
- `strellis grep`, `symbols`, `trace`, `search-symbols`, and `ask` take
  `--agent`. They then print one line: the text the MCP read tool of the
  same name returns for the same input, with its defaults. A trace goes both
  ways, two levels, with source, and a text that names no symbol is a miss.
  `strellis trace` takes `--limit` and `--no-body` with it. An `--agent`
  trace takes about 140 ms on a 962-file repository, about 105 ms of it to
  start Node.js.

### Fixed

- A read failed with "unable to open database file" on Windows, and with
  "attempt to write a readonly database" on Linux, where the folder of the
  index cannot be written, as in the read-only sandbox in which Codex runs
  an agent's shell commands: SQLite creates a shared-memory file beside an
  index in write-ahead-log mode for every reader. Such a read now opens the
  index as it is stored, does not check for changed files, and says
  `"readOnlyIndex": true`; the library sets `readOnly` on the build metrics
  and on a grep result. A build there says that the folder cannot be written.
  This needs Node.js 22.15 or later. See ADR 0054.
- A command run in a repository without `.semantic-trellis/config.json`
  failed with the bare `ENOENT` of that file. It now says that the
  repository is not a SemanticTrellis project and that `strellis init` makes
  it one. The error keeps its `ENOENT` code.

### Changed

- The compact views and the defaults of the read tools are in
  `src/application/agent-views.ts` and `src/application/agent-read.ts`,
  where they were in `src/mcp/`. The MCP server and the CLI call the same
  reads; what the server returns does not change.

## 0.17.0 - 2026-12-09

### Fixed

- A text search read every indexed file for every pattern: 440 to 490 ms for
  one name on a tree of 13,994 files. It now reads only the files that can
  match. The pattern, a fixed text or a regular expression, is read for a
  text that every match holds: a whole word, a part of a word of three
  characters or more, or two adjacent CJK characters. A vocabulary of the
  words of every file names the words that hold a part, and the term index
  names their files. The same searches take 13 to 25 ms there and return
  what they returned. A pattern with no such text reads every file as
  before. See ADR 0051.
- The outline of a file listed every symbol, so one call for a generated
  file could return hundreds of thousands of characters. An outline now has
  a budget of 40,000 characters. A symbol costs its name, its signature, and
  60 characters for the rest of its entry. An outline that does not fit is
  cut where the budget ends and says `omittedSymbols`, `omittedKinds`, and
  `nextOffset` before its symbols; `offset` goes on from there. See
  ADR 0050.
- The refusal of a file name that several files have listed every one of
  them. It lists eight and counts the rest.
- A Lua call on the receiver of a method, `self:name()`, was resolved by
  name alone and had no target when two tables declared a method of that
  name. The Lua adapter now reads a class from the call that makes a table:
  a call that is given the table's own name, as in
  `Shape = class("Shape", Figure)`, or a call that is given one other table
  when the file declares methods on the result. It knows no function by
  name. A call on `self` in a method of a class is looked up in the class
  and then in its bases, and a method that none of them declares is resolved
  as before. On a tree with 5,119 Lua files, 25,497 such calls gained a
  target, 775 lead to the method of the base where they led to a method of
  that name elsewhere, and none lost its target. On three call-chain
  questions an agent made 8.11 requests a session where it made 9.11, and
  5.3 text searches where it made 7.1. See ADR 0052.

### Added

- `strellis symbols` takes `--offset` and `--max-symbol-characters`, and
  says how many symbols of which kinds are left and where to go on.
- The library result of `getFileSymbols` carries `path`, `totalSymbols`,
  `offset`, `omittedSymbols`, and `omittedKinds`, and takes
  `maxSymbolCharacters`, at most 400,000.
- A reader of the index answers `sourceWordsHolding`: the stored words that
  hold a text.

### Changed

- An outline lists modules, types, functions, methods, and headings first
  and fields, properties, events, and variables after them, each part in
  file order. It was in file order throughout. A cut outline therefore
  leaves out data first.
- The words of a file include numbers and runs that start with a digit.
- A search answers for a file it does not read as that file was indexed, as
  a trace does. It no longer compares the hash of every file on every call.
- A Lua table that is a class is a symbol of kind `class` where it was a
  `variable`, and its id changes with its kind. A class with a base has an
  `extends` reference to it.
- The structural cache schema is version 14, the Lua adapter version v5, and
  the resolver version 6. Every index is rebuilt once. On that tree the
  index grows from 509 MB to 537 MB and a full build takes 109 seconds where
  it took 102.
- `semantic_trellis_trace` takes two levels when no `depth` is given, where
  it took one, and its description says so and says to use returned source
  before tracing a symbol again. An agent that got one level asked for the
  next in a request of its own: on three call-chain questions, nine sessions
  a build, a session made 8.11 requests where it made 9.89 and cost 260,573
  tokens where it cost 331,081, with the same answers. A trace is larger by
  an eighth and a session makes a fifth fewer of them. The CLI and the
  library keep a default of one level. See ADR 0053.
- The tool list is 75,003 characters in full mode and 4,801 in query mode,
  494 and 173 more than before: one sentence of the description, one input,
  and three output fields of the outline tool.

## 0.16.0 - 2026-12-09

### Fixed

- A search hit carried its whole line, so one search of a bundled or
  generated file could return megabytes. A hit now carries at most 240
  characters of its line, around the match, and says `truncated` when the
  line is longer. A search also has a budget for its hits,
  `maxHitCharacters`, 40,000 by default; the CLI takes
  `--max-hit-characters`. See ADR 0045.
- `direction` of the trace and graph tools and `--direction` of the CLI also
  take the words agents write for it: `in`, `callers`, `upstream`, and others
  for `incoming`; `out`, `callees`, `downstream`, and others for `outgoing`.
  The declared input is unchanged.
- A scan of a tree without Git read no ignore file, so a directory that the
  owners of the tree had excluded from their searches was indexed all the
  same. It now follows the `.ignore` and `.rgignore` files of the tree, as
  ripgrep does. With Git nothing changes. See ADR 0046.
- A bare type name, as in `new Settings()`, was resolved to a type of that
  name outside every namespace before the scopes around the reference were
  asked. The scopes are now asked first, as the languages do.

### Added

- A reference that several copies of one declaration answer resolves to the
  copy nearest to it: the one whose path shares the most directories with
  the file of the reference. Copies are declarations of the same kind, the
  same qualified name, and the same file name. Copies that are equally near
  leave the reference ambiguous, as before. See ADR 0047.
- The MCP server checks a watched tree beside the calls: once when it
  starts, and again every 15 to 20 seconds while calls keep coming, until a
  minute after the last one. A call no longer waits for the check that the
  watch rests on. See ADR 0048.
- The index holds the words of each file. The search for the lines that name
  a symbol without callers reads only the files that hold the name. See
  ADR 0049.

### Changed

- The structural cache schema is version 13 and the resolver version is 4.
  Every index is rebuilt once.
- The symbols that carry a value type have an index on it. The members that
  hold a type, which a trace without callers asks for, are read from it.
- The input schema of the search tool is 83 characters longer. The tool list
  is 74,509 characters in full mode and 4,628 in query mode.

### Notes

- Measured on a copy of the source files of a private repository without
  Git that holds a mirror of one of its projects, 16,217 files: with its
  `.rgignore` followed, 13,994 files are indexed. Edges went from 185,660 to
  304,013 and the references that find more than one declaration from
  306,168 to 104,049. No reference that had a target lost it. Without the
  ignore file the nearest copy alone gives 365,109 edges.
- In one process that watches that tree, as the MCP server does: the first
  call took 238 ms and takes 11 ms; a call after the check ran out took
  207 to 231 ms and takes 3 to 5 ms; a trace of a method without callers
  took 0.8 seconds for a rare name and 2 seconds for a common one, and takes
  20 ms and 35 ms.
- A walk of that repository itself enters 13,112 directories instead of
  42,542 and takes 0.63 seconds instead of 1.4 to 1.7.
- An agent test on that copy, Codex CLI at low effort, four questions, three
  sessions each: a session made 6.8 requests where release 0.15.0 made 7.8,
  used 213,100 tokens where it used 279,807, and took 43 seconds where it
  took 57. The question that asks for the callers of a method whose name
  many types declare went from 533,068 tokens a session to 342,257, and its
  sessions from 83 searches and reads to 19. Two of the four questions are
  unchanged. See ADR 0047.
- Not changed: the search tool and a trace that starts from a text still
  read every indexed file, and the outline of a file has no bound.

## 0.15.0 - 2026-12-09

### Added

- A trace says the line of each reference. Over MCP, `referencedBy` names a
  symbol as `<symbol>:<line>`, with every line where one symbol references
  another, up to four. The CLI prints the line behind each edge. See ADR 0044.
- A trace lists the members a C# call is made through. A method that is
  called as `session.Player.Bag.Clear()` lists `Player` and `Bag` in `through`,
  each with its file, its line, and its declaration: the edge is read from the
  types they are declared with. The walk is made again at query time, and
  nothing is stored.
- A function or method without resolved callers whose name is too common to
  search for answers with its `owner`, the class or table that declares it:
  the lines that name the owner, which of its other methods are referenced,
  each with one place, line, and text, and which are not.
- The library result of a trace has `through` and `owner`.

### Changed

- The lines that name a method without callers are also searched behind the
  fields, properties, and events that hold a value of its type, as in
  `recorder?.State`, not only behind the class. When no line writes the
  method so, `narrower` gives the search that found none.
- A reader of the structural index can list the members declared with a type
  and the references that edges were made from. The schema is unchanged, and
  no index is rebuilt.
- The description of the trace tool is 75 characters longer. The tool list is
  74,382 characters in full mode and 4,545 in query mode.

### Notes

- An agent test in a private repository asks whether two methods still have a
  caller, and for the proof where one has none. The sessions that trace first
  made 5, 4, and 4 requests, where they had made 7 each, and spent 101,744
  tokens a session, where they had spent 172,743. Their answers are the same.
  After the traces they made 8 searches and reads, where they had made 21.
- The three other questions of that test did not need the new fields. One
  made 5, 5, and 4 requests, where it had made 5, 5, and 6 two releases
  back, and searched once for the text of a call that a trace had listed,
  where it had searched 9 times. The other two made as many requests as
  before, and their tokens moved by less than two runs of one build differ.
- A trace of a method without callers and with a common name takes longer
  and returns more. In that repository, the median of 60 such C# methods went
  from 141 ms to 186 ms and their answer from 2,109 to 2,579 characters; of
  60 such Lua functions, from 212 ms to 311 ms and from 1,162 to 1,921
  characters. A trace with callers takes as long as it did.

## 0.14.0 - 2026-12-09

### Added

- A C# call made through members resolves. `session.Player.Bag.Clear()` is
  followed from each member to the type it is declared with, in whatever file
  declares it, and ends at the method of the last type. A call on a field that
  another file of a partial type declares resolves the same way, and so does a
  path that starts at a type, as in `Registry.Instance.Find()`. See ADR 0043.
- A C# field, property, or event carries `valueType`, the type it is declared
  with, in the library and in the JSON output of the CLI. The compact views of
  the MCP tools are unchanged.
- In a private repository of 700 C# files, 2,370 more calls have a target:
  33,425 of 50,130, up from 31,055. No call lost its target and none changed
  it.

### Changed

- The structural cache schema is version 12: a symbol stores its value type,
  and a table stores the names the calls of each file are made through.
  Existing indexes are rebuilt once.
- When the declared type of a member changes, or a member appears or goes
  away, the files whose calls are made through it are resolved again without
  being parsed.
- A C# receiver that its file declares without a usable type, as in
  `var made = Make(); made.Run()`, is recorded as `?` instead of its written
  name. It was unresolved before and stays so; the mark keeps it from being
  read as a member of another file.
- In C#, the names of `var (first, second) = ...`, of a property pattern
  `is { } value`, and of the clauses of a query hide a field of the same name.

### Notes

- An agent test in a private repository asked whether two methods still have
  a caller; the one caller of one of them is a call through a field. The
  trace now returns it. The sessions that trace first still made 7 requests
  each, and their tokens went from 186,820 to 172,743, which is inside the
  variation between two runs. What they spend is the proof that the other
  method has no caller, and an index does not shorten that.
- Not followed: a member that a base type declares, a value that a call or an
  index returns, a member whose type is a generic parameter, and an extension
  method.

## 0.13.2 - 2026-12-08

### Added

- `strellis trace <text>` and the library start a trace from a text. A query
  that names no symbol, as a protocol number, a command value, or a label, is
  searched as fixed text in the indexed source, and the trace starts from the
  first 6 symbols that hold it: one that is named after the text first, then
  a function or a method, then the one more symbols reference. Each is shown
  around its first line that holds the text. See ADR 0042.
- The result of such a trace carries `anchor`: the pattern that was searched,
  the count of matching lines, the count of symbols that hold one, and the up
  to 12 symbols that come after the focus, each with its first matching line.
  The CLI prints it. `anchor` is null for a query that names a symbol.
- A number inside a longer number does not match. A text that more than 12
  symbols hold starts a trace only from the symbols that are named after it;
  where none is, the trace stays a miss and lists the first lines.
- A search result reports `totalGroups`, the symbols that hold a hit whether
  their group is returned or not.

### Notes

- The MCP tool does not start a trace from a text; a query that names no
  symbol is a miss with suggestions, as before. It was built and tested: in
  an agent test in a private repository, six sessions that were told to trace
  a number or a text reached their first trace 1.2 requests sooner, made 9.3
  requests where sessions that search first made 8.5, and cost 16% more
  tokens for the same answers. Under the rule that says to search first, no
  session gave a trace a text.
- The instructions of the MCP server, its tool list, and its results are
  those of 0.13.1.

## 0.13.1 - 2026-12-08

### Changed

- The instructions of the MCP server say how to ask: "Send together every
  call you can already write, not one at a time." and "Answer once the
  returned source is enough." In an agent test in a private repository, six
  sessions that trace first made 8.0 requests where they had made 9.8 and
  cost 228,716 tokens where they had cost 272,561, with the same answers by a
  mechanical check. See ADR 0041.
- What an agent must read stands in the first 247 characters of the
  instructions. The host of that test shows its model 250 characters of a
  server's instructions, the last three of them dots, and no tool description
  before the first call. The instructions of query mode are 242 characters.
- The sentence about reading is shorter: "Use trace for a named symbol's
  callers, callees, and source, ask to find by meaning, grep for text."
- The integration guide gives the sentence about asking as a rule for the
  rule file of a host. With it in the rule the same test made 7.3 requests.

### Fixed

- In full mode the approval rule stands first in the instructions. Since
  0.12.4 it stood behind the sentence about reading, and a host that cuts the
  instructions showed its model "Never apply a p" of it.

### Notes

- The sentences were first appended to the instructions, where the host cut
  them in the middle. Six sessions with that build made 10.0 requests: an
  instruction behind the cut does nothing.
- What hosts other than the one of the test show of the instructions was not
  measured.

## 0.13.0 - 2026-12-08

### Changed

- Over MCP a trace says each symbol once. `trace.symbols` is in reading
  order, the focus first, and an entry holds its `source` and the listed
  symbols it is `referencedBy`, by kind of reference. The lists `focus`,
  `edges`, and `sourceContexts` are gone; `focus` is set on the entries the
  query named. A client that reads `structuredContent` by the old field names
  has to follow.
- A symbol in `referencedBy` is named by its qualified name, the end of its
  id, which a trace accepts as a query. Two listed symbols with the same
  qualified name are named by their id, and so is a file.
- An entry gives its `signature` only where its source does not show the
  declaration, and its source gives `lines` only when it is not the whole
  symbol.
- The 39 traces of an agent test in a private repository, asked again, say
  the same symbols, references, and source in 162,119 characters instead of
  228,337, 29% fewer. A symbol costs 240 characters outside its source where
  it cost 583. In a repeat of the agent test the agent made as many requests
  as before, 9.8 in a session, wrote every query as a name, and missed none.
  See ADR 0040.
- The CLI and the library return the complete result as before.

## 0.12.9 - 2026-12-08

### Added

- `strellis trace --follow`, and the library option `followChain`: a trace
  takes `--depth` levels and then follows the chain, callers of callers
  upward and callees of callees downward, until it ends, 8 levels are walked,
  or it has reached more symbols than it lists. It lists 30 symbols, at most
  12 of them from past the depth. With `--include-body` a followed chain is
  as long as its source budget: past the depth, a symbol is listed only with
  its source.
- The first line of `strellis trace --follow` says how many levels were
  followed and how many symbols were reached and are not listed.
- The library option `calleeLines` gives the symbols a trace reaches downward
  their own share of lines.

### Notes

- The MCP trace tool is unchanged and does not follow the chain. With
  following as its behavior, an agent in a private repository stopped asking
  for the next level of a chain the index holds, 5 such traces where there
  had been 11, and made as many requests as before: 11.0 in a session against
  9.8, where the sessions that do not call the tool went from 7.8 to 8.7.
  The same traces returned 37% more characters. See ADR 0039.

## 0.12.8 - 2026-12-08

### Changed

- A trace of a class or a table lists its members: functions and methods
  first, 40 unless told otherwise, with a count of the rest. A class whose
  returned source is whole does not list them again. Over MCP they come under
  the path of their file, in the form of a file outline.
- A trace whose callers were asked for and that finds no resolved reference to
  its focus lists the lines of text that name it, outside its own
  declarations. This finds a property that is only read, a method that is
  handed over by its name in a string, and a class that a table of names
  refers to. A name that is on more than 40 lines is searched again behind
  the class or table that declares it. The lines are text, not edges, and are
  returned in a field of their own with the regular expression that was
  searched. See ADR 0038.
- In a private repository, 12 of the 16 traces that had come back empty in an
  agent test now return members or such lines. A search takes 70 to 160 ms on
  4,273 files and is not run when a trace finds a caller. In a repeat of the
  agent test no dead end was followed by a text search any more; the number
  of requests in a session did not change.
- The CLI `trace` command prints the members and the mentions, and its JSON
  output carries `members` and `mentions`.

## 0.12.7 - 2026-12-01

### Fixed

- A trace finds a symbol written as `Table:method`, as the end of its
  qualified name (`Api.Handle` for `Game.Host.Api.Handle`), or as an id whose
  name leaves out the namespace. Each of these missed before and cost an
  agent another call.
- A Lua call that passes fewer arguments than a Lua method declares resolves
  to that method. Before, the method was ruled out by its argument count, and
  a C# method of the same name could be taken instead: 857 such edges for one
  name in a private repository. A reference now prefers a declaration in its
  own language.
- A call through a member, `self.view.run()`, no longer resolves to a method
  of the calling declaration that shares the name.

### Changed

- The index records a version of the rules of resolution. When it differs, the
  next refresh resolves every file again without parsing any. See ADR 0037.

## 0.12.6 - 2026-12-01

### Changed

- A Lua call on a type of the C# host resolves to the C# declaration. In a
  file that names xLua's `CS` table, the Lua adapter follows a host type
  through locals, fields of a table, and what a function returns, and
  qualifies a call on such a value with the type. In a private repository the
  edges from Lua into C# went from 1,607 to 1,821, and a trace from a Lua
  button handler now reaches the C# method behind the bridge.
- A qualifier may name the language of its target, as in
  `cs::Game.Host.Api.Request`. The target is then looked for among the
  declarations of that language only, so a call on a host type never resolves
  to a Lua table of the same name.
- A call into the host carries no argument count: the binding layer returns
  `out` parameters as results.
- A global variable is not followed, and a file that does not name the host
  table is extracted as before.
- The Lua extractor version advances, so an existing index parses its Lua
  files again on the next refresh. See ADR 0036.

## 0.12.5 - 2026-12-01

### Changed

- A C# call on a local, a parameter, a field, or a property resolves through
  the type that name is declared with in the same file. `session.Submit()`
  with `Session session` declared nearby now has an edge to `Session.Submit`.
  `var` takes its type from a construction or a cast. A value of a generic
  parameter is called through the one type it is constrained to. On 700 C#
  files of a private repository the resolved calls went from 22,120 to
  31,055.
- A C# call made with `?.` is recorded; it was dropped before.
- A name reaches declarations of its own language only, except that Lua
  reaches C#. Before, a C# call such as `Mathf.Lerp` could resolve to a Lua
  module of the same name; 455 such edges are gone from the same repository.
- The C# extractor version advances, so an existing index parses its C# files
  again on the next refresh. See ADR 0035.

## 0.12.4 - 2026-12-01

### Changed

- A trace in both directions follows callers upward and callees downward and
  no longer walks back from a callee to its other callers. A depth-2 trace
  that reached 176 symbols through one shared helper now returns the 6 on the
  chain. `incoming` and `outgoing` are unchanged.
- Source of a trace comes in reading order: the focus first, then its nearest
  callers and callees in turn. Before, it came in path order and a small
  budget could leave the focus out. A symbol connected by imports alone gets
  no source.
- Over MCP, `semantic_trellis_trace` now returns source by default, follows
  both directions, and lists at most 30 symbols, nearest first; `limit`,
  `includeBody`, `direction`, and `maxSourceCharacters` change that. A long
  caller is cut to 30 lines around the line of its reference. The result says
  in `omittedSymbols` how many symbols it left out.
- The tool description and the server instructions say which question a trace
  answers. See ADR 0034.

### Added

- An edge carries `line`, the line of its reference.
- `traceProjectStructure` takes `focusLines`, `neighborLines`, and
  `maxSymbols`, and its result has `omittedSymbols`. The CLI defaults are
  unchanged.

## 0.12.3 - 2026-12-01

### Changed

- On Windows, for a repository without Git, the MCP server watches the
  directories a scan enters. While the operating system reports no change
  since a check found the index fresh, a read is answered without checking the
  indexed files; a change is seen by the next read. A read with stale repair
  on 16,145 indexed files went from about 200 ms to between 1.3 and 11.6 ms.
- The watch is a witness: a read still checks the tree itself every thirty
  seconds, and a check that finds a change the watch did not report retires
  the watch for the life of the process.
- `SEMANTIC_TRELLIS_WATCH=0` turns the watch off. With Git, on other
  platforms, in the CLI, and in the library nothing changes unless a caller
  asks with `watchStructuralChanges`.

## 0.12.2 - 2026-12-01

### Added

- `strellis-mcp <repository> --mode query` and `strellis mcp --mode query`
  start the MCP server for an agent that only reads. It registers the six read
  tools, declares no output schema, and returns each result once, as text. The
  tool list shrinks from 69,997 to 4,161 characters. The environment variable
  `SEMANTIC_TRELLIS_MCP_MODE` sets the same mode. The default is unchanged.
- The server entry points reject an option or a mode they do not know instead
  of ignoring it.

## 0.12.1 - 2026-12-01

### Fixed

- With Git, a long-running process now finds a source file created in a
  directory that held no indexed file: a directory with only subdirectories,
  with only files that cannot be indexed, or with nothing in it. Since 0.10.2
  a server that had already seen a clean tree kept answering from the old
  index until some other change made it ask Git. A new process was not
  affected.
- With Git, a `.gitignore` rewritten in place is noticed on the next read.
- Without Git, a read now finds a new source file. Before, a file created
  anywhere stayed out of the index until an indexed file changed, in a new
  process as well, and a requested refresh skipped its scan. In a tree of at
  most 768 directories the next read finds the file. In a larger tree it is
  found about one walk of the tree later when it is created near indexed
  files and at most ten walks later otherwise: 5.1 s and 28 s on a generated
  tree of 41,802 directories, 1.1 s and 2.0 s at 3,302 directories.

### Changed

- The freshness stamp reads every directory a source scan would enter and
  digests the names of its subdirectories and indexable files, instead of
  comparing the modification times of the directories that hold indexed
  files. With Git, a file that cannot be indexed no longer makes the next
  read ask Git.
- With Git, a tree of more than 768 directories is not stamped, because
  reading it costs as much as Git status or more; every read of such a tree
  asks Git. A warm read costs more: on generated repositories it went from 10
  to 12 ms at 160 files in 57 directories, from 86 to 104 ms at 1,800 files
  in 761 directories, and from 158 to 205 ms at 4,000 files in 3,302
  directories.
- Without Git, a scan stamps the tree it walks and the index header stores
  the stamp. The header row is optional and the structural schema stays
  version 11; an existing index is scanned once to record it.
- Without Git, a read of an unchanged tree starts no Git process and opens
  the index once instead of three times, and a refresh no longer asks Git for
  a repository state. A warm read went from 39 to 11 ms at 57 directories,
  from 96 to 93 ms at 761, from 171 to 133 ms at 3,302, and from 191 to
  148 ms at 41,802.
- Without Git, a tree of more than 768 directories is walked at most once in
  ten times the duration of a walk, and the first read of a process walks it:
  0.2 s at 3,302 directories and 2.4 s at 41,802. See ADR 0028.
- Without Git, the read that builds the index reports the files it parsed,
  as it already did with Git. Before, its build metrics said that nothing was
  parsed, so the MCP read tools left out `refreshed` for that read.
## 0.12.0 - 2026-12-01

### Changed

- The MCP read tools `file_symbols`, `trace`, `grep`, `symbol_search`, and
  `ask` return compact results, and the text of every tool result is JSON on
  one line. A symbol is its id, its lines, and its signature; a trace lists
  the callers of each target once; a file outline is smaller than its file.
  The output schemas of these five tools changed. The CLI and the library
  return the complete results as before.
- The structural cache schema is version 11. Existing indexes are rebuilt once.
- Symbol search finds a text of three characters or more through a trigram
  index instead of reading every symbol row. Results are unchanged.
- A question in Chinese, Japanese, or Korean reads only the files that contain
  one of its two-character terms. Results are unchanged.
- A pass over many files, such as a grep of the whole repository, no longer
  evicts the source cache, so a repository larger than the cache budget keeps
  part of it cached between passes.
- The two benchmark reports under `benchmarks/reports/` are in English.

### Notes

- A first build is slower by about a tenth and the index file is about a third
  larger, for the two new indexes.
- A SQLite build without the FTS5 module keeps working: search reads every row
  and every file, as before.

## 0.11.2 - 2026-12-01

### Changed

- A structural refresh scans only the files a language adapter reads. Other
  files that match the source policy, such as plain JSON or YAML, are no longer
  read and hashed by every refresh. `filesDiscovered` in the build metrics now
  counts the scanned files, so it equals `filesSupported`.
- Without Git, the scanner lists up to 16 directories and reads the metadata
  of up to 32 files at a time instead of one after another. The scan result is
  unchanged.
- A build commits the rows of up to 64 parsed files, and the resolved targets
  of up to 64 files, in one transaction instead of one transaction per file.
  A build that fails still stores the files it had parsed.
- New projects exclude `.svn` and `.hg` directories by default. An existing
  `.semantic-trellis/config.json` keeps its list; add the two names by hand.

### Fixed

- Without Git, a file deleted while the repository is scanned no longer fails
  the scan; it is treated as absent.

## 0.11.1 - 2026-11-30

### Changed

- A read that finds the index stale passes its probe, including the Git
  state, to the refresh it starts. One new file used to cost three Git status
  calls and now costs one.
- After another commit is checked out, a refresh hashes the paths that differ
  between the two commits and the paths Git reports as changed, instead of
  every file.
- A source scan filters by extension before reading file metadata. A
  repository inventory still reads every artifact.
- When a document changes, only code files whose literals resolve differently
  are reloaded from the index. A document edit that changes no catalog name
  reads no code file.
- A build yields to the event loop once 256 KiB of source has been parsed or
  25 ms have passed, instead of after every file.
- Regular-expression grep tests the whole text of a file before splitting it
  into lines, when the pattern cannot match or look across a line break.

## 0.11.0 - 2026-11-30

### Changed

- The disposable structural index is one SQLite database,
  `.semantic-trellis/local/structural-index.sqlite`, read through indexes. No
  process loads the whole index any more, so heap no longer grows with the
  number of symbols, references, or edges. On generated C# repositories of
  3.6 to 28.5 MB, heap after a first build went from 73-363 MB to 36-59 MB, and
  what still grows is the bounded source cache. A 57 MB repository builds
  within a 200 MB heap limit that 0.10.6 exhausts at 14 MB. See ADR 0024.
- Node.js 22.13 or newer is required. The index uses the SQLite module built
  into Node.js, so no package is added.
- Structural cache schema is version 10. Older local indexes are discarded and
  rebuilt once, and `structural-index.jsonl` and `structural-index.json` are
  removed. The first sync after upgrading has no earlier structural state, so
  it labels changed files `symbol-signature-changed`.
- A build holds one file's source and contribution at a time and replaces only
  the rows of changed files. An interrupted build resumes: stored files whose
  hash still matches are not parsed again.
- Grep reads sources in small batches and keeps only the groups it can return,
  instead of holding every source file for the whole call. The source scan
  for Chinese, Japanese, and Korean questions reads files the same way.
- Host configuration examples no longer pass `--max-old-space-size`; the
  server needs no raised heap limit.
- `buildStructuralIndex` still returns `index`, but it is read from the
  database on first access. Query functions accept a reader as well as an
  in-memory index, and `withStructuralIndex` opens one for a read.

## 0.10.8 - 2026-11-30

### Changed

- C#, Python, and Lua extraction walks each syntax tree once instead of once
  per node kind, reads declaration signatures from a bounded prefix of the
  source, and reads each node's range once. Extraction is about two to three
  times faster on real repositories. Symbols, references, and diagnostics are
  unchanged, so extractor versions and existing indexes stay valid.
- The projection adapter splits a sidecar into lines once per file instead of
  once per symbol.

## 0.10.7 - 2026-11-30

### Added

- Ask and symbol search match questions written in Chinese, Japanese, or
  Korean against source text. Two-character terms found in a symbol's body or
  in the comment directly above its declaration add to its score, and such
  hits report `source` in `matchedFields`. Questions in other scripts are
  ranked as before and read no source.

## 0.10.6 - 2026-11-30

### Fixed

- Structural builds yield to the event loop after each parsed file, so native
  parser memory is released during a build instead of accumulating until it
  ends. A build no longer blocks other MCP requests.
- Overlapping calls that find the index stale run one build instead of one
  build per call, and no longer race while replacing the index file.
- The verified source cache is bounded to 64 million characters with
  least-recently-used eviction and drops entries for missing files.

### Changed

- The disposable structural index is stored as newline-delimited records in
  `structural-index.jsonl`, written and read as a stream. Its size is no longer
  capped by the maximum string length. Structural cache schema is version 9;
  older local indexes are discarded and rebuilt, and the legacy
  `structural-index.json` is removed on the first save.
- Host configuration examples start the server with
  `--max-old-space-size=8192`, raising the Node.js heap limit from about 4 GB
  to 8 GB for large repositories.

## 0.10.5 - 2026-10-16

### Added

- Copyable MCP configuration for Cursor and Claude Code, plus the first-review
  and daily sync-to-curate host workflow.

## 0.10.4 - 2026-10-16

### Changed

- Shorten MCP server instructions and tool descriptions to the operating rules.
- Shorten this repository's curated-node summaries.

## 0.10.3 - 2026-10-16

### Added

- `review_context` returns a `draftPatch` that clones curated nodes affected
  by signature changes, cross-file reference changes, additions, and removals.
  The draft does not mark those paths reviewed.
- Cross-file reference changes include curated nodes from both files.

### Changed

- Full-audit recommendation counts only changes that need semantic judgment.
  Implementation-only edits and pure file moves stay below the threshold.

## 0.10.2 - 2026-10-16

### Changed

- Warm structural reads compare indexed file and directory timestamps and skip
  Git status when that stamp is unchanged.
- Ask's one-hop slots prefer domain implementations over infrastructure loaders.

## 0.10.1 - 2026-10-16

### Changed

- A clean Git tree reuses the structural index without scanning the repository.
- Ask's one-hop crux prefers a callee in another file.
- Grep omits test groups when a production match exists.
- The default bootstrap chunk size is 20,000 characters.
- Generated lockfiles are left out of bootstrap summaries, review items, and
  unclassified-source audit findings.
- `review_context` returns structural deltas by default and reports how many
  unclassified bootstrap items were omitted.

## 0.10.0 - 2026-10-16

### Added

- Structural review deltas on sync items: implementation-only,
  symbol-signature-changed, cross-node-reference-changed, and file-moved.
- `review_context` returns changed symbols, cross-file reference deltas,
  affected curated nodes, and a candidate patch for pure moves and
  implementation-only edits.
- Ask attaches up to two direct callee cruxes and up to two curated-node
  summaries inside the source budget.
- Grep `symbolKinds` filtering, with test paths and synthetic test callbacks
  ranked below production symbols.
- Token-split inverse-document-frequency scoring for curated-graph search.
- Markdown heading, table, and link extraction, plus `.strellis.json` sheet,
  field, and row-id extraction.
- `references` edges from Markdown links and from code literals that uniquely
  name a document or projection symbol.
- A single-chunk bootstrap fast path that returns source and structural
  symbols together and accepts one file summary for both coverages.

### Changed

- Disposable structural cache schema is version 8. Older local indexes are
  discarded and rebuilt.
- Sync refreshes structural contributions before writing the review queue.

## 0.9.0 - 2026-09-01

### Added

- Complete Git-visible unsupported-artifact inventory in bootstrap preview and
  a pageable MCP listing.
- Strict schema-versioned `.strellis.json` and `.strellis.md` projection
  formats with original path, SHA-256, media type, producer, omissions, and
  warnings.
- Projection validation tokens bound to the source hash, normalized content,
  exact target, and existing target contents.
- MCP tools for unsupported listing, projection status, read-only validation,
  and guarded registration.
- A disposable projection index with stat-assisted hash reuse and per-source
  stale detection.

### Changed

- Bootstrap start and completion now reject stale, invalid, orphaned, or
  now-native projection sidecars.

## 0.8.1 - 2026-08-19

### Added

- AST-backed Lua extraction through the prebuilt ast-grep Tree-sitter grammar.
- Lua module tables, local and nested functions, dot and colon methods,
  function assignments, labelled callbacks, variables, fields, `require`
  imports, and dynamic invokes.
- Lua module resolution for dotted require paths, direct files, unique source
  roots, and `init.lua` packages.
- Same-file qualified-target preference and lexical prefix fallback for common
  module-table and `self:method()` call chains.

## 0.8.0 - 2026-08-19

### Added

- AST-backed Python and Python stub extraction through the prebuilt ast-grep
  Tree-sitter grammar.
- Python classes, functions, async and nested functions, methods, constructors,
  properties, decorators, inheritance, imports, and dynamic invocation facts.
- The language-neutral `invoke` reference kind for calls that may target either
  callable symbols or classes without speculative construction inference.
- Absolute, relative, source-root-suffix, and `__init__` Python module
  resolution.
- Python encoding-cookie decoding and default exclusions for virtual
  environments, type-checker caches, test caches, and `__pycache__`.

### Changed

- Structural cache schema is version 7.

## 0.7.0 - 2026-08-19

### Fixed

- Definition-impact propagation now compares resolution-relevant symbol identity
  sets, so implementation-only edits re-resolve only their changed file.
- Source decoding recognizes UTF-8, UTF-16LE, and UTF-16BE byte-order marks for
  structural extraction, verified source reads, and Agent bootstrap chunks.
- Curation tokens bind the exact review entries selected by `mark-reviewed`, so
  a newer same-path delta cannot be cleared by an older approval.

### Added

- One-call natural-language `ask` retrieval for CLI and MCP with path scoping,
  ranked symbols, curated attribution, and bounded verified source bodies.
- Conservative call-arity metadata and overload filtering for TypeScript,
  JavaScript, and C# structural resolution.
- Conservative coalescing of same-kind, same-qualified-name C# partial type
  declarations during reference resolution.

### Changed

- Natural-language symbol ranking uses query-local IDF and weighted term
  coverage instead of fixed common-word scoring alone, adds a small callable
  prior, and de-emphasizes test paths unless the query expresses test intent.
- `ask` defaults to a clean top-4 and query-aware eight-line cruxes under a 4k
  source budget; full bodies remain available explicitly.

## 0.6.0 - 2026-08-18

### Added

- Automatic stale structural-index repair for CLI and MCP read tools.
- In-process parsed-index and verified-source caches for long-lived Agent hosts.
- Git revision, dirty-path, untracked-path, and stat-assisted freshness probes.
- Persisted target-name reverse references and per-file resolution metrics for
  affected-file-only edge maintenance.
- Observable resolved, unresolved, ambiguous, and unknown-receiver counts.
- Natural-language structural symbol search with signature, incoming-degree,
  and curated-provenance ranking.
- Bounded grep context, symbol bodies for grep/symbols/trace, match columns and
  lengths, fair importance-ranked truncation, and trace miss suggestions.
- Stable synthetic symbols for labelled and unlabelled call callbacks.
- Fixed-search defaults and a guard for common catastrophic regular expressions.

### Changed

- Structural cache schema is version 5.
- CLI structural reads now trust and repair the cache by default; `--refresh`
  remains available for explicit full refresh and `--no-refresh` disables repair.
- Reference IDs use owner-local semantic ordinals rather than source line and
  column positions.
- Locked-node documentation now distinguishes identical upserts from changes.

## 0.5.0 - 2026-08-18

### Added

- AST-backed C# structural extraction through the ast-grep Node API and
  prebuilt Tree-sitter C# grammar.
- C# symbols for namespaces, classes, interfaces, structs, records, enums,
  delegates, methods, local functions, constructors, destructors, operators,
  properties, fields, and events.
- C# references for using directives, inheritance, interface implementation,
  invocations, and object construction.
- Scope-first and unique-qualified-suffix reference resolution for partial-type
  and same-type call chains.
- Per-file non-fatal parser diagnostics and aggregate diagnostic metrics.

### Changed

- Licensed SemanticTrellis under the MIT License.
- Structural cache schema is version 2 and invalidates older disposable indexes.
- Structural MCP, CLI, and AI-bootstrap rollups report parser diagnostics.

## 0.4.0 - 2026-08-18

### Added

- Agent-driven full-repository AI bootstrap over MCP.
- Read-only source-disclosure preview with file, byte, extension, largest-file,
  and suspicious-path inventory.
- Explicit source-disclosure approval before any source chunk is returned.
- Frozen snapshot chunk planning with resumable content-hash checkpoints.
- Chunk-summary and file-rollup submission stages with confidence, producer,
  model, risk, evidence, and responsibility fields.
- Structural symbols and references included in file rollup context.
- Paginated curation context for Agent-generated semantic graph patches.
- Audit-clean graph-digest completion gate and unchanged-summary reuse after a
  new snapshot.
- Nine MCP tools covering preview, start, status, source batches, summary
  checkpoints, curation context, and completion.

### Changed

- `strellis bootstrap` now starts or resumes the complete Agent AI-review
  workflow instead of stopping after file inventory.
- File inventory remains an internal prerequisite and the bootstrap workflow is
  resumable across Agent sessions.
- General project status now distinguishes a repository inventory snapshot from
  completed AI bootstrap.
- Cache-only structural grep rejects source whose bytes no longer match the
  indexed contribution instead of risking stale symbol attribution.

## 0.3.0 - 2026-08-18

### Added

- Git-aware repository discovery with a filesystem fallback.
- Per-file structural contributions with source hashes and extractor identities.
- TypeScript and JavaScript extraction through the TypeScript Compiler API.
- Symbol-aware structural grep with curated semantic attribution.
- File-symbol and bounded incoming/outgoing trace queries.
- Four MCP tools for structural refresh, grep, file symbols, and trace.
- Enforced locked curated nodes; modification or removal now requires the
  explicit `overrideLocked: true` patch intent.

### Changed

- TypeScript 7 remains the project compiler while the runtime parser uses the
  `typescript-compiler` npm alias pinned to the stable TypeScript 5.9 Compiler
  API.
- The self-curated graph now models language adapters and the structural index
  as stable semantic nodes.

## 0.2.0 - 2026-08-18

### Added

- First-class local stdio MCP server using the official TypeScript SDK v2.
- Eight agent tools for status, graph neighborhoods, search, review state,
  audit, delta sync, patch validation, and guarded patch application.
- Three MCP resources for status, the canonical graph, and the review queue.
- Validation tokens bound to the exact patch and current graph digest.
- In-memory and real stdio MCP integration tests.
- Codex and generic MCP host configuration documentation.

### Changed

- Added the `strellis mcp` command and `strellis-mcp` binary.
- Added graph neighborhood and semantic node search domain services.
- Extended the self-curated graph with the MCP agent adapter.

## 0.1.0 - 2026-08-18

### Added

- Initial modular TypeScript foundation.
- Canonical curated graph and disposable repository snapshot boundaries.
- File-level init, bootstrap, sync, curate, audit, and status workflow.
- Self-curated project graph, architecture documentation, tests, and CI.
