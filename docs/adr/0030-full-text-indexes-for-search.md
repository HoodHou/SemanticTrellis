# ADR 0030: Index symbol text and source terms

- Status: Accepted
- Date: 2026-12-01

## Context

ADR 0024 kept symbol search linear in the number of symbols: one pass counted
the document frequency of each term, and a second streamed the rows whose
search text or path contains the query or a term. A profile on a private
repository of 3,898 Lua files and 73,552 symbols attributed 72 percent of the
search time to those two passes and 17 percent to scoring.

ADR 0025 matches a question in Chinese, Japanese, or Korean against source
text. It read every indexed file for every such question, 38.8 MB on that
repository, although the eight two-character terms of a sample question occur
in 26 percent of its files.

## Decision

The structural cache schema becomes version 11. Existing indexes are emptied
and rebuilt once, as for every schema change.

### Symbol text

- A full-text table `symbol_text` holds a trigram index over the lower-case
  search text and the lower-case path of each symbol, keyed by the symbol
  row. It stores no text of its own and compares exactly; both sides are
  lower-case already.
- A search text of three characters or more is answered from that table: its
  document frequency by a count, and the candidate rows by a match. A shorter
  text cannot be answered by trigrams and is counted and matched by the pass
  over the rows, as before. When a candidate set mixes both, the pass over the
  rows answers all of it.
- Under a path prefix that holds fewer than 8,192 symbols the pass over the
  rows of that subtree is used. Matching the whole index and discarding what
  lies outside the prefix was slower there: 10.3 ms against 2.5 ms.
- In-degree stays a count over the target index for each candidate. Storing
  it in the symbol row was proposed and measured as unnecessary.

### Source terms

- A second full-text table `source_terms` holds one row per file with every
  two-character term of its source text: the adjacent pairs of each run of
  Han, Hiragana, Katakana, or Hangul characters, the same pairs a question is
  split into. A term is stored as its hexadecimal code points, so no tokenizer
  decides what a term is.
- A question reads only the files that hold one of its terms. A text contains
  a term of the question exactly when the term is in the file's list, so no
  file that can contribute is left out.
- A file stored without its terms is marked and always read. The reader over
  an index held in memory keeps no terms and returns every file.

### Without the full-text module

Both tables need the FTS5 module of SQLite with its trigram tokenizer and
contentless delete. A build of SQLite without them creates neither table.
Search then reads every symbol row and every file and returns the same
results. This was verified on Node.js 24.13.0 with SQLite 3.50.4; the module
was not tested on the oldest supported runtime, 22.13.0, which is why the
fallback exists.

A virtual table owns the tables that hold its data, so a database of another
schema version drops its virtual tables first.

## Alternatives considered

- A trigram index with case folding. It would fold characters that the
  lower-casing of search text does not, and so match differently from the
  pass over the rows.
- One index for texts of any length. Trigrams cannot answer for one or two
  characters, and an index of single characters would list most symbols under
  every key.
- A flag per file for "contains such text at all". 87 percent of the files of
  that repository do, so it would skip little.
- An ordinary table of term and file. It needs a second index to delete the
  terms of one file and is several times larger than the full-text form.
- Indexing the terms per symbol instead of per file. It would remove the file
  reads altogether and store the attribution rules of ADR 0025 in the index,
  which then has to be rebuilt when they change.

## Consequences

Measured on that repository without Git, on Windows with Node.js 24.13.0 under
varying load, version 0.11.2 against this change. Times are medians of seven
runs in one process, without stale repair.

| Step | Before | After |
| --- | --- | --- |
| Search for one identifier | 49.4 ms | 5.5 ms |
| Search for two words | 106.3 ms | 31.3 ms |
| Search for three common words | 206.8 ms | 121.2 ms |
| Search for a text of two characters | 125.7 ms | 133.4 ms |
| Thirty-four searches, sum of medians | 5,506 ms | 3,897 ms |
| Question in Chinese, median of eleven | 401.6 ms | 137.6 ms |
| Question in Chinese with no matching term | 353.5 ms | 27.7 ms |
| First build, two runs each | 17.7 and 17.4 s | 19.4 and 19.0 s |
| Index file | 74.8 MB | 102.1 MB |

- Results do not change. Thirty-seven result lists of symbol search and trace
  suggestions and twelve of questions in Chinese were identical before and
  after, scores included, and both versions built the same contributions and
  edges. `test/structural-store.test.ts` compares the indexed answers with
  those of a database whose full-text tables were dropped.
- A search for common words stays slow where it scores many candidates: the
  index finds them quickly, and scoring them was never the index's work. A
  search text of one or two characters is not faster at all.
- A first build takes about 1.7 s longer on that repository, and the index is
  36 percent larger.
- The reader port gained `sourceTermFilePage`, and `FileWriteOptions` gained
  `sourceTerms`.
- Existing indexes are rebuilt once after upgrading.
