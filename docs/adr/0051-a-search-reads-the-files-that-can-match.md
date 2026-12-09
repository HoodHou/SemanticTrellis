# ADR 0051: Read only the files a search can match

- Status: Accepted
- Date: 2026-12-09

## Context

ADR 0049 stored the words of each file, and the search for the lines that
name a symbol reads only the files that hold the name. The search tool
itself, `semantic_trellis_grep` and `strellis grep`, was left as it was: it
reads every indexed file for every pattern.

On the copy of ADR 0046, 13,994 indexed files and 131 MB, a search for one
name takes 440 to 490 ms whether it finds 3 hits or 87. A benchmark of the
released build on the repository itself counted nine such searches in one
agent session, 4.6 seconds of it.

The word index as it stands cannot answer for the search tool:

- A search for a text finds it inside a longer word too. `Name` matches in
  `OnNameDone`, and the index only knows which files hold `Name` as a whole
  word.
- The index holds the words a name can be. It leaves out a run that starts
  with a digit and every number, and a search for a number is a search an
  agent sends.
- It leaves out a run longer than 64 characters, and a text can stand inside
  one.

A search that misses a hit is worse than a slow one: an agent reads "no
hits" as "it is not there".

The recorded sessions of earlier agent tests show what is searched for. Of
100 calls of the search tool, 12 were one name, 8 a number, 12 a CJK text,
and 68 a longer text or a regular expression: names joined by `|`, a name
between `\b`, a call with its punctuation escaped. The 3,068 calls of a
plain grep in the same tests have the same shapes. A rule for a fixed whole
word would cover few of them.

## Decision

The structural cache schema becomes version 14. Existing indexes are emptied
and rebuilt once, as for every schema change.

### Words

- The words of a file are every longest run of ASCII letters, digits, and
  underscores of at most 64 characters, a number as much as a name. A text
  holds such a word between two characters of another kind exactly when the
  word is in that list.
- A file that holds a longer run also stores one term that says so. What
  such a run holds is not known, and a search for a part of a word reads
  every file with that term.

### A vocabulary

- A table, `source_words`, holds every word that the table of source terms
  was ever given, and a trigram full-text index over it, `source_word_text`,
  finds the words that hold a text of three characters or more, whatever the
  letter case. The index stores no positions: it is asked for the words that
  hold every three characters of the text, and those are then compared.
- Words are only added. A word that no file holds any more finds no file,
  and a rebuild starts the list again.
- A reader answers `sourceWordsHolding(text, limit)`: those words, or null
  when it cannot tell, because the text is shorter than three characters,
  more words than the limit may hold it, or this SQLite build has no trigram
  tokenizer.

### What a pattern needs

A pure function, `sourceNeedsOf`, reads a fixed text or a regular expression
and names texts of which every match holds at least one.

- A run of letters, digits, and underscores between two characters of another
  kind is a whole word in every match. So is a run next to `\b`, `^`, or `$`.
- A run at an end of the pattern, or next to anything that can match such a
  character, may go on there. It is a part of a word, and counts when it has
  three characters or more.
- Two adjacent CJK characters are a term of ADR 0030 as they stand.
- Of several runs that every match holds, the longest is named.
- Alternatives are named one need each. If one alternative has none, the
  pattern has none.
- A part that may be left out needs nothing. A group that stands at least
  once needs what one of it needs, as a part.
- A construct the reader does not know, a class, a lookaround, and an
  escape that matches a set need nothing. They never make a run a whole
  word.

### The search

- A whole word in the letter case given is a term of the index as it stands.
- A part of a word, or a word in any letter case, is looked up in the
  vocabulary. The terms are then the words that hold it, and with a part
  also the term of the files that hold a long run.
- The search asks the index for the files that hold one of those terms and
  reads only them. `filesSearched` still counts every indexed file under the
  prefix: the index answers for the ones that were not read.
- When more than 1,024 words hold a part, or the pattern has no need, every
  file is read as before.
- The search answers for a file it did not read as that file was indexed, as
  a trace does. Before this change it compared the hash of every file with
  the index on every call. The check that every read of the index starts
  with, the size and modification time of each file, stays (ADR 0048).

## Alternatives considered

