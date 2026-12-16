# ADR 0058: xLua hotfixes, global host aliases, protocol anchors, and structural schema v15

- Status: Accepted
- Date: 2026-12-16

## Context

In large Unity C# + xLua + Erlang game repositories, three high-frequency
cross-boundary links break ordinary static call chains:

1. Project-wide Lua global aliases (such as `NetMgr = CS.Game.NetManager`) are
   defined once in a bootstrap file and called across hundreds of Lua modules.
2. `xlua.hotfix(CS.Game.BattleUnit, "ApplyDamage", fn)` (and its table form)
   replaces C# methods at runtime from Lua; editing the C# method without
   knowing a Lua hotfix overrides it is a major source of regressions.
3. Client-to-server protocol dispatch (`sends_proto` / `handles_proto`) and
   code-to-configuration reads (`reads_config`) often cross repository
   boundaries, such as those between a client, a server, and their data.

## Decision

1. Advance `STRUCTURAL_SCHEMA_VERSION` from 14 to 15:
   - Add reference kinds `hotfixes`, `sends_proto`, `handles_proto`, and
     `reads_config` to `STRUCTURAL_REFERENCE_KINDS`.
   - Add an indexed `refs_kind_target` SQLite index on `refs(kind, target_name)`.
   - Reserve `config_rows` and optional `config_rows_fts` tables (populated in
     ADR 0059) so structural schema evolution happens once.
2. Add optional `structural` settings in `.semantic-trellis/config.json`
   (`luaHostAliases`, `protoSenders`, `protoHandlers`, `configReaders`) and
   incorporate a digest of those settings into the effective index fingerprint.
3. Extend `LuaLanguageAdapter` and `host-types.ts` to resolve configured global
   host aliases, emit `hotfixes` edges for `xlua.hotfix(...)` (both string and
   table forms) qualified with `cs::`, and emit `sends_proto`, `handles_proto`,
   and `reads_config` anchors.
4. Extend `ErlangLanguageAdapter` to emit `sends_proto`, `handles_proto`, and
   `reads_config` anchors, and add `ProtoLanguageAdapter` for `.proto` files.
5. Expose `StructuralIndexReader.referencesByKind` and the `queryStructuralBridges`
   application use case so single-repo and multi-repo hosts can stitch C#, Lua,
   Erlang, and config layers without loading the full index.

## Consequences

- Existing SQLite structural indexes (v14) are automatically rebuilt on the next
  refresh to v15.
- Repositories without `config.structural` keep the exact default fingerprint.
