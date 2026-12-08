# ADR 0038: Let a trace without callers still answer

- Status: Accepted
- Date: 2026-12-08

## Context

On release 0.12.7 and the private repository of ADR 0034, an agent that was
told to trace first used more tokens than the same agent with an ordinary text
search and a file reader: 298,038 a session against 242,027, nine sessions
each, on the three call-chain questions. It made fewer tool calls, 13.1
against 21.7.

Six further sessions were recorded with the arrival time of every event. They
show what a session costs on that host.

- Every request to the model carries about 19,500 tokens of the host's own,
  whatever tools are offered.
- The host runs tools from a script the model writes, several calls in one
  request. Only what the script returns is carried on.
- A request cost 29,036 tokens in the search sessions and 29,132 in the trace
  sessions. A byte of a tool result added 0.35 tokens.

A session therefore costs its number of requests. The search sessions made 7.7
requests with 3.5 tool calls in each; the trace sessions made 9.7 with 1.4. A
trace that sends the agent back for one more request costs about 29,000
tokens. No text it could have returned costs that much.

Of the 70 traces of the nine sessions, 21 came back without an edge. Five of
them asked for one symbol and nothing else. The other 16:

| Focus | Traces | Why there was no edge |
| --- | --- | --- |
| A class or a Lua table | 4 | Nothing calls a class. The agent wanted what it contains |
| A C# property | 5 | A read of a property is not recorded as a reference |
| A Lua method handed over by its name in a string | 3 | A string is not a reference |
| The callees of a method | 4 | The method sets fields, reads properties, or calls through a field |

After these 21 traces the agent read a file 6 times, searched text 6 times,
traced again 7 times, and answered twice.

Such symbols are common. In the index of that repository no resolved reference
leads to 31,170 of 57,073 methods, 646 of 1,133 classes, or any of the 1,614
properties, 26,790 fields, and 5,965 variables.

## Decision

- A reader of the structural index lists the members of a declaration: the
  symbols whose parent it is, those of chosen kinds first, up to a limit, with
  the count of all of them. The parts of a partial class answer as one. The
  stored index finds them through the index on qualified names; no column or
  index is added.
- A trace whose focus is a class, an interface, a struct, a record, an enum, a
  type, a module, or a variable returns its members, functions and methods
  first, 40 unless the caller says otherwise, and how many it left out. A
  class whose returned source is whole already shows the members inside it and
  lists none. The members of a Lua table lie outside its declaration and are
  listed.
- A trace returns the lines of text that name its focus when its callers were
  asked for, the depth is at least 1, and the whole trace, before any limit,
  found no resolved reference to the focus. The lines are those that match the
  name as a whole word in the indexed source, each line once, outside the
  declarations of the focus and of its members. They are grouped by the
  innermost symbol they are in. 12 lines are listed unless the caller says
  otherwise, at most 3 of one symbol; the count of all of them is returned
  with the regular expression that was searched.
- When not every line can be listed, a class lists the lines of other files
  first and a member the lines of its own file first.
- A name that is on more than 40 such lines is searched again behind the class
  or table that declares it, with a dot or a colon between. When that finds
  lines, they are the ones returned, next to the search for the name alone and
  its count. When it finds none, a member lists only the lines of its own
  file.
- Mentions are not edges. They are not stored, and a result says in a field of
  its own that they are text.
- The search reads every indexed file. It is not run in a repository of more
  than 20,000 indexed files unless the caller raises that limit. When a file
  changes while it is read, the trace answers without mentions.
- A read of a property stays unrecorded.

## Alternatives considered

- Recording every read of a property or field as a reference. This was the
  plan before the dead ends were reproduced. The adapters would emit a
  reference for each member access of the repository, and most would stay
  unresolved or become ambiguous: one of the two properties above has a name
  that many classes declare and that is written on 324 lines. The text search
  answers the same question when it is asked, stores nothing, and also finds
  the method named in a string and the class named in a table of names, which
  no reference would.
- Reading the string that a registering function is given as a reference to
  the method of that name. Which function registers by name is a convention
  of one repository.
- Returning mentions with every trace. A trace with callers has its answer,
  and the lines would mostly repeat them.
- Listing the lines of other files for a member with a common name. For the
  property name above, twelve such lines were sampled and each meant the
  property of another class.
- Leaving a namespace out because every file that opens it declares it again.
  A Lua table that is assigned a table constructor is indexed as a module, so
  the kind has to be included; the reader takes any number of declarations.

## Consequences

Measured on the repository above, 4,273 indexed files, one index for both
columns.

| Focus of the dead end | Before | After |
| --- | --- | --- |
| Lua table, two cases | The line that declares it | 32 of 32 and 40 of 48 members; 7 and 2 lines that name it |
| C# property with a rare name | Its declaration | 2 lines, one of them the read |
| C# property with a common name | Its declaration | The one line that reads it; 324 name the word |
| Lua method named in a string | Its body | The 2 lines that register it |
| Callees of a method, four cases | Its body | Unchanged |

Of the 16 dead ends, 12 now return members or the lines that name the focus.
The four that asked for callees are unchanged: what such a method does is in
its body, which was already returned.

Sixty symbols of each kind without a resolved reference, traced by id:

| Kind | Lines found | Lines listed | Members listed |
| --- | --- | --- | --- |
| Method | 55 | 26 | |
| Function | 60 | 54 | |
| Property | 51 | 48 | |
| Field | 59 | 50 | |
| Class | 56 | 56 | 60 |
| Variable | 60 | 60 | 45 |

- 32 of the 60 methods have a name that is on more than 40 lines and is
  nowhere written behind its class. They return the count and, when there are
  any, the lines of their own file.
- A search took 70 to 160 ms inside a running process; a common name is
  searched twice. A trace that finds a caller does not search and takes 2 ms
  as before.
- A class or table added 5,600 to 6,700 characters to an answer for its
  members and the lines that name it. A property or a method added 300 to 450
  for its lines.
- A line that names a symbol may mean another symbol of that name. The result
  keeps mentions apart from edges for that reason.
- The description of the trace tool is 110 characters longer.

The agent test was repeated on the new build with the same questions, six
sessions that trace first and six with the ordinary search.

| | 0.12.7 | This change |
| --- | --- | --- |
| Traces without an edge | 21 of 70 | 8 of 39 |
| Next step a text search | 6 | 0 |
| Next step another trace | 7 | 1 |
| Next step a file read or a file listing | 6 | 5 |
| Next step the answer | 2 | 2 |
| Requests a session, tracing first | 9.7 in 3 sessions | 9.8 in 6 |
| Requests a session, search | 7.7 in 3 sessions | 7.8 in 6 |
| Tokens a session, tracing first against search | 23% more, 9 sessions each | 21% more, 6 each |

- Six of the eight dead ends were searched, and each listed lines. The other
  two asked for callees.
- None of the six was followed by a search for the name. The agent answered
  after two of them and went on to other files after four.
- The cost of a session did not change. The number of requests is the same,
  and the difference in tokens is inside what two runs of the same build
  differ by. The agent still makes one trace in a request, 1.7 tool calls in
  a request against 3.5 with search. This change does not address that.