- Asking the index of ADR 0049 for the whole word only. It loses every hit
  inside a longer word, and it has no numbers.
- Reading the vocabulary of the full-text table itself, with `fts5vocab`.
  One lookup walks 473,259 terms in 180 ms. A scan of a plain table of the
  words takes 40 ms, the trigram index under 1 ms.
- A trigram index over the text of every file. It would answer for any text
  of three characters, punctuation included. It indexes 131 MB of text where
  the vocabulary is 4.4 MB of words, and what it adds, patterns of
  punctuation, is not what is searched for.
- Counting the files of each word, so that a word leaves the vocabulary with
  its last file. A word that stays costs one term that finds nothing.
  Counting costs a write for every word of every file that changes.
- A higher limit than 1,024 words. A part of three letters that 3,155 words
  hold still narrows the search to a fifth of the files, and asking for them
  costs 75 ms. Such a search returns tens of thousands of hits, and its time
  is not what holds an agent up.
- Reading the long runs apart from their files. 57 of the 13,994 files hold
  one. They are read by every search for a part, about 10 ms.

## Consequences

Measured on the same copy, 31 searches with each build, the median of three
runs after one that fills the file cache:

| Search | Hits | Before | After |
| --- | --- | --- | --- |
| A name | 3 | 485 ms | 14 ms |
| A name | 35 | 471 ms | 18 ms |
| A name | 87 | 442 ms | 19 ms |
| A number of five digits | 68 | 465 ms | 22 ms |
| A name in any letter case | 3 | 463 ms | 14 ms |
| A part that 165 words hold | 1,063 | 476 ms | 37 ms |
| Three names joined by `\|` | 51 | 491 ms | 16 ms |
| A name between `\b` | 16 | 499 ms | 13 ms |
| Four variable names and a call, as an agent wrote it | 18 | 548 ms | 44 ms |
| Two CJK characters | 346 | 464 ms | 31 ms |
| A call with its punctuation, `.Name(` | 2,263 | 723 ms | 147 ms |
| A name under a path prefix of 703 files | 0 | 22 ms | 3 ms |
| Three letters that 3,155 words hold | 24,075 | 889 ms | 898 ms |
| Two characters of punctuation | 5,192 | 555 ms | 549 ms |

- All 31 searches return what they returned before: the same hits, the same
  groups, and the same listed lines, compared by a digest of every listed
  hit.
- The index grows from 509 MB to 534 MB. The vocabulary is 355,270 words:
  257,837 that a name can be, 56,995 runs that start with a digit, and
  40,438 numbers. The two new kinds add 295,511 pairs of file and word to
  1,824,170.
- A full build takes 109 seconds where it took 102, one run each.
- A SQLite build without the trigram tokenizer keeps no vocabulary. A whole
  word still narrows the search there; a part reads every file.
- A reader in memory keeps neither index and reads every file.
- A file whose text changed while its size and its modification time stayed
  is no longer noticed by a search that does not read it. A trace never
  noticed it.
- The search for the lines that name a symbol uses the same reading of its
  pattern when its name is no word of the index.

## Agent test

Codex CLI 0.173.0 at low effort, on the same copy, with a rule that sends a
text question to the search tool first. Three questions, three sessions
each: every line that holds one name, every line that holds either of two
names, and every line that a regular expression of four variable names and a
call matches. The reference is 54 lines, each with its file.

| Nine sessions | Released | This change |
| --- | --- | --- |
| Calls of the search tool | 12 | 12 |
| Time in those calls | 16.3 s | 0.8 s |
| The median call | 1,340 ms | 57 ms |
| The longest call | 2,873 ms | 141 ms |
| Requests a session | 4.22 | 4.22 |
| Tokens a session | 108,038 | 108,552 |
| Seconds a session | 26.1 | 24.5 |
| Reference lines named with their file | 162 of 162 | 162 of 162 |

- A session starts a server of its own, so its first search also opens the
  index and checks the tree. Two searches that an agent sent at once took
  1.3 to 2.9 seconds each before, and 55 to 59 ms now.
- The results are the same to the byte apart from the time they report.
- What a session costs in requests and tokens does not change. The change
  takes about 1.7 seconds out of a session of 25; it does not make an agent
  ask less.
