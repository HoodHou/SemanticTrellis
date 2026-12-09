# ADR 0043: Follow a C# call through the declared types of members

- Status: Accepted
- Date: 2026-12-09

## Context

ADR 0035 resolves a C# call made on a name whose declaration names its type:
`session.Submit()` is recorded as `Session.Submit`. It left out a call made
through a member, `session.Player.Bag.Clear()`, for a stated reason: the
adapter sees one file, the member is declared in another, and the index held
no type for a member.

An agent test showed what that costs. Four questions that each give a
function name were asked in a private repository, three sessions for each
question with plain search and three with the rule to trace first, 24
sessions in all. On three questions every session that traced first cost
less than every session that searched: 27%, 45%, and 17% fewer tokens. The
fourth question asks whether two methods still have a caller. One has none.
The other has exactly one, and that call is made through a field of a local.
The index had no edge for it, the trace answered that nothing leads to the
method, and the sessions went on to search as if they had not traced: 7
requests where plain search made 6.3, and 7% more tokens.

The index of that repository holds 50,130 C# call references in 700 files.
31,055 were resolved. Of the unresolved calls, 18,280 are written with a
receiver. The declared type of every field and property was read from the
declaration texts in the index, and each of those calls was followed with
them:

- about 1,850 calls go through one or more members of a local or a parameter;
- 366 are made on a field that another file of a partial type declares;
- about 250 start at a type, as in `Registry.Instance.Find()`, or at a member
  of the enclosing type that the same file declares;
- following base types as well adds 4.

Most of the rest are calls on types outside the repository.

## Decision

- The C# adapter records the type a field, a property, or an event is
  declared with, as `valueType` of the symbol. It is read like the type of a
  receiver in ADR 0035: a nullable, pointer, or `ref` type gives the type
  inside, generic arguments are dropped, and a predefined type, an array, a
  tuple, and `var` give none.
- The adapter keeps the members after a receiver. A receiver whose
  declaration names its type is written as that type, as before, and the
  members follow it: `Session.Player.Bag.Clear`. `?.` reads like `.`. A call,
  an index, or a cast anywhere in the receiver ends it, and such a call stays
  as written.
- A receiver that the file declares without a usable type is written as `?`
  where the call would otherwise read as a path of names: `?.Append` for
  `var journal = Open(); journal.Append()`. The resolver now reads a first name
  that the file does not declare as a member declared in another file, or as
  a type. A local is neither, and the written name could not say so.
- More declarations hide a field of the same name: the names of
  `var (first, second) = ...`, of a property pattern `is { } value`, and of
  the `from`, `let`, `join`, and `into` clauses of a query.
- `this.member` followed by more members stays as written. The resolver
  starts from the enclosing type. Where it cannot follow, the call is matched
  as ADR 0037 left it.
- The resolver follows a path when no declaration has the name the call is
  written with.
  - The first name is a member of a type around the call, innermost first, as
    the language reads it. A member is found by its qualified name, so the
    file that declares it does not matter. Otherwise the shortest leading run
    of names that names a type is that type.
  - Each further name leads to the declared type of the member of that name,
    or to the type of that name nested in the current one.
  - The call is the declaration of the called name in the last type, chosen
    by the rules every call is chosen by: kind, argument count, and the
    parts of a partial declaration.
  - A type is found by name, as in ADR 0035. Every type of the name is
    followed, and the path counts only when all of them end at one
    declaration. A step that could mean more than 8 types is not followed.
  - A path stays inside one language, and only a language whose adapter
    records value types is followed. That is C#.
- The structural cache schema is version 12.
  - The symbol table has a column for the value type.
  - A new table holds, for each file, the names its calls are made through.
  - A definition is told apart by its value type as well as by its kind and
    id. When a declaration changes, the files whose calls are made through
    its name are resolved again, like the files that reference the name. No
    file is parsed for it.
- The version of the resolution rules is 3 and the C# extractor is `v6`. An
  existing index is rebuilt once.

## Alternatives considered

- Reading the type of a member from its signature text when a call is
  resolved. It needs no storage change. A signature is cut at 320 characters
  and carries attributes and initializers, and it would be parsed again at
  every lookup. The adapter has the syntax tree; it reads the type once.
- A reference of a new kind from a member to its type. A trace of a type
  would list every member that holds one, which changes what agents receive
  for a question that did not ask for it. Rejected.
- Following a path in the adapter. It sees one file; ADR 0035 said so.
- Following base types to an inherited member. The resolver would need the
  base list of a type from another file. It adds 4 calls in the measured
  repository. Left out.
- Following what a call returns, `Find().Run()`. It needs the return type of
  a method. Left out; the same column can hold it.
- Resolving an unknown receiver by a method name that is unique. ADR 0008
  rejects that: it invents edges.
- Resolving every file of the language again whenever a member changes. It
  needs no table. A routine sync after an edit that adds one field would
  resolve 700 files. The table of names makes it the files that use the name.
- Leaving a local without a usable type as written. In a partial type whose
  other file declares a field `journal`, `var journal = Open();
  journal.Append()` would then resolve through the field.

## Consequences

Measured on the repository above: 4,273 files, 700 of them C#.

| | Before | After |
| --- | --- | --- |
| C# calls resolved, of 50,130 | 31,055 | 33,425 |
| Edges of the whole index | 109,892 | 112,262 |
| References without a target because the receiver is unknown | 60,234 | 57,864 |
| Members that carry a value type, of 18,555 | | 6,235 |
| Rows of names that calls are made through | | 6,707 for 592 files |
| Size of the index file | 153.1 MB | 153.7 MB |
| Time of a full build, one run each | 26.1 s | 26.6 s |

- 2,370 calls gained a target, compared reference by reference with the old
  index. No call lost its target and none changed it.
  - 1,847 start at a local, a parameter, a field, or a property that the file
    declares, 1,810 of them with one member after it.
  - 365 are made on a member that another file of a partial type declares,
    and 11 go on through further members.
  - 147 start at a type.
- Every one of the 2,370 was checked against the declaration text of the
  last member on its path: it names the type that declares the target.
- A first version lost 10 targets, and both causes are fixed. A pointer of
  unknown type, `pointer->Run()`, had been matched by name and stays so. The
  grammar reads an assignment to what a call returns, `Find(first, second) =
  value`, as a declaration of `first` and `second`; only a tuple after `var`
  declares names.
- 512 calls are written with `?`. They were unresolved before.
- The trace of the method from the agent test now lists its one caller.
- Six sessions asked that question again, three with plain search and three
  with the rule to trace first. All six answers were correct and complete.
  - The sessions that trace first made 7 requests each, as they had, and
    cost 172,743 tokens on average, down from 186,820. Plain search cost
    178,822 that day and 174,936 before. Two runs of one build differ by
    about 11%, so this is no measured saving.
  - The first request now returns the caller. The requests after it are
    about the other method, which has no caller: the question asks where its
    type is held and which of its members are called, and a trace that finds
    no reference does not prove that there is none. The sessions search for
    that as before.
  - The gain of this change is the edges. A question whose cost is the proof
    that nothing calls a method does not get cheaper by them.
- What stays unresolved: a member that a base type declares, a value that a
  call or an index returns, a member whose type is a generic parameter, and
  an extension method. Two types of one simple name are both followed; where
  both end at a declaration the call is ambiguous and stays unresolved.
- A name that the grammar does not show as declared, as in a list pattern,
  still reads as a member of the enclosing type. ADR 0035 had the same limit
  for a field of the same file.
- A symbol that carries a value type shows it in the library and in the JSON
  output of the CLI. The compact views of the MCP tools do not carry it.
