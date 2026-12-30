# Storage model

## Design rule

Canonical decisions and disposable computation must never share authority.

## Canonical files

### `.semantic-trellis/config.json`

Versioned project policy:

- project identity;
- source extensions;
- excluded directories, by name anywhere in any letter case, or by path from
  the root for an entry with a slash (ADR 0065);
- maximum source file size;
- review and audit thresholds;
- optionally, the names by which the project's code reaches another layer:
  Lua globals that stand for host types, and the functions that send a
  protocol, handle one, or read a configuration table (ADR 0058).

An upgrade never changes this file. `strellis init --add-extensions` adds
source extensions to it on request, because the list also decides what is put
up for review and what an AI bootstrap may disclose (ADR 0061).

### `.semantic-trellis/graph.json`

Versioned curated graph:

- stable semantic nodes, with optional aliases and governing skills;
- typed semantic edges;
- source provenance;
- approval and lock state.

These files are intended to be reviewed and committed.

## Local files

### `.semantic-trellis/local/snapshot.json`

A content-hash inventory of the last observed repository state. It is a local
optimization and can be rebuilt.

### `.semantic-trellis/local/review-queue.json`

Pending bootstrap and maintenance work. It records which files changed, why
they require review, which curated nodes may be affected, and an optional
structural delta. `review_context` can turn implementation-only edits and pure
moves into a candidate patch, and other structural deltas into a draft patch
that still requires validate-token-apply. The delta names the change class, moved paths, symbol
signature changes, and cross-file reference changes. Entries created before
that field existed are read with a null delta. Entries selected
by `mark-reviewed` participate in the curation validation token so a newer delta
for the same path cannot be cleared by an older approval.

### `.semantic-trellis/local/structural-index.sqlite`

Disposable per-file structural contributions and their resolved edges, stored
in one SQLite database that is read through indexes and never loaded as a
whole. Each contribution is keyed by repository-relative path, source hash,
language, and extractor version and contains symbols, unresolved references,
and parser diagnostics. Callable symbols include accepted argument ranges,
references include observed argument counts, C# declarations record partial
identity, a C# field, property, or event records the type it is declared
with, and Python and Lua dynamic calls use the `invoke` relation.

The database has one table each for files, symbols, references, and parser
diagnostics, a table that maps each symbol id to an integer key, a table of
definition names that changed since the last resolution pass, a table of the
names the calls of each file are made through, and a key-value table for the
header. A resolved edge is a reference row that carries the key of its target
symbol; there is no separate edge table. Indexes on symbol name, qualified
name, reference owner, reference target, and reference target name replace
the lookup maps that earlier versions kept in memory.

A reference that several copies of one declaration answer, declarations of
the same kind, qualified name, and file name in different directories,
resolves to the copy whose path shares the most directories with the file of
the reference; copies that are equally near leave it without a target.

A call such as `session.Player.Bag.Clear()` is made through `Player` and
`Bag`, and it resolves by the types those members are declared with. A file
is resolved again, without being parsed, when a declaration changes whose
name one of its references has or one of its calls is made through. A member
counts as changed when the type of its value does.

A Lua call on `self` in a method of a class is looked up in that class and
in the classes above it. The same table of names holds, under a prefix of
their own, the classes that the calls of a file were looked up in, and the
file is resolved again when one of them changes its base, disappears, or
appears. The base of a class is its `extends` reference; no table was added
for it.

Two full-text tables answer searches without reading every row. One holds a
trigram index over each symbol's search text and path, so a search text of
three characters or more finds its symbols directly. The other holds, per file,
the two-character Chinese, Japanese, and Korean terms of the source text, so a
question in such a script reads only the files that contain one of its terms,
and the words of that text, so a search for a whole word reads only the files
that hold it. A word is a longest run of ASCII letters, digits, and
underscores of at most 64 characters; a file with a longer run stores one
term that says so.
Neither table stores text. A third table, `source_words`, holds every word
those files were ever given, and a trigram index over it names the words that
hold a text of three characters or more, so a search for a part of a word
asks for the files of those words. Words are only added to it until the index
is rebuilt. A SQLite build without the full-text module creates none of
these; search then reads every symbol row and every file, with the same
results.

