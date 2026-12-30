# ADR 0064: C# that the grammar cannot read is adapted before the parse

- Status: Accepted
- Date: 2026-12-30
- Amends: ADR 0008

## Context

The C# adapter reads a file with the Tree-sitter grammar of ADR 0008. Where
the grammar does not understand a line it goes on after it, and mostly loses
no more than that line. Two forms cost far more.

**A pointer that is cast and followed.** The grammar has no rule for the star
in front of the cast:

```csharp
return p != null ? *(int*)p : 0;
```

In a conditional expression or an argument the parser then drops what is around
the method: the namespace of the class, and the members after it. The class is
left under a name that no other file uses, `Box` for `Game.Box`, so the
references to it lead nowhere. In a sum or a condition it loses only the line.

**An `#if` around a part of a statement or a declaration.** The grammar reads
a section that holds whole statements or whole declarations:

```csharp
if (ready) { Open(); }
#if EDITOR
else if (testing) { OpenTest(); }
#endif
```

Here the section starts in the middle of a statement. The parser takes what is
in it for a function called `if`, or loses the rest of the class. The same
can happen with an attribute, a base type, the head of a loop, and a class whose
head is written twice, once in each branch.

In a private C# project with 6,621 files, 236 files had parse problems, and 41
lost a namespace, a type, or both. Among them was the base class of all its
configuration tables.

## Decision

The adapter gives the parser a text of its own, in which characters of the
file are replaced one for one. Every position in the tree is therefore the
position in the file. Only the parser sees that text. The source, the
signatures, and the lines that an answer shows come from the file, and so do
its hash and its words.

- `*(Type*)value` is parsed as `(Type)value`, with a blank for each star. Both
  have the type `Type`, so a call on the value is resolved as before. Nothing
  can be assigned to a cast in this grammar, so `*(Type*)value = 1` is parsed
  as `value = 1`, and `*(Type*)(value + 4) = 1` as an element that is assigned
  to. A star in a comment or a string is left alone.
- A file with an `#if` is parsed as it is first. When that shows problems, it
  is parsed once more with every section that does not hold whole statements
  or declarations taken out: the lines of the directives become blank, the
  branches become a part of the code around them, and of several branches only
  the longest stays, of equal ones the last. The reading with fewer problems
  counts. The branches exclude each other, so to keep more than one would
  declare the same thing twice.
- A keyword of C# is never the name of a declaration unless it is written with
  an `@`. When the grammar still takes a statement for a function called `if`,
  what the statement holds belongs to the function around it. Such a reading
  counts as a problem of the file, and `if (…)` is no call.

The version of the C# extractor changes. An index that an older release built
reads its files again once.

## Alternatives considered

- Blank only the stars. That repairs the pointers and leaves 24 files that
  lose declarations and all five false functions.
- Take out only sections with an `else`. An attribute, a base type, or a
  condition in an `#if` of its own breaks a class as well: 22 files still lose
  declarations.
- Take out every directive and keep all branches. A class whose head is
  written twice then opens twice and closes once: 16 files lose declarations.
- Evaluate the conditions of `#if`. The project would have to say which symbols
  are defined, and the code of every other configuration would go missing from
  the index. A section that the grammar can read keeps all of its branches.
- Always parse without the sections, and not only after a problem. A file that
  is read without a problem would lose the shorter branches for nothing.
- Another grammar, or the compiler of C#. ADR 0008 chose this one because it
  comes prebuilt and needs no .NET. The fault lies in the grammar and can be
  fixed there; until it is, this repairs it for every file that has it.

## Consequences

The 6,621 C# files of that project:

| | Before | After |
| --- | --- | --- |
| Parse problems | 1,798 | 239 |
| Files with a parse problem | 236 | 27 |
| Files that lose a namespace or a type | 41 | 5 |
| Functions named after a keyword | 5 | 0 |
| Symbols | 243,384 | 243,645 |

- In the index of the whole project 283,184 references lead to a declaration,
  where 272,713 did. 8,973 of them lead to the base class of the tables, where
  33 did.
- 44 symbols are gone. Each was the second declaration of something in another
  branch of an `#if`, or a statement or a local variable that had been taken
  for a member.
- Every file whose text did not have to be adapted gives the same symbols and
  references as before.
- Reading a C# file takes about 2% longer, and so does an index from nothing:
  87.0 s instead of 85.1 s, two builds each.
- After an upgrade the C# files are read again once. That takes two minutes in
  this project, longer than an index from nothing.

Still not covered:

- Of the five files that are left, one declares its namespace twice, in the
  two branches of an `#if`, and keeps one of them. The other four use what this
  grammar does not know: a contextual keyword as a name, `required` or
  `async`; a lambda with an `in` or `ref` parameter; a string in the braces of
  an interpolated string; and `x["a"]?[i] as T`.
- Code in the shorter branch of a section that was taken out is not in the
  index. A search still finds its text.
