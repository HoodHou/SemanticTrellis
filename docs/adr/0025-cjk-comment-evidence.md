# ADR 0025: Match CJK questions against comments at query time

- Status: Accepted
- Date: 2026-11-30

## Context

Ask and symbol search rank symbols by terms found in names, qualified names,
signatures, and paths. A question written in Chinese shares no terms with
English identifiers, and the tokenizer treats a run of Chinese text as one
word. On a 4,107-file C# game client whose comments are written in Chinese, a
Chinese question returned unrelated symbols that happened to share one Latin
token such as `buff`.

In that repository the meaning a question asks about is stated in
documentation comments and inline comments. Five questions were answered
equally well by agents limited to grep and by agents using the index, and the
agents using the index fell back to its grep because ask could not rank
Chinese questions.

Documentation comments precede a symbol's span, so attributing a line to the
innermost containing symbol credits them to the enclosing type instead of the
member they describe.

## Decision

- For a query containing Han, Hiragana, Katakana, or Hangul text, split each
  run into overlapping two-character terms, at most 30, and scan verified
  source text for them at query time. A query without such text reads no
  source.
- Attribute each match to the innermost symbol containing its line. A comment
  line directly above a declaration, with only comments, blank lines, or
  annotations between them, belongs to that declaration.
- Weight terms by rarity across symbols. A symbol's evidence is half the terms
  it matches anywhere and half its best four consecutive lines. Evidence is
  scored relative to the best symbol, and the best symbol reaches the full
  score only when it matches about two rare terms or more.
- Add up to 400 points of source evidence to the existing score and report
  `source` in `matchedFields`. An exact match on a rare identifier still ranks
  first.
- Choose the crux window inside a symbol body with the same two-character
  terms.
- Keep comment text out of the structural index. The cache schema does not
  change.

## Consequences

- On the game client, six test questions each place a symbol from the correct
  answer in the top four. Before, the Chinese ones returned unrelated symbols.
- A CJK question costs one pass over the repository text: about 0.3 to 0.7
  seconds on 50.8 MB with a warm source cache. Other questions are unaffected.
- When the repository text exceeds the source cache budget, each CJK question
  rereads the evicted files.
- Matching is literal. There is no word segmentation, no synonym handling, and
  no translation between a Chinese question and English identifiers. A
  one-character query produces no terms.
- English natural-language questions are still ranked by identifiers only.
