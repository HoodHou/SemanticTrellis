# ADR 0035: Resolve C# calls through the declared type of the receiver

- Status: Accepted
- Date: 2026-12-01

## Context

ADR 0008 chose syntactic binding for C# and left the type of a variable
receiver out: `session.Submit(command)` was recorded with the qualifier
`session.Submit`, which names nothing, and stayed unresolved. A trace then
stops at the first method that hands its work to an object it holds.

Measured on a private repository, 700 C# files with 49,854 call references:

| Calls | Total | Resolved |
| --- | --- | --- |
| No receiver | 15,079 | 14,275 |
| One name before the method | 29,828 | 7,737 |
| A longer chain | 4,884 | 66 |

Most of the middle row is a call on a local, a parameter, a field, or a
property, and the declaration of that name states its type a few lines away
in the same file. A call written with `?.` was not recorded at all.

A second finding came with the first attempt. A call resolves by qualified
name against every symbol of the repository, whatever its language. Of the
calls that did resolve, 455 were C# calls such as `Mathf.Lerp` drawn to a Lua
module of the same name. Qualifying a call on a `List<int>` with `List` added
461 more, to a Lua table called `List`.

## Decision

- The C# adapter reads the type each name is declared with: fields,
  properties, parameters, locals, loop variables, and names declared in
  patterns, `out` arguments, `catch` clauses, `using` and `for` headers. `var`
  takes its type from a construction, a cast, or `as`, and from nothing else.
- A call whose receiver is such a name, or `this.` followed by one, is
  recorded with the qualifier `Type.Method`. It then resolves like a call
  written on the type, by the rules that already exist. Nothing else about the
  reference changes, and the stored format does not change.
- A name is looked up from the innermost declaration around the call outward:
  the method or accessor, the enclosing local functions and methods, then the
  types. `this.name` looks only in the types.
- A name whose type cannot be told stops the lookup: `var` from a call, a
  lambda parameter without a type, an array, a predefined type, a tuple. It
  hides an outer declaration of the same name instead of borrowing its type.
- One scope may declare a name twice, in blocks that do not overlap. Which
  one a use means is not followed; the type counts only when every declaration
  of the name in that scope agrees.
- A value of a generic parameter is called through the one type the parameter
  is constrained to. With several constraint types, or none, the call is left
  as written.
- A call made with `?.` is recorded.
- A name reaches declarations of its own language only. Lua is the exception:
  inside a C# host it reaches C# declarations by name, through the binding
  layer of the host. References from code to documents are not names and are
  unaffected.
- The extractor version of the C# adapter advances, so an existing index
  parses its C# files again on the next refresh.

## Alternatives considered

- Storing the receiver type in a new field of a reference. It needs a new
  storage format, and the qualifier already is "what the call is made on, as
  well as the adapter can tell".
- Resolving every unknown receiver by the unique name of the method. ADR 0008
  rejects that; it invents edges.
- A Roslyn sidecar. ADR 0008 gives the reasons against it, and they hold.
- Following the type of a member across files, as in `Host.Current.Submit()`.
  The adapter sees one file. It needs declared member types in the index,
  which is a storage change of its own.
- Leaving generic types out, so that `List<int>` is never qualified with
  `List`. A repository's own generic types would be lost, and a non-generic
  name collides across languages just the same. The collision is a fault of
  resolving across languages, so it is closed there.
- Keeping resolution across every language. No C#, TypeScript, or Python
  compiler binds a name to a declaration in another language; such an edge was
  always a coincidence of names.

## Consequences

Measured on the repository above, the same 700 files.

| | Before | After |
| --- | --- | --- |
| Call references recorded | 49,854 | 50,130 |
| Calls resolved | 22,120, of them 455 to Lua | 31,055, none to Lua |
| One name before the method, resolved | 7,737 | 16,601 |
| Edges of the whole index | 95,062 | 103,997 |
| Time to extract the 700 files | 3.7 to 4.0 s | 4.6 to 4.7 s |

- Against the old index no call lost a correct target. Four calls changed
  target, each to the method of the declared type: three calls through a
  pointer that had resolved to a method of the calling class, and one call on
  a property that had resolved to a class of the property's name.
- One trace of the second benchmark question of ADR 0034 now covers 57 of 57
  reference lines, up from 42, because the method reaches what it calls
  through its fields.
- What stays unresolved is mostly outside the repository: `List.Add`,
  `StringBuilder.Append`, `Debug.LogError`. A chain such as
  `Host.Current.Submit()` and a value returned by a call are still unknown
  receivers.
- A type name is matched by suffix, as before. Two types of one simple name in
  different namespaces make the call ambiguous and it stays unresolved.
- An edge from Lua to C# by name is kept as it was. Whether such an edge is a
  real binding is not checked.
- Files in other languages are not parsed again by this change. An edge they
  held to another language stays until the file changes or the index is
  rebuilt.
