# ADR 0044: Let a trace show what its edges and its dead ends rest on

- Status: Accepted
- Date: 2026-12-09

## Context

ADR 0043 gave the index the edge that an agent test had missed, and the
sessions of that test made as many requests as before. Their recordings say
why. The question names two methods and asks whether each still has a caller.

After the first request, which traced both methods, the three sessions that
trace first made 21 searches and reads and 2 further traces, in four more
requests each. Every one of them asked for one of six things:

| What the session looked up | Sessions | Why the trace did not say it |
| --- | --- | --- |
| The line of the call that the trace had returned as an edge | 3 of 3 | An edge named the calling symbol and not the line |
| The declaration of the field that the call is made through | 3 of 3 | The edge was read from the type of that field, and nothing said so |
| Where the type of the method without a caller is named | 3 of 3 | The trace returned a count of the lines that hold the name of the method, 1,147, and none of them |
| Where the member that holds that type is used | 3 of 3 | |
| Whether the other methods of that type are called | 3 of 3 | |
| Which function the line of that one call is in | 3 of 3 | |

A second question of that test asks for the callers of a method whose name
many types declare. Its three sessions made 21 searches and reads after their
traces, and 9 of them searched for the text of a call that a trace had already
listed as an edge. The answer has to cite a line, and the trace gave none.

A method that no resolved reference leads to is not thereby uncalled: a call
through a receiver the index cannot type leaves no edge. What a careful
reader does about that is always the same. They look at where the type is
held and at how its other members are reached. A type that one property
holds, used on one line, leaves no room for a hidden call; a type that is
held everywhere leaves a lot.

## Decision

- A reference in the compact view of a trace carries its line:
  `referencedBy` names a symbol as `<symbol>:<line>`. A symbol that
  references another on several lines is one entry with up to four of them,
  and the count of the rest. The CLI prints the line behind each edge.
- A symbol that a listed C# call reaches through members lists those members
  in `through`: fields, properties, and events, in the order the call writes
  them, up to 6, with the count of the rest.
  - The walk that resolved the call is made again when the trace is asked
    for, by the same rules. Nothing about it is stored. Where a name could
    mean several types, only the members on a way that ends at the symbol
    are listed.
  - A receiver that the file of the call declares is not listed. The adapter
    read its type in that file, and the path starts at the type.
  - The calls into the focus are read first, at most 60 calls of one trace.
- The search for the lines that name a focus without callers knows the
  holders of its type. A name on more than 40 lines was searched again
  behind the class or table that declares it. It is now also searched behind
  the fields, properties, and events that are declared with that class as
  their type, as an instance method is called, with `?.` read like `.`. At
  most 8 names are searched.
  - When such lines exist, they are listed as before.
  - When none exists, `narrower` gives the search that found none.
- A function or method in that last case answers with its `owner`, the class
  or table that declares it:
  - the lines of text that name the owner outside its declarations, up to 4,
    with the count of all;
  - its other functions and methods that a resolved reference leads to, the
    most referenced first, up to 4, each with one reference: the symbol it is
    in, the line, and the text of the line. A reference from outside the
    owner is taken where there is one;
  - the names of its other functions and methods that no resolved reference
    leads to, up to 12;
  - how many of each are not listed.
- The owner is not given for a name that is on few lines, nor for one that
  some line writes behind its class or a holder. Those lines are the answer.
- A reader of the structural index answers two more questions: which fields,
  properties, and events are declared with a type, and which reference each
  of some edges was made from. The first reads the symbols that carry a value
  type once; no column, table, or index is added, and the schema version is
  unchanged.

## Alternatives considered

- Numbering every line of the returned source. The line of a reference is
  what an answer cites, and a number in front of every line would add five
  characters to each line of every trace.
- Storing the members of a path when the call is resolved. That is a new
  column and a rebuild of every index, one day after the last. The walk at
  query time costs a few lookups for a call, and a trace with callers takes
  as long as it did.
- An index on value types. The scan takes 22 ms over the 101,890 symbols of
  the measured repository and runs only for a trace without callers, next to
  a text search of 70 to 160 ms.
- Giving the owner for every function or method without callers. Measured
  that way, the answer for such a C# method grew from 2,109 to 4,260
  characters on average. A name on few lines is answered by those lines: in
  the sample, a method handed over by its name in a string and a method
  called through its interface were both on the listed lines.
- Counting the calls of the same name whose receiver is unknown. It says how
  much the index does not know, and an agent cannot act on a number.