The header stores repository revision and untracked state, the extractor
fingerprint, metric totals, whether the last build completed, a digest of the
source policy that the last scan followed, the number of files of each
extension that an adapter reads and that policy does not list, the number of
files in directories that the policy excludes by name, and, for an
index built without Git, a stamp of the source tree as the last scan read it.
Each file
row stores its resolution metrics. An unchanged file reuses its rows without
parsing, and a changed file replaces only its own rows. A build commits the
rows of up to 64 parsed files in one transaction, and likewise the resolved
targets of up to 64 files. A clean Git tree whose
revision matches the index skips the repository scan. A read compares the
size and modification time of every indexed file and a stamp of the source
tree. The stamp digests, for every directory a source scan would enter, the
names of its subdirectories and indexable files and the size and modification
time of its `.gitignore`. Without Git the scan follows the `.ignore` and
`.rgignore` files of the tree: what they ignore is neither indexed nor
stamped, and the files themselves are stamped like a `.gitignore`. With Git
the stamp is kept in memory: repeated reads
in one process skip Git status while it is unchanged, and a tree of more than
768 directories is not stamped, so every read of it asks Git. Without Git the
scan stores the stamp in the header and a read walks the tree to compare,
without starting Git; a process reuses the walk of a tree of more than 768
directories for ten times as long as that walk took, and repeats it sooner
when a directory that holds source changed. A missing or different extractor
fingerprint forces one rebuild, and a different source policy one scan.

The current structural cache schema is version 15, stored in the database's
`user_version`. A database of another version is emptied and rebuilt, and a
file that is not a database is replaced. Version 15 adds the `refs_kind_target`
index on `(kind, target_name)` for cross-boundary bridges (`hotfixes`,
`sends_proto`, `handles_proto`, `reads_config`), plus `config_rows` and an
optional `config_rows_fts` trigram index that store unbounded configuration rows
outside the symbol table (see ADRs 0058 and 0059); version 14 stores numbers and runs
that start with a digit among the words of a file, marks a file that holds a
run too long to be a word, and adds the vocabulary of those words; version 13
added the words of each
file to the table of source terms and an index on the declared type of a
member; version 12 added that declared type
and the table of the names that calls are made through; version 11
added the two full-text tables; version 10 moved the index into SQLite. The
tree stamp, the digest of the source policy, and the counts of files that it
does not list or excludes by name are optional header rows: an index stored
without them is scanned once to record them. Version 8 adds heading, table, and
sheet symbols plus `references` edges for Markdown links and code-to-document
or code-to-projection mentions. Version 9 stored newline-delimited records in
`structural-index.jsonl`, and earlier versions one JSON document in
`structural-index.json`; both files are removed when the database is created.

While a process has the index open, SQLite keeps `structural-index.sqlite-wal`
and `structural-index.sqlite-shm` next to it and removes them when the last
connection closes. No process keeps the index open between calls.

### `.semantic-trellis/local/agent-bootstrap.json`

The resumable Agent AI-review session: frozen snapshot digest, disclosure
approval, stable chunk units, chunk summaries, file summaries, reuse counters,
coverage, and the completed curated-graph digest. Source text is never stored in
this file; it is reread from the frozen hash when an approved Agent asks for a
batch.

### `.semantic-trellis/local/projection-index.json`

Disposable projection-index schema version 1 caches Git-visible unsupported
artifact hashes, size and modification-time hints, parsed projection metadata,
repository revision, and sidecar hashes. It contains no unsupported artifact
bytes or normalized projection body. A changed source invalidates only
projections bound to that source hash.

### Repository projection sidecars

`.strellis.json` and `.strellis.md` files are reviewable, source-bound derived
evidence. Projection schema version 1 records the original path and SHA-256,
media type, producer tool and version, omissions, and warnings. Registration
normalizes the sidecar deterministically and writes only the exact
`<source-path>.strellis.json` or `<source-path>.strellis.md` target after token
validation. Sidecars participate in normal eligible-text snapshots, but they do
not share authority with the curated graph.

Local files are ignored by Git and are never authoritative.

Only the five local runtime documents above should persist between normal sessions.
One-off probes, temporary MCP callers, and applied patch payloads belong in a
temporary workspace and should be removed after handoff. Durable curation
history is the versioned graph and Git history, not an accumulation of helper
files under `local/`.

## Stable identity

Node IDs are explicit opaque strings chosen at curation time. Display names,
file paths, and symbol names may change without changing node identity.

A locked node cannot be modified or removed by an ordinary patch. An explicit
reviewed operation must set `overrideLocked: true`; this intent is visible in
the patch and still passes through the validation-token workflow.

Edge IDs are explicit and stable so reviews can update an edge without relying
on array position.

## Graph patch format

The initial patch format supports:

- `upsert-node`
- `remove-node`
- `upsert-edge`
- `remove-edge`
- `mark-reviewed`

Patches are validated as a complete transaction. If the resulting graph has a
dangling edge or duplicate identity, nothing is written.

## Schema evolution

Every canonical and local document contains `schemaVersion`. A change that
cannot be read backward-compatibly requires:

1. a new schema version;
2. an ADR;
3. an explicit migration;
4. round-trip tests.
