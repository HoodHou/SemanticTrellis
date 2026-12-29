# ADR 0057: Erlang structural contributions and CLI `--` operand termination

- Status: Accepted
- Date: 2026-12-16

## Context

Server-side repositories in mixed C# / Lua / Erlang game projects rely on
Erlang/OTP modules (`.erl`) and headers (`.hrl`). Without a native Erlang
adapter, server queries fall back to text-only search without module, export,
record, macro, OTP callback, or `Mod:Fun/Arity` call-chain resolution.

Additionally, `@ast-grep/lang-erlang` is not published on npm, and
`SemanticTrellis`'s `LanguageAdapter.extract` contract is synchronous and
zero-network.

Separately, the CLI option parser treated every argument starting with `-` as a
flag even after a `--` separator. Queries starting with a dash such as
`-record(` were misread as unknown flags, causing the repository path operand
to be interpreted as the search pattern.

## Decision

1. Add a synchronous, zero-dependency TypeScript Erlang lexer and structural
   adapter (`src/adapters/erlang/erlang-adapter.ts`) for `.erl` and `.hrl`:
   - Extracts `module`, `record` (with child `field` symbols), `type`,
     `variable` / parameterized macro (`-define`), and multi-clause `function`
     symbols with exact arity (`callArity: { min: arity, max: arity }`).
   - Annotates exported functions (`-export`) and standard OTP behaviour
     callbacks (`gen_server`, `gen_statem`, `gen_fsm`, `gen_event`,
     `supervisor`, `application`) in their signatures.
   - Emits `import` (`-include` / `-include_lib`), `implements`
     (`-behaviour` / `-behavior`), `call` (local, `Mod:Fun`, `fun Mod:Fun/A`,
     and literal `apply`/`spawn*` MFA calls), `invoke` (dynamic `Var:Fun`),
     and `references` (`#record{}` / `?MACRO`).
   - Treat `.erl` and `.hrl` as one language family (`erl`) in the resolver and
     support Erlang `Mod:Fun/Arity` and `Fun/Arity` queries in
     `resolveSymbolQuery`.
2. Teach `parseArguments` in `src/cli/index.ts` to recognize `--` as the
   standard end-of-options marker so every following argument is kept verbatim
   as a positional operand.

## Consequences

- Existing indexes advance their `INDEX_FINGERPRINT` (`erlang:erlang-v1`,
  `RESOLVER_VERSION = 7`) and re-resolve existing files without re-parsing
  unchanged languages. They index `.erl`/`.hrl` files once
  `source.extensions` of the project lists them, which `strellis init` does
  for a new project; see ADR 0061 for one that was set up earlier.
- Programs that call the CLI can safely pass leading-dash patterns like
  `strellis grep --no-refresh --json -- -record( <repo>`.
