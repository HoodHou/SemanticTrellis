# Keeping the curated graph current

Besides the structural index, a repository can hold a curated graph in
`.semantic-trellis/graph.json`: systems and their relationships, each citing
its source paths. The graph is reviewed and committed; the index under
`.semantic-trellis/local/` is disposable and never committed.

Reading code needs none of this. Change the graph only when the user asks for
it.

## Rules

- Never change `.semantic-trellis/graph.json` by hand. Every change is a patch
  applied with `strellis curate`, which audits the whole result and writes
  only a valid graph.
- Show the patch to the user and obtain approval before `strellis curate`.
  The CLI applies a valid patch at once.
- `strellis sync` records what changed and queues it for review. It never
  rewrites a classification by itself, and neither should you without review.
- The first full review of a repository sends its source to the agent in
  chunks. It runs through the MCP server, which asks for the user's approval
  of that disclosure; see `docs/ai-bootstrap.md` in the SemanticTrellis
  repository. Never pass `--allow-source-disclosure` to `strellis bootstrap`
  unless the user has seen `strellis bootstrap-preview` and approved it.

## After code changes

1. `strellis sync` records added, changed, and removed files and how many
   review items are pending.
2. `strellis review-context --json` returns the review package. Its
   `candidatePatch` covers implementation-only edits and pure file moves. Its
   `draftPatch` covers signature changes, changed references between files,
   additions, and removals: update the node text in it, and add
   `mark-reviewed` for a path only after its node text is right. Never apply
   an unchanged draft as if the review were done.
3. Write the patch to a file and show it to the user.
4. After approval, `strellis curate <patch-file>`.
5. `strellis audit` checks graph integrity, provenance, and source coverage.
   It exits with 1 when it finds an error.

## A patch

```json
{
  "schemaVersion": 1,
  "operations": [
    {
      "op": "upsert-node",
      "node": {
        "id": "repository-foundation",
        "name": "Repository Foundation",
        "kind": "system",
        "summary": "Owns the repository entry point and foundational behavior.",
        "sources": [{ "path": "src/index.ts", "role": "primary" }],
        "tags": ["foundation"],
        "status": "approved",
        "locked": true
      }
    },
    { "op": "mark-reviewed", "paths": ["src/index.ts"] }
  ]
}
```

A node can also have `aliases`, other names that people use for it, which a
search of the graph finds, and `skills`, the names of skills that govern its
files. A read that shows those files names the skills.

The operations are `upsert-node`, `remove-node`, `upsert-edge`,
`remove-edge`, and `mark-reviewed`. A node id is stable and never derived from
the display name. Removing a node requires removing its edges in the same
patch, and changing a locked node requires `"overrideLocked": true` on the
operation.
