# ADR 0037: Read a symbol the way it is written, and resolve Lua in Lua first

- Status: Accepted
- Date: 2026-12-01

## Context

An agent was told to answer three call-chain questions by tracing first, on
release 0.12.4 and the private repository of ADR 0034. In nine sessions it
made 89 trace calls. Two things in what came back were defects of this tool.

Twelve of the 89 traces found no symbol, and the agent spent a call on each
miss. The names it wrote were reasonable:

| Written as | Times | Why it missed |
| --- | --- | --- |
| `Proxy:Receive`, the way Lua writes a method | 5 | Only a dot was accepted |
| `Api.Handle` for `Game.Host.Api.Handle` | 6 | Only the whole qualified name matched |
| `path#method:Api.Handle`, an id put together from a path and a class | 1 | An id had to be exact |

One trace reported that a Lua method calls a C# method which it does not
call. The Lua code was `self:Bind(id)`. The Lua base class declares
`Bind(id, resend, network)`, and a C# class declares `Bind(code)`. A call
resolved to a declaration only when the argument count was inside the
declared range, so the Lua method was ruled out, the C# one remained as the
only candidate of that name, and ADR 0035 lets a Lua name reach C#. The index
held 857 such edges for this one name.

Lua fills a parameter that gets no argument with nil; a call with fewer
arguments than a declaration has parameters is how optional parameters are
used. The same rule that made the false edge also left 6,952 correct Lua
calls of the repository without an edge, among them every call of its class
constructor with two of three arguments.

## Decision

- A symbol query is read most exact first: an id; a qualified name, also with
  the colon of a Lua method; the end of a qualified name, by whole parts; an
  id whose name is only the end of the qualified name, within the path and
  kind the id states; a bare name. The first step that finds anything
  answers.
- A reference prefers a declaration in its own language. Lua reaches the host
  by name only for a name that no Lua declaration can take.
- A Lua declaration can take a call that passes fewer arguments than it has
  parameters. Among several candidates, one that takes exactly the arguments
  passed is chosen before one that would have parameters left out. A call
  that passes more than are declared is still not matched.
- A call through a member of the enclosing declaration, `self.view.run()`, is
  not looked up in the scopes around it: `view` is not the enclosing
  declaration. It is still matched by a unique name, as before, and only by a
  declaration that takes exactly its arguments.
- The index stores a version of the rules of resolution next to the extractor
  versions. When it differs, the next refresh resolves every file again
  without parsing any. Rules of resolution changed in ADR 0035 and ADR 0036
  as well; from here on such a change reaches an existing index.

## Alternatives considered

- Declaring every Lua parameter optional in the adapter, so that a call with
  any smaller count is inside the range. Tried first. The argument count then
  no longer told same-named methods apart: 6,853 calls lost their edge and
  some moved to a wrong target.
- Treating a call through a member as a call with an unknown receiver and
  dropping its match by name. Tried second. It removed 2,685 edges, and those
  sampled were right: a long method name that one class declares is good
  evidence. Only the lookup in the surrounding scopes was wrong.
- Following the class a Lua table inherits from, so that `self:Bind` finds
  the base class. The repository builds classes with a function of its own;
  nothing in the language says which argument is the base.
- Suggesting the right symbol on a miss, as before, and leaving the query
  exact. A suggestion costs the agent another call.

## Consequences

Measured on the repository above, index built before and after.

| | Before | After |
| --- | --- | --- |
| Lua calls resolved | 69,486 | 75,167 |
| Calls that gained a target | | 6,952, all in Lua |
| Calls that lost a target | | 1,271 |
| Calls that changed target | | 100 |
| Edges from Lua into C# | 1,821 | 940 |
| Edges of the whole index | 104,211 | 109,892 |

- Of the calls that lost a target, 857 are the false edges to the C# `Bind`;
  the name is declared by several Lua tables, so the call is now ambiguous
  instead of wrong. The other 414 were calls through a member that had
  resolved to a method of the calling table itself.
- The calls that changed target moved to a method of the calling table, with
  parameters left out, or from a C# declaration to a Lua one of the same name.
- C# calls are unaffected.
- All twelve queries of the table now resolve.
- `self:Bind(id)` has no edge to the Lua base class yet. That needs the
  inheritance alternative above.
- A call that passes its receiver first and every argument after it,
  `Table.method(self, a, b, c)` on a method declared with a colon and three
  parameters, passes more than are declared and stays unresolved, as before.
- An existing index resolves every file again on its first refresh after the
  upgrade.
