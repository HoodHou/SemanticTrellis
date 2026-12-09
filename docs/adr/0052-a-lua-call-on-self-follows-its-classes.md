# ADR 0052: A Lua call on self follows the classes of its table

- Status: Accepted
- Date: 2026-12-09

## Context

A Lua call on the receiver of a method, `self:attach(id)`, names no table.
It was resolved by name alone: the one declaration called `attach` in a scope
around the call, and otherwise the one in the repository. When two tables
declare a method of that name the call had no target (ADR 0035), although
the file says which is meant: the table of the method was made from another
table, and that table declares the method.

A benchmark on a private repository met the case. A class calls a method of
its base four times in one file, an unrelated class declares a method of the
same name, and none of the four calls had an edge. In one session of that
benchmark an agent that had the whole answer spent five more requests on
searching and reading the two files.

On a copy of that repository, 13,994 indexed files of which 5,119 are Lua,
59,052 calls are written on `self`. 26,860 of them had a target and 32,192
had none.

Lua has no class declaration. The files of that repository say that a table
is a class in these ways:

| Shape | Tables |
| --- | --- |
| `T = make("T", Base)`: a call given the table's own name, then a table | 2,151 |
| `T = make("T")`: a call given the table's own name alone | 256 |
| `T = make(Base)`: a call given one other table, and the file declares methods on `T` | 104 |
| `setmetatable(T, { __index = Base })` at file level | 0 |

Four functions of the repository make these tables. The fourth returns the
table it is given, so that a second file adds methods to a class. None of
their names is the product's to know.

## Decision

### Classes

- The Lua adapter reads a class from a file-level assignment of a call to
  one name, `T = make(...)`, also behind the guard `T = T or make(...)`.
- A call that is given the name of the table as its first argument, a string
  equal to `T`, says a class. Its second argument, when it is a name, is the
  base, and a dotted name is one. A second argument that is computed says no
  class. What comes after the second argument is not read.
- A call that is given exactly one argument, a name other than `T`, says a
  class with that base when the file declares a method with a receiver on
  the table, `function T:m()`.
- `require` says no class: it is an import.
- The adapter knows no function by name.
- A class is a symbol of kind `class` where it was a `variable`. A class
  with a base has an `extends` reference to it, marked as a Lua name.

### Calls

- In a method that is declared with a receiver on a class of its file, a
  call `self:name(...)` is marked with that class. A closure inside the
  method keeps the receiver. A function that binds `self` itself, as a
  parameter, a local, or a loop variable, does not, and neither does a call
  written `self.name(...)` or a function declared with a dot.
- Such a call is looked up in the class and then in its base, upward. The
  first table that declares a method of that name answers. Where its file
  declares the method twice, the last one is meant: a Lua table keeps the
  function that was assigned last. A table of that name in the file of the
  call is meant before one in another file: two files may each keep a class
  in a local of one name. Of several copies of a class the nearest is meant
  (ADR 0047). The arguments are not counted: a Lua function takes any
  number.
- The walk ends at a table that names no base, at a base that is not a class
  of the repository, and where a class comes round again.
- When no table of the chain declares the method, the call is resolved as a
  call on `self` was before: in the scopes around it, then by the one
  declaration of that name.
- A Lua class is not the target of a call that is written with a receiver.
  `view:Scale()` calls a method, never a class named `Scale`.

### Index

- The Lua adapter version becomes v5 and `RESOLVER_VERSION` 6. Every index
  extracts its Lua files and resolves its references once.
- The storage format does not change. The table of references holds the
  `extends` references, and the table of names that a file's references
  depend on holds the classes that its calls walked through.
- A file depends on each class name its calls walked. A class that changes
  its base, disappears, or appears resolves those files again, without
  parsing them. A method that is added or removed does so through its name,
  as before.

## Agent test

