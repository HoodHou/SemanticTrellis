# ADR 0050: Bound the outline of a file

- Status: Accepted
- Date: 2026-12-09

## Context

The outline tool lists every symbol of one file. ADR 0045 bounded what a
search returns and left the outline as it was: the generated file of that
record, one line with 2,000 functions, is answered with 165,988 characters.

One entry of an outline is bounded. A signature is cut to 320 characters when
its file is indexed. The count of entries is not: a file of up to a megabyte
is indexed, and a generator writes a declaration in fifteen bytes.

Measured on the copy of ADR 0046, 13,994 indexed files with 305,386 symbols:

| The outline of a file | Characters |
| --- | --- |
| Median | 1,569 |
| Nine files in ten are under | 7,015 |
| 99 in 100 | 23,638 |
| 999 in 1,000 | 67,373 |
| The largest | 159,814 |

- 48 files have an outline of more than 40,000 characters and 9 of more than
  80,000. They are generated message classes, a minified library, generated
  numeric types, and a few classes with several hundred members that people
  wrote.
- A symbol costs 146 characters: 87 for its name and its signature, 59 for
  its kind, its lines, and the punctuation of its entry.
- Methods are 45% of the characters of all outlines and fields 28%. A class
  declares its fields before its methods, so an outline in file order that
  is cut loses methods first. Of the two largest classes that people wrote
  there, one has 345 methods and 95 fields, the other 173 methods and 301
  fields.
- The sessions of an earlier agent test asked for 14 outlines. Those were
  2,400 to 29,400 characters long.

What a result costs an agent is known from the recorded sessions of this
project: a request costs about 25,000 tokens whatever it carries, and a
character of a result costs about 0.12 tokens in each later request of the
session. An outline of 10,000 characters therefore costs about 1,200 tokens
a request, and a second call to read what a first one left out costs twenty
times that.

The same tool refuses a file name that several files have, and its refusal
listed every one of them. A name such as `index.ts` is the name of hundreds
of files.

## Decision

- An outline lists what a file is made of and what can be called before what
  the file holds: first its modules, types, functions, methods, and
  headings, then its fields, properties, events, and variables. Each of the
  two parts is in file order. The order does not depend on how much is
  listed, so a position in an outline means the same symbol in every call
  while the file does not change.
- An outline has a budget of 40,000 characters, the default of
  `maxHitCharacters`. A symbol costs the length of its name and its
  signature, and 60 characters for the rest of its entry. A symbol whose id
  its kind and name do not give, as an overload, also costs that id, because
  an outline has to list it.
- Symbols are listed in that order until one does not fit. The first symbol
  of a call is listed whatever it costs.
- An outline that was cut says so before its symbols: how many come after
  the listed ones, `omittedSymbols`, how many of each kind, `omittedKinds`,
  and where they start, `nextOffset`. A call with that number as `offset`
  goes on from there.
- An outline that fits says none of it. Its symbols are the ones it had
  before this change, in the new order.
- An offset counts symbols and not lines. Every function of a bundle starts
  on line 1, and an outline that went on by line would not get past it.
- The budget is not an input of the MCP tool. The library and the CLI take
  it, as `maxSymbolCharacters` and `--max-symbol-characters`, at most
  400,000. The agent test below is why.
- Source is returned for the listed symbols only, within
  `maxSourceCharacters`.
- The rule is in the use case, so the CLI and the library follow it:
  `strellis symbols` takes `--offset` and prints how many symbols of which
  kinds are left; the library result carries `path`, `totalSymbols`,
  `offset`, `omittedSymbols`, and `omittedKinds`.
- The refusal of a file name that several files have lists eight of their
  paths and counts the rest.

## Alternatives considered

- A lower default, such as 10,000 characters. It would cut 828 files, six in
  a hundred, and in 382 of them not even the functions and types fit. By the
  costs above it saves 1,200 tokens a request where the first part is
  enough and costs 25,000 where it is not. A bound this low loses more than
  it saves; the bound is there for the files a generator wrote.
