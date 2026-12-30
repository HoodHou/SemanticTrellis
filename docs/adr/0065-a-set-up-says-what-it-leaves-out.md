# ADR 0065: A set-up says which directories it leaves out

- Status: Accepted
- Date: 2026-12-30
- Amends: ADR 0028, ADR 0046, ADR 0061

## Context

`strellis init` writes a list of directory names into
`source.excludeDirectories`: `build`, `dist`, `obj`, `Library`, `vendor`, and
others that mostly hold what a program wrote. A name matches a directory
anywhere in the tree and in any letter case.

A private C# project has a feature called Build, with its classes in two
directories of that name and in a `Library` inside of one of them. The defaults
hid these 39 files. Nothing in `init`, `structure`, or `status` said so, and a
search for one of the classes found nothing. ADR 0061 closed the same gap for
file types that the configuration does not list.

`init` also adds `/.semantic-trellis/local/` to the `.gitignore` of the
repository. That project is a working copy of another version control system,
so it got a new file that nothing there reads.

## Decision

### Excluded directories that hold source are named

- A scan counts the files that an adapter reads and that lie in a directory
  that is excluded by its name alone. The header of the index keeps the counts
  by directory, and `init`, `structure`, and `status` name them, those first
  whose name is written in another letter case than in the list, as `Build`
  is, then those with the most files.
- The notice says what to do: take the name off the list, and list by path
  each directory of that name that should stay out. An entry with a path
  silences it, because somebody chose that directory.
- What cannot be source of the project is not counted: the directories of
  tools, which are those that start with a dot, `node_modules`, `venv`, and
  `__pycache__`; the files that a C# build writes, such as
  `Shop.AssemblyInfo.cs`; and what an ignore file leaves out, or Git.
- With Git the counts come from the list of files that Git gives. Without it,
  the excluded directories are read, the upper levels first, at most 100
  directories in one of them and 1,000 in all. A count that is not complete
  is given as "at least". At most 20 directories are named.
- A search that finds nothing answers with `excludedFiles`, for the excluded
  directories in or around the path it was limited to. The outline of a file
  that is not indexed and the reasons of `impact` name the directory that
  keeps the file out.
- The two header rows are optional and need no schema version, as in ADR
  0061. The counts are those of the last scan.

The defaults stay as they are, and so does the comparison of names.

### An entry that starts with a slash is a path

`/build` in `source.excludeDirectories` is the directory `build` in the root
and no other. Release 0.20.0 took the slash away and left out every directory
of that name, so the advice above could not be followed for a directory in the
root.

### No `.gitignore` without Git

`init` adds the entry to `.gitignore` only when the root lies in a Git working
tree, that is when it or a directory above it holds a `.git`. Elsewhere it
says that `.semantic-trellis/local` belongs in no version control. Running
`init` once more after `git init` adds the entry.

## Alternatives considered

- Drop `build` and `Library` from the defaults. Both names also catch what
  they are meant for. The `Library` of the Unity project in the same tree has
  1,952 C# files that Unity wrote or copied, and without Git no ignore file
  has to say so.
- Compare names with regard to letter case. It would have shown 32 of the 39
  files and still hidden the ones in `Library`. It would also index
  directories in existing projects that nobody asked for, and the list decides
  what is put up for review and what an AI bootstrap may disclose. ADR 0061
  never widens it unasked for that reason.
- Look at the directories at `init` and write only the paths of those that
  hold no source. A directory that a build creates later would then be
  indexed.
- An entry that makes an exception, `!src/Build`. An older version would take
  it for a name that nothing has and leave the directory out without a word.
  Taking the name off and listing paths works with every version.
- A command that changes the list. The notice names the file and the two
  edits, and somebody has to decide which directories are source.
- Exclude the index from version control by a `.gitignore` inside of
  `.semantic-trellis/local/`. It would still be a file for Git in a tree
  without Git.

## Consequences

On a copy of that project with the default configuration:

| | Before | After |
| --- | --- | --- |
| Hidden files that `init`, `structure`, and `status` name | 0 | 86, with all 39 |
| Files that `init` writes | 3 | 2 |
| Seconds for `init` | 0.13 | 0.15 |

- The 86 files lie in six directories. The 39 are named with their copies in
  a sibling project, three more C# files in a directory `Build`, and five
  documents in a directory called `coverage`.
- Without the ignore file of the project the answer is "at least 146" files in
  nine directories. The six with the 39 files and their copies come first.
- The first 100 directories of the largest excluded one, with 18,256 entries,
  are read in 5 ms. Only a scan counts. A read that finds the index fresh does
  no more than before.

Still not covered:

- A file that is added to an excluded directory is counted at the next scan
  and not before, because the stamp of ADR 0028 does not look into such a
  directory.
- A trace of a name that is declared only in an excluded directory is a miss
  that does not name the directory. A search for the name does.
- A generated directory that no ignore file names and that holds files of an
  indexed type is reported until its path is listed.