- Following a call through a base type or an interface. A method that is
  only called through its interface still has no edge; the lines that name
  it show those calls when the name is rare.

## Consequences

Measured on the private repository of ADR 0043: 4,273 files, 101,890 symbols.

The two traces of the question above:

| | Before | After |
| --- | --- | --- |
| Method with one caller, characters | 2,457 | 2,898 |
| What it adds | | The line of the call, and the field with its file, line, and declaration |
| Method without a caller, characters | 470 | 1,147 |
| What it adds | | The one line that names the type, the one call of another method with its function, line, and text, the two methods nothing calls, and the search that found no line |

Sixty symbols of each kind, traced by id as the MCP tool traces:

| | Before | After |
| --- | --- | --- |
| C# method without a resolved reference: characters | 2,109 | 2,579 |
| The same: median time | 141 ms | 186 ms |
| The same: answered with its owner | | 24 of 60, 1,077 characters on average, 2,036 at most |
| Lua function without a resolved reference: characters | 1,162 | 1,921 |
| The same: median time | 212 ms | 311 ms |
| The same: answered with its owner | | 34 of 60, 1,257 characters on average |
| C# method with callers: characters | 5,643 | 5,667 |
| The same: median time | 57 ms | 54 ms |
| The same: with members listed in `through` | | 4 of 60 |

- 480 traces of 240 symbols, callers alone and both directions at depth 2,
  were compared with the release before. With what this change adds taken
  out, 476 are equal. The other 4 are two methods whose search now names the
  holders of their type; for one of them it found a third line, a call
  through a field.
- All 1,646 references of those traces carry a line.
- A holder may have a common name, and a line that writes the method behind
  it may mean another type. Such a line is listed as text, as every mention
  is.
- An owner that nothing names and whose other methods nothing calls can
  still be alive: a class that a framework creates by its name, a method
  that a base class calls on itself. The owner says what the index and the
  text know, not that the method is dead.
- The tool list is 74,382 characters in full mode, where it was 71,892, and
  4,545 in query mode, where it was 4,470. The description of the trace tool
  is 75 characters longer; the rest is the output schema.

## Agent test

The four questions of that test were asked again of sessions that trace
first: Codex CLI 0.173.0 at low effort, three sessions a question, on the
same copy of the repository. A session costs its requests, about 25,400
tokens each.

| Question | Requests before | Requests after | Tokens a session before | Tokens a session after |
| --- | --- | --- | --- | --- |
| Whether two methods still have a caller | 7, 7, 7 | 5, 4, 4 | 172,743 | 101,744 |
| The callers of a method whose name many types declare | 5, 5, 6 | 5, 5, 4 | 135,189 | 116,377 |
| Two levels of callers of one function | 4, 4, 4 | 4, 4, 4 | 89,525 | 91,478 |
| A call from Lua into C# and its branches | 7, 6, 7 | 7, 6, 7 | 167,701 | 175,044 |

"Before" is release 0.14.0 for the first question and 0.13.2 for the other
three. Two runs of one build have differed by 11% in tokens.

- The first question lost three requests of seven and 41% of its tokens.
  After the traces its sessions made 8 searches and reads and no further
  trace, where they had made 21 and 2. Two sessions checked once and
  answered; one checked twice. The three answers reach the conclusions they
  reached before and cite the same lines.
- That question asks for the proof in so many words: where the type is held
  and which of its members are called. It is the case this change was made
  for, and one question is not a measure of the others.
- The second question made 13 searches and reads after its traces, where it
  had made 21, and 1 of them searched for the text of a call, where 9 had.
  One session of three needed a request less, and the tokens are 14% lower.
  Its earlier run was two releases back, and one session in three is no more
  than two runs of one build have differed by, so this says less than the
  first question does.
- The other two questions needed none of the new fields. Their requests are
  the same, and their tokens are 2% and 4% higher, inside the variation.
- Traced as those sessions trace, the answers to the three other questions
  are 14 to 336 characters longer than they would be without the new fields.
- A mechanical check of the answers gives the same result as before: in 12
  sessions, 63 of 66 reference facts are answered with every identifier and
  file, and every cited line is inside a referenced range.
- Four earlier changes to what a trace returns left the requests of these
  sessions where they were (ADR 0039, 0040, 0042, and 0043). This one was
  written from the recordings: it returns what the sessions were seen to
  look up, and they stopped looking it up.