- A higher default, such as 80,000, which cuts 9 files where 40,000 cuts 56.
  An outline of 80,000 characters is twice what a search returns at most by
  default. With functions before fields, the first 40,000 characters of the
  two largest hand-written classes hold every method of one and 201 of the
  345 methods of the other.
- File order. It is what a reader of the file sees, and it is what the first
  version of this change did. Asked for the last methods of a class of 510
  symbols, an agent then needed a second call in every session.
- A budget the caller sets, as the search tools have. With the input in the
  tool, an agent that wanted the methods at the end of a class set it to
  16,000, 20,000, and 30,000 characters in three sessions of three, and
  needed a second call each time. Without it the same question takes one
  call.
- A filter by kind. It is one more input to guess at, and the order already
  puts the kinds that are asked for first.
- A limit on the count of symbols. An entry is from 70 to several hundred
  characters long. What a caller pays for is characters.
- Going on by line, with `fromLine`. It reads well and fails for a file of
  one line.
- Leaving out signatures where an outline is too long. An entry would then
  mean something else from file to file.
- A shorter entry for every outline. The qualified name repeats its
  namespace and class in every member of a class, and two fifths of an
  entry are structure. That would change every outline and what a client
  reads from it.

## Consequences

Measured on the same copy:

- 56 of the 13,994 files are cut, four in a thousand. The largest part that
  is returned is 41,326 characters, where the largest outline was 159,814.
- In 36 of the 56 the first part leaves out fields, properties, events, and
  variables only. Everything else is listed after 2 calls in 18 more, and
  after 5 in the 2 that are minified libraries.
- The longest part is 3% over its budget: the cost of an entry is an
  estimate of its length, and `partial` and the digits of the lines are not
  counted.
- Every outline changes its order where a file declares data before or
  between what it does. A caller that read `symbols` as the file from top to
  bottom has to sort by line.
- A caller that read `symbols` as every symbol of the file now reads a part
  of the 56. `omittedSymbols` says so, and nothing else in the result does.
- The tool list is 75,004 characters in full mode and 4,802 in query mode,
  495 and 174 more than before: one sentence of the description, one input,
  and three output fields.

## Agent test

Codex CLI 0.173.0 at low effort, on the same copy, with a rule that sends an
outline question to the outline tool first. Three questions, three sessions
each: every method with one prefix in the class of 450 symbols, the last
five methods of the class of 510 symbols, and two methods of the first
class. The reference is 84 facts, each a name, a file, and a line.

| Requests and tokens a session | Released | File order, budget input | Functions first, budget input | Functions first, no input |
| --- | --- | --- | --- | --- |
| Every method with a prefix | 3.67 / 111,043 | 4.00 / 117,683 | 4.00 / 107,750 | 4.00 / 113,859 |
| The last five methods | 3.00 / 82,184 | 4.00 / 117,252 | 4.00 / 108,808 | 3.00 / 82,157 |
| Two methods | 3.33 / 87,128 | 3.00 / 75,463 | 3.00 / 79,052 | 3.00 / 78,721 |
| All nine sessions | 3.33 / 93,452 | 3.67 / 103,466 | 3.67 / 98,537 | 3.33 / 91,579 |

- Every run names all 84 facts with their file and line.
- The released build answers the first two questions with outlines of 86,195
  and 82,752 characters. The decided one answers the second and third with
  40,597 and 40,591, and the first with parts of 84,797 a session together.
- A cut outline is read on: in every session that needed more, the agent
  called again with `offset: nextOffset`. One session used `omittedKinds` to
  go straight to the part that held the last methods.
- The class of the first question has 345 methods, more than a part holds,
  and the question takes one request more than before in one session of
  three. Runs of one build
  differ by about a tenth in tokens, so the difference over all nine
  sessions, 2% fewer tokens, is not a saving that was measured. What was
  measured is that the bound costs nothing there.