The three call-chain questions of ADR 0039 on the copy, three sessions each,
with the agent host of ADR 0038 and a rule that tells the agent to trace
first. One build read no class and ran on the index from before; the other
is this change. Both took two levels in a trace (ADR 0053).

| A session | Without classes | With classes |
| --- | --- | --- |
| Requests | 9.11 | 8.11 |
| Requests by question | 9.0, 7.7, 10.7 | 9.3, 6.0, 9.0 |
| Tokens | 295,961 | 260,573 |
| Traces | 10.0 | 10.4 |
| Text searches | 7.1 | 5.3 |
| Bytes of one trace | 4,408 | 5,025 |

The reference answers hold 36 facts over the nine sessions of a build. The
build without classes named every identifier and file of 34 and the build
with them of 35.

A session made one request fewer and searched text less: a trace now shows
the edge that a search had to find. The question of the benchmark's case is
the second: 11, 7, and 5 requests without classes and 7, 5, and 6 with them.
Sessions of one build differ by about 11%, so nine sessions a build show the
direction and do not settle the size.

## Alternatives considered

- Knowing the class function by name. Built first, with the name of the
  measured repository: it reads 2,212 of the 2,511 classes and puts the name
  of one project in the adapter. A setting for the name would have every
  project configure what its files already say.
- Leaving a call without a target when no table of the chain declares the
  method. Built first as well. On the copy 35 calls lost a target they had,
  each of them right: a method that a second file adds to the class, a
  method that the class function gives every object, a method that only the
  classes below declare.
- Reading a class from every call that is given one table. Without the
  methods, `count = tonumber(text)` at file level would be a class.
- Reading `setmetatable(T, { __index = Base })`. It is the language's own
  way to say a base. The measured repository has none at file level and 7
  inside functions, so there was no tree to measure it on. Not built.
- Counting the arguments of the call. Two declarations of one method in one
  file were told apart by their parameters before, which chose the right one
  by accident; the last declaration is the one that runs.
- Following the base in every language. C# and TypeScript have `extends`
  references and resolve a call through the types of its receiver. An
  unqualified call to an inherited method there is a separate change.

## Consequences

On the copy, with an index built from nothing before and after:

| | Before | After |
| --- | --- | --- |
| Lua tables that are classes | 0 | 2,511 |
| Of them with a base | | 2,255 |
| Calls on `self` with a target | 26,860 | 52,357 |
| Calls on `self` without one | 32,192 | 6,695 |
| Resolved references of all languages | 304,013 | 331,765 |
| References that several declarations answer | 104,049 | 78,558 |
| Full build | 109 s | 109 s |
| Index | 534 MB | 537 MB |

- 25,497 calls on `self` gained a target. 775 lead elsewhere than before:
  by name they had gone to the one other declaration, in a class beside the
  chain of the caller, and now go to the method of its base. None lost its
  target.
- The four calls of the benchmark lead to the method of the base class.
- The 109,188 Lua calls that are not on `self` lead where they led.
- Of the 6,695 calls on `self` that stay open, 6,351 name a method that no
  class of the chain declares and several other tables do. 6,114 of them
  call one helper that two class functions give the object they make: it is
  declared inside those functions, on a local, and in no class. 338 calls
  lie in tables that are not classes, and 6 name a method that no Lua file
  declares.
- The symbol id of such a table changes from `<path>#variable:<name>` to
  `<path>#class:<name>`.
- A method of a class near the root is now called from every class below
  it. One method of the root view class has 15,888 calls from 1,645
  functions where it had 7 calls. Over MCP a trace of it lists 30 symbols
  in 15,055 characters and counts the rest. The CLI lists all of them,
  10.9 MB, in half a second.
- Not covered: a method declared on a class of another file, unless the
  file says the class in the one-table shape; a method that the class
  function gives every object it makes; a call written `self.name(...)`; a
  call on a value that holds an object, as in `local view = Panel.New()` and
  `view:show()`; a base said with `setmetatable`.
