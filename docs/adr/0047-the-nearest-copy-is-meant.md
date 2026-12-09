# ADR 0047: Of several copies of a declaration, the nearest is meant

- Status: Accepted
- Date: 2026-12-09

## Context

A reference is resolved by name. When more than one declaration answers and
nothing tells them apart, the reference has no target (ADR 0035, ADR 0043).

A repository may hold some of its source twice: a second project that
mirrors the first, a vendored copy of a package, a tool that keeps a copy of
the files it works on. ADR 0046 lets the owners of a tree without Git name
such copies in an ignore file. A repository with Git has no such file for
this purpose, and a copy that somebody still works in cannot be ignored at
all.

On the copy of a private repository that ADR 0046 measures, after its ignore
file removed one mirror, 28,418 declarations were still declared again under
the same kind, the same qualified name, and the same file name in another
directory, and 181,573 references found more than one declaration.

Trying the rule below showed a second fault, which the copies had hidden. A
bare type name, as in `new Settings()`, was looked up outside every
namespace before it was looked up in the scopes around the reference. While
the type outside was declared in several copies, that lookup was ambiguous
and the scopes decided. With one copy left it was unique, and the type that
the language means, the one nested in the class of the reference, lost to
it.

## Decision

### Copies

- Declarations are copies of one another when they have the same kind, the
  same qualified name, and the same file name. The parts of a partial type
  lie in files of different names, and so do two unrelated declarations that
  share a name.
- Among the declarations that could be the target of a reference, a copy is
  dropped when another copy lies nearer to the file of the reference: its
  path shares more directories with that file, counted from the root.
- Copies that are equally near all stay. The reference is then as ambiguous
  as it was.
- The rule is applied where a target is chosen among candidates,
  `selectUnique`, after the checks of kind, language, and arguments. Every
  way of resolving uses it: a qualified name, a member path, a scope, a
  name alone.
- A reference from another language into copies that are equally far from it
  stays ambiguous. A Lua file is as far from one copy of a C# project as from
  the other.

### Scopes before the global namespace

- A reference whose qualifier is the bare name itself is looked up in the
  file of the reference, then in the scopes around the reference from the
  innermost outward, and only then outside every namespace.

### Indexes

- `RESOLVER_VERSION` becomes 4. Every index resolves its references once
  more; no file is parsed for it.

## Alternatives considered

- Preferring a declaration in the same top-level directory. The first
  directory is often not the project: both projects of the measured tree lie
  one and two levels down, next to shared tools.
- Reading project files to learn which copy a file is built against. That is
  exact, and it is a parser for each build system. Directories say the same
  for a mirror, and a tie stays unresolved.
- Treating any two declarations of one qualified name as copies. Two files
  that declare the same method are an error or a conditional build, and
  choosing one by its path would hide that.
- Choosing the nearest copy only where the lookup would otherwise fail. A
  partial type that is declared in two copies resolved to the part whose id
  sorts first, which was the far copy for half of the references. The rule
  has to hold wherever a target is chosen.
- Keeping the order of lookups and accepting the 13 references that moved
  to a global type. They moved because a wrong lookup had become possible.

## Consequences

Measured on the copy of ADR 0046, 13,994 files with its ignore file:

| | Before | After |
| --- | --- | --- |
| Edges | 226,489 | 304,013 |
| References that found more than one declaration | 181,573 | 104,049 |

- 77,524 references gained a target and none lost one. All but 878 of them
  lead into the project that their own file is in.
- 263 references changed their target. 93 moved to a nearer copy of the
  declaration they already had. The other 170, all constructions, moved by
  the scope rule from a type outside every namespace to a type of that name
  in a scope around the reference; for 118 of them that type is declared in
  the file of the reference.
- Resolving the 13,994 files again took 17 seconds.

The same index without the ignore file, 16,217 files:

| | Before | After |
| --- | --- | --- |
| Edges | 185,660 | 365,109 |
| References that found more than one declaration | 306,168 | 126,719 |

- 179,449 references gained a target, none lost one, and 1,899 changed
  theirs: to the copy next to them, or to the type in their own scope. A
  tree with Git, which has no ignore file to name its copies, gains what
  this table shows.
- A reference between two files that share no directory beyond those the
  copies share gets no help, and neither does a name that many unrelated
  types declare. The references that still find more than one declaration
  were not classified.
- A copy that differs from its original is still a copy by this rule. A call
  resolves to the declaration next to it, which is the one it is built with.

## Agent test

The four questions of ADR 0044 were asked on the copy with the mirror, of
sessions that trace first: Codex CLI 0.173.0 at low effort, three sessions a
question. "Before" is release 0.15.0, which indexes all 16,217 files.
"After" is this release as a whole: it follows the ignore file (ADR 0046),
resolves by this record, and answers as ADR 0045, 0048, and 0049 say. A
session costs its requests, about 25,400 tokens each.

| Question | Requests before | Requests after | Tokens a session before | Tokens a session after |
| --- | --- | --- | --- | --- |
| The callers of a method whose name many types declare | 10, 12, 11 | 8, 10, 10 | 533,068 | 342,257 |
| A call from Lua into C# and its branches | 9, 9, 9 | 6, 6, 8 | 275,909 | 200,435 |
| Whether two methods still have a caller | 7, 7, 7 | 7, 8, 7 | 203,542 | 203,770 |
| Two levels of callers of one function | 4, 4, 4 | 4, 4, 4 | 106,710 | 105,938 |
| All twelve sessions | 7.75 | 6.83 | 279,807 | 213,100 |

- A session took 43 seconds where it had taken 57, and the twelve used 24%
  fewer tokens.
- Before, 43 of the 53 traces of these sessions found more than one
  declaration for what they asked. After, 3 of 44 did.
- The first question is the one the mirror cost most. Before, the trace
  found both copies of the method and no caller of either, because every
  call found two declarations; it listed 2 lines that name the method among
  5,257 that hold its name. The sessions then made 83 searches and reads
  each, which returned 600,000 characters. After, the trace lists 15
  callers, and the sessions made 19 searches and reads, which returned
  105,000 characters. The 11 callers that the smaller corpus of ADR 0044 did
  not hold were each checked against their line: every one calls the method
  on a value declared with the type.
- The second question made 7 traces a session where it had made 12. Before,
  30 of its 37 traces found two declarations; after, none of 22 did.
- The third question made as many requests as before. One of its two types
  is declared a second time under another namespace in a directory of tools.
  That is not a copy by this rule, the name alone finds both, and the
  sessions trace both: those are the 3 traces above.
- These sessions cost more than those of ADR 0044, which ran on a part of
  the tree without its tests and tools: 15 callers are more to list than 4.
- A mechanical check of the answers finds every identifier and file of 61 of
  66 reference facts before and of 60 after. The check of cited lines does
  not apply here: the copy is newer than the corpus the reference lines were
  taken from.
