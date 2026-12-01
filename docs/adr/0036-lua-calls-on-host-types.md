# ADR 0036: Resolve Lua calls on the types of a C# host

- Status: Accepted
- Date: 2026-12-01

## Context

Lua that runs inside a C# host calls the host's types. With xLua they are
reached through one global table: `CS.Game.Host.Api` is the C# type
`Game.Host.Api`. A reference from such a call was recorded with the text of
the call as its qualifier, `CS.Game.Host.Api.Request`, which names no symbol,
so the Lua function and the C# method it calls had no edge between them. A
trace that crossed the boundary showed both sides only when they happened to
use the same method name, and then as two separate pieces.

Code rarely calls through the full path. In the private repository of
ADR 0034, 106 of 3,576 Lua files name the host table. One module holds the
facade type in a field, hands it out through two functions, and makes 225
calls on the result:

```lua
function Bridge.GetApi()
  if Bridge.resolved then return Bridge.api end
  ...
  local shell = CS ~= nil and CS.Game ~= nil and CS.Game.Host or nil
  local api = shell ~= nil and shell.Api or nil
  Bridge.api = api
  return Bridge.api
end

function Bridge.Request()
  local api = Bridge.GetApi()
  return api.Request() or 99
end
```

Stripping the root from a full path would have resolved 83 direct calls, most
of them to engine types that are not in the repository, and none of these.

Two more facts shaped the decision. A project may give one name to a host
type and to a Lua table that stands in for it, so a call known to go into the
host must not be matched against Lua declarations. And the binding layer
returns `out` parameters as results, so a Lua call passes fewer arguments
than the C# method declares.

## Decision

- In a file that mentions the host table, the Lua adapter reads which names
  hold a host type: a local, a field of a table by its dotted path, and what a
  named function returns. `self` stands for the table of the enclosing method.
- It reads the text and does not run it. `guard and value` is the value;
  `value or other` is both. Calling a host type constructs a value of that
  type. A name holds a type only when every value the file gives it is that
  type or nothing, `nil` or `false`. A parameter, a loop variable, and a value
  of any other kind make it unknown, for the whole function that declares it.
- A global variable is not followed. Any file may assign it, and one file
  cannot say which value a call will meet.
- The bindings are computed from the previous result until they no longer
  change, at most ten times. A type in a field behind two functions takes six.
- A call on a value that holds a host type is recorded with a qualifier that
  names the language of its target and the target, without the root:
  `cs::Game.Host.Api.Request`.
- The resolver reads a qualifier of the form `language::name` for every
  language: the target is looked for among the declarations of that language
  and nowhere else. A qualifier without it resolves as before.
- Such a call carries no argument count.
- A file that does not mention the host table is extracted as before, by the
  same walk of the tree. The stored format does not change; the qualifier is
  the same text column with one more thing it may say.
- The extractor version of the Lua adapter advances, so an existing index
  parses its Lua files again on the next refresh.

## Alternatives considered

- Stripping `CS.` from the qualifier of a direct call only. It is a few lines
  and misses the calls that matter; see the context.
- Qualifying with the type alone, without the language. Tried first: 29 calls
  on host types then resolved to Lua tables of the same name.
- Following a global that the file assigns. Tried first: 58 calls that had
  resolved to the Lua implementation of a type lost that edge, because the
  same file also assigned the host type to the global.
- Matching the method name alone when the receiver is unknown. Lua already
  does this for calls without a receiver, as conservative `invoke` edges; with
  a receiver it would connect every `api.Request()` in the repository to any
  method called `Request`.
- Following a type across files, as when another module calls the getter of
  the bridge. The adapter sees one file. It needs what a function returns to
  be stored in the index, which is a storage change of its own.
- A new field of a reference for the language of the target. It needs a new
  storage format for what one prefix of the qualifier says.
- Other binding layers. toLua and SLua expose namespaces as globals without a
  common root; nothing in the text then marks a host type. Only the `CS` table
  of xLua is read.
- Keeping the argument count and teaching the C# side about `out` parameters.
  The count of a C# symbol also serves C# callers, which pass them.

## Consequences

Measured on the repository above, index built before and after.

| | Before | After |
| --- | --- | --- |
| Lua calls recorded | 174,697 | 174,697 |
| Calls qualified with a host type | 0 | 339, in 44 files |
| Of them resolved | 1 | 215 |
| Calls on the facade type of the repository, resolved | 0 of 212 | 194 of 212 |
| Edges from Lua into C# | 1,607 | 1,821 |
| Edges of the whole index | 103,997 | 104,211 |
| Time to extract the 106 files that name the host | 1.0 to 1.2 s | 1.5 s |

- A trace downward from a Lua button handler now reaches the C# method and
  what that method calls: five edges in Lua, one across, three in C#.
- Every call that gained a target gained a C# one. One call lost its target,
  rightly: a call on an engine type had resolved to a repository method of
  the same name.
- Most of the qualified calls that stay unresolved are on engine and library
  types that the repository does not declare.
- 44 calls in 14 other files take the facade from the bridge module and call
  it themselves. They are not resolved; that needs the alternative above.
- A call through a global alias such as `Api = CS.Game.Host.Api` stays as
  written. It still resolves by name when the alias has the name of the type.
- A method of the host with overloads stays ambiguous, since the argument
  count is not used.
- Whether a name really holds the type at run time is not known; a field may
  be given another value from another file. The rule that every assignment in
  the file must agree is the limit of what one file can say.
