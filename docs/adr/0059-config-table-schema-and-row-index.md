# ADR 0059: Separate configuration schemas from row data and index config rows in SQLite

- Status: Accepted
- Date: 2026-12-16

## Context

Game repositories rely heavily on large configuration tables (`.strellis.json`
workbook projections, `.csv` sheets, and generated Erlang `data_*.erl` lookup
modules) containing thousands of rows, Chinese designer descriptions, and
cross-table foreign keys (`skill -> buff -> effect`).

Previously, `StrellisJsonLanguageAdapter` extracted at most 40 row IDs per
sheet as `variable` symbols, truncated whole files at 300 symbols, and emitted
no cross-table foreign-key edges (`references: []`).

## Decision

1. Separate configuration **schema** from **row data**:
   - Store table/sheet symbols, field symbols (with types and Chinese comments
     in signatures), and cross-table foreign-key `references` (`config::<stem>`)
     in the structural symbol graph.
   - Store all data rows in a dedicated `config_rows` SQLite table (plus an
     optional `config_rows_fts` trigram FTS5 index, with a `LIKE` fallback for
     short 1–2 character CJK queries or SQLite builds without FTS5), keeping
     row counts unbounded without bloating the symbol table.
   - Preserve legacy `variable` row-id symbols only on compact `.strellis.json`
     sheets (`<= 40` rows) for backward compatibility.
2. Add native `.csv` configuration support (`CsvConfigLanguageAdapter`) with
   automatic detection of game-style type and Chinese comment header rows.
3. Extend `ErlangLanguageAdapter` to extract literal `get/find/row` map/record
   clauses (including `<<"..."/utf8>>` Chinese strings) from `data_*` / `cfg_*`
   / `config_*` modules into `config_rows` and emit `table`/`field`/foreign-key
   schema symbols.
4. Expose indexed configuration queries through `StructuralIndexReader`
   (`configTables`, `queryConfigRows`) and `queryProjectConfig` (CLI
   `query-config` and MCP `semantic_trellis_query_config`).

## Consequences

- Agents can trace code -> config schema -> foreign-key target tables AND
  directly look up specific row IDs or Chinese designer text across thousands
  of rows in milliseconds without loading files into context.
