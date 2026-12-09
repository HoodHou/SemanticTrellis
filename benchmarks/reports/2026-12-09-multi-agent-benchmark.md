# SemanticTrellis 0.17.0 multi-agent benchmark

December 9, 2026 · SemanticTrellis 0.17.0 (`ea030e5`) · Claude Code / Antigravity / Codex · 8 agent-model combinations · 544 sessions

Both repositories are anonymized:

- **Project A**: a private C# + Lua codebase, 4,279 files.
- **Project B**: a smaller open-source Python repository, 962 files.

The charts of the HTML report appear here as their data tables.

## Summary

| measure | value |
| --- | ---: |
| sessions completed | 544/544 |
| tokens incl. cached input | 95.7M |
| agent-model combinations | 8 |
| questions (3 backgrounds) | 11 |

- **On Project A (C# + Lua, 4,279 files) every one of the 8 combinations was cheaper with the index.** With the guided rule, paired total tokens fell 30.8% in sum (89 of 112 pairs cheaper), model requests fell 27.9% and tool calls by half; per combination from −8.7% (Codex · GPT-6.2-Sol) to −51.6% (Claude Code · Opus 5.5). Quality did not drop: the score went from 99.2% to 99.5%.

- **It also works without a rule, when the agent is only told to use the index at least once:** all 112 free-choice sessions used trellis, and total tokens fell 25.6% (90/112 pairs cheaper). For Claude Code and Antigravity the guided rule saved as much or more; Codex · GPT-6.2-Sol is the opposite — under the rule it made about 8 trellis calls per Project A question and saved only 8.7%, against 22.7% with free choice.

- **It holds with each agent's own tools too:** Claude Code (Read/Grep/Glob) used 32%–53% fewer tokens with the index, Codex (read-only shell) 29% (Astra) and 13% (Sol); −29.0% over the 5 combinations (29/40 pairs cheaper), requests −39.4%, score 99.7% → 99.9%.

- **On the smaller Python repository, Project B, the effect depends on the host and is flat overall (−0.4%, 28/64 pairs cheaper).** Claude Code and Antigravity mostly saved 9%–15% (Gemini 4 Neon +6%, Sonnet 5.5 flat), while both Codex models used about 30% more: mostly on B2, where they made 10–12 trellis calls per question, for example outgoing traces from the central command dispatcher with maxSourceCharacters up to 29,000, then still read the source piece by piece, roughly doubling their tokens. The score went from 84.3% to 82.6%, within sample noise.

- **The same Claude Opus 5.5 costs very different amounts in different hosts:** on Project A without the index, Antigravity used a median of 338K tokens per question against 123K in Claude Code (about 2.7×); with the index Claude Code saved 52%, Antigravity 24%. Both scored 99%–100%.

- **The cheapest correct answers came from Claude Code · Sonnet 5.5 with the index:** a median of 34K tokens per Project A question (mean 45K) at a 100% score, the lowest of all 50 cells; at a similar score, Codex · GPT-6.2-Sol used a median of 177K and Antigravity · Opus 5.5 259K.

- **The Project A questions are near the ceiling for every flagship and mid-tier model,** so the differences show in cost rather than correctness. Project B separates models more (77%–89% without the index). The one clear model error: in 3 of 4 B2 sessions Sonnet 5.5 followed a look-alike module (an environment-wide cache) instead of the per-table cache chain the question asks about; no other model did.

- **The two judges agreed on 99.2% of Project A facts but only 54.3% of Project B facts:** GPT-6.2-Sol wants every detail of a long compound fact (conditions, exception types) and gives 0.5 when one is missing; Claude Opus 5.5 credits the core claim. The Claude judge scored every combination higher, GPT models included, so no same-vendor preference shows.

- **The index itself is fast:** the trace calls the agents made took a median of 0.02 s, ask 0.56 s; a full Project A build took 33.5 s once, and an unchanged recheck 139 ms.

## Setup

### Agents and models

| agent | version | models | effort |
| --- | --- | --- | --- |
| Claude Code | 2.1.334 | Fable 5.2 · Opus 5.5 · Sonnet 5.5 | `--effort medium` |
| Antigravity CLI (agy) | 1.5.27 | Gemini 4 Neon · Gemini 4 Hydrogen · Claude Opus 5.5 | `medium variants` |
| Codex CLI | 0.173.0 | GPT-6.2-Sol · GPT-6.2-Astra | `model_reasoning_effort="medium"` |

### Corpora and indexes

| project | files | size | indexed files | symbols | references | resolved edges | full build | unchanged recheck | index size |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Project A (C# + Lua) | 4,279 | 61.1 MiB | 4,273 | 101,890 | 237,972 | 141,493 | 33.5 s | 139 ms | 169 MiB |
| Project B (Python) | 962 | 24.6 MiB | 613 | 9,466 | 17,441 | 5,873 | 2.3 s | 97 ms | 17 MiB |

### Questions

| ID | project | kind | facts | topic |
| --- | --- | --- | ---: | --- |
| K1 | Project A | call chain from a description | 4 | Cross-language chain behind a user action |
| K2 | Project A | call chain from a description | 4 | Cross-language chain for an acknowledgement and resend |
| K3 | Project A | call chain from a description | 4 | Cross-language chain for a capability probe |
| N1 | Project A | named function | 7 | Call sites of a method whose name is shared |
| N2 | Project A | named function | 6 | Two-level impact of a function |
| N3 | Project A | named function | 3 | Whether a function still has callers |
| N4 | Project A | named function | 6 | Cross-language chain from a given function name |
| B1 | Project B | call chain from a description | 7 | Preview chain of a controlled write |
| B2 | Project B | call chain from a description | 7 | Cache and parse path of a keyed lookup |
| B3 | Project B | callers of a same-name method | 5 | All call sites of a same-name method |
| B4 | Project B | two-level impact | 5 | Two-level upward impact of a private helper |

### Backgrounds, arms and sample size

| background | corpus | arms | questions | repeats per cell | sessions per combination |
| --- | --- | --- | --- | --- | --- |
| Project A · shared tools | C# + Lua, 4,279 files | no index / index, free choice / index, guided | K1–K3, N1–N4 | 2 | 42 |
| Project B · shared tools | Python, 962 files | no index / index, guided | B1–B4 | 2 | 16 |
| Project A · native tools | same | native tools / native tools + index, guided | K1, K2, N1, N2 | 2 | 16 (not applicable to Antigravity) |

544 sessions over 8 combinations: 74 for each Claude Code and Codex combination, 58 for each Antigravity combination. Every session is a fresh process with no memory or history. "Index" is the SemanticTrellis 0.17.0 MCP server in query mode with five of its six read tools allowed (ask, grep, trace, file_symbols, symbol_search; not graph), bound to a copy of the corpus with a prebuilt index. The no-index arm reads another copy of the same files without an index folder.

### How each agent was isolated

| agent | shared-tools background | native-tools background | trellis |
| --- | --- | --- | --- |
| Claude Code | `--tools ""` removes every built-in tool; only the source MCP server is mounted; `--strict-mcp-config`, `--setting-sources ""`, `--no-session-persistence` | Read, Grep and Glob only (no Bash) | mounted with `--mcp-config`; `--allowedTools` allows the five tools one by one |
| Antigravity | the global mcp_config.json holds only the servers of the current phase; per-session `permissions` allow exactly `mcp(source/…)`, deny `command(*)`, file writes and the web, and deny the built-in read_file on every corpus folder by folder prefix (schema and long-result files stay readable) | not applicable: headless mode approves run_command only by its exact text, wildcard rules and the terminal sandbox do not work on this machine, so these sessions could not search without bypassing every permission check | same, allowing `mcp(trellis/…)` |
| Codex | `codex exec --ephemeral --ignore-user-config -s read-only`; source mounted over MCP with `approval_mode=approve` per tool; the built-in shell cannot be switched off; with the user configuration ignored no Windows sandbox is active, so every shell command is rejected by policy (rejections are counted), and the prompt forbids it too | read-only shell (Codex's only native way to read files), usable once the user's own `windows.sandbox="elevated"` setting is restored | same |

### Prompts

The shared-tools background reuses the wording of the earlier Codex benchmark. The prompts were in Chinese and the answers are in Chinese too; English translations follow.

> Use only the source search, file-listing and line-range read tools that this session provides (source); if trellis is also provided, its index tools may be used too. Do not use the shell, the web, other directories or other services. Based on the source you actually read, answer each sub-question concisely in Chinese, giving repository-relative paths, line numbers and function names. If there is no evidence, say so plainly.

Arm rules: no index "use the ordinary source tools"; free choice "use a trellis read-only index tool at least once, verify with source where needed"; guided:

> Search call-chain questions in this order. When a relevant function name is known, start with trellis's semantic_trellis_trace; when there is only a business description or a protocol number, first use grep to locate the relevant entry point, and trace as soon as you have a function name. Wait for the trace to return and read its source excerpts, then look up only the calls or conditions it has not yet explained. At a break across Lua/C#, keep tracing with the function name on the other side that the returned source exposes; when there is no usable anchor or the trace evidence is insufficient, verify with source.

The native background replaces "source" with "your own tools" ("read-only shell commands" for Codex) and is otherwise the same. Reasoning effort is medium throughout.

### Schedule

Each of the 8 combinations ran in its own lane, all in parallel. Claude Code and Codex lanes ran all their jobs in a seeded random order. Antigravity reads MCP servers from one global file only, and a server it may not call is still shown to the model, so its three lanes ran in synchronised phases that share one server set; the second repeat swaps the order of each pair of phases. Sessions time out after 600 s; a failed session is retried at most twice. The 32 Codex native-background sessions read no source in their first pass because the shell was rejected; after the sandbox fix they were rerun on their own once the Codex lanes had finished (still in seeded random order). The first-pass records are kept in the raw data and excluded from the results.

### Grading

Each question has 3 to 7 reference facts checked against the source (with file and line ranges). Two judges from different vendors — Claude Opus 5.5 (through Claude Code, no tools) and GPT-6.2-Sol (through Codex) — graded each fact 1, 0.5 or 0 without knowing who wrote the answer. The score is the mean of the two judges' fractions. A session that did not complete scores 0. Mechanical checks that need no model: whether the answer names the identifiers of each fact, cites its files, and gives a line within ±3 of a referenced range.

Tokens are always input (including cache reads and writes) plus output. Claude Code: result.usage; Antigravity: the sum of the usage of each agent step (output includes thinking tokens); Codex: turn.completed.usage. Model requests: distinct assistant messages for Claude Code, agent steps for Antigravity; Codex reports none, so they are estimated from gaps of more than a second between events.

## Project A (C#/Lua) · shared tools

The main matrix. All agents use the same source tools (ripgrep search, file listing, numbered reads); the index arms add trellis. 14 sessions per cell (7 questions × 2 repeats).

### Score (mean of two judges, per reference fact)

| agent · model | No index | Index, free choice | Index, guided |
| --- | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% | 100% |
| Claude Code · Opus 5.5 | 99% | 100% | 100% |
| Claude Code · Sonnet 5.5 | 98% | 99% | 100% |
| Antigravity · Gemini 4 Neon | 100% | 100% | 100% |
| Antigravity · Gemini 4 Hydrogen | 97% | 100% | 99% |
| Antigravity · Opus 5.5 | 99% | 100% | 99% |
| Codex · GPT-6.2-Sol | 99% | 98% | 98% |
| Codex · GPT-6.2-Astra | 100% | 100% | 99% |

### Median total tokens per session (input incl. cached + output)

| agent · model | No index | Index, free choice | Index, guided |
| --- | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 110K | 69K | 72K |
| Claude Code · Opus 5.5 | 123K | 91K | 51K |
| Claude Code · Sonnet 5.5 | 73K | 41K | 34K |
| Antigravity · Gemini 4 Neon | 246K | 199K | 156K |
| Antigravity · Gemini 4 Hydrogen | 241K | 187K | 122K |
| Antigravity · Opus 5.5 | 338K | 244K | 259K |
| Codex · GPT-6.2-Sol | 231K | 186K | 177K |
| Codex · GPT-6.2-Astra | 169K | 127K | 104K |

### Change in total tokens of the index arm against the matched baseline (summed over pairs)

| agent · model | arm | Δ | pairs where the index arm was lower |
| --- | --- | ---: | ---: |
| Claude Code · Fable 5.2 | Index, free choice | -21% | 10/14 |
| Claude Code · Fable 5.2 | Index, guided | -32% | 10/14 |
| Claude Code · Opus 5.5 | Index, free choice | -37% | 11/14 |
| Claude Code · Opus 5.5 | Index, guided | -52% | 13/14 |
| Claude Code · Sonnet 5.5 | Index, free choice | -45% | 10/14 |
| Claude Code · Sonnet 5.5 | Index, guided | -45% | 10/14 |
| Antigravity · Gemini 4 Neon | Index, free choice | -23% | 13/14 |
| Antigravity · Gemini 4 Neon | Index, guided | -36% | 12/14 |
| Antigravity · Gemini 4 Hydrogen | Index, free choice | -29% | 13/14 |
| Antigravity · Gemini 4 Hydrogen | Index, guided | -45% | 14/14 |
| Antigravity · Opus 5.5 | Index, free choice | -22% | 11/14 |
| Antigravity · Opus 5.5 | Index, guided | -24% | 11/14 |
| Codex · GPT-6.2-Sol | Index, free choice | -23% | 12/14 |
| Codex · GPT-6.2-Sol | Index, guided | -9% | 10/14 |
| Codex · GPT-6.2-Astra | Index, free choice | -21% | 10/14 |
| Codex · GPT-6.2-Astra | Index, guided | -22% | 9/14 |

### Change in model requests (summed over pairs)

| agent · model | arm | Δ | pairs where the index arm was lower |
| --- | --- | ---: | ---: |
| Claude Code · Fable 5.2 | Index, free choice | -30% | 10/14 |
| Claude Code · Fable 5.2 | Index, guided | -27% | 9/14 |
| Claude Code · Opus 5.5 | Index, free choice | -41% | 13/14 |
| Claude Code · Opus 5.5 | Index, guided | -46% | 13/14 |
| Claude Code · Sonnet 5.5 | Index, free choice | -43% | 11/14 |
| Claude Code · Sonnet 5.5 | Index, guided | -38% | 11/14 |
| Antigravity · Gemini 4 Neon | Index, free choice | -16% | 12/14 |
| Antigravity · Gemini 4 Neon | Index, guided | -23% | 11/14 |
| Antigravity · Gemini 4 Hydrogen | Index, free choice | -24% | 12/14 |
| Antigravity · Gemini 4 Hydrogen | Index, guided | -34% | 11/14 |
| Antigravity · Opus 5.5 | Index, free choice | -18% | 11/14 |
| Antigravity · Opus 5.5 | Index, guided | -18% | 10/14 |
| Codex · GPT-6.2-Sol | Index, free choice | -27% | 12/14 |
| Codex · GPT-6.2-Sol | Index, guided | -10% | 8/14 |
| Codex · GPT-6.2-Astra | Index, free choice | -30% | 10/14 |
| Codex · GPT-6.2-Astra | Index, guided | -32% | 11/14 |

### Per cell

| agent · model | arm | Score | Lines in range | Total tokens (median) | Model requests (median) | Seconds (median) | Tool calls (median) | Sessions that used trellis | Sessions |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | No index | 100% | 100% | 110K | 6 | 51 | 15 | – | 14/14 |
| Claude Code · Fable 5.2 | Index, free choice | 100% | 100% | 69K | 4 | 38 | 7 | 14/14 | 14/14 |
| Claude Code · Fable 5.2 | Index, guided | 100% | 100% | 72K | 4 | 35 | 8 | 10/14 | 14/14 |
| Claude Code · Opus 5.5 | No index | 99% | 99% | 123K | 8 | 47 | 12 | – | 14/14 |
| Claude Code · Opus 5.5 | Index, free choice | 100% | 100% | 91K | 6 | 34 | 8 | 14/14 | 14/14 |
| Claude Code · Opus 5.5 | Index, guided | 100% | 98% | 51K | 4 | 28 | 4 | 14/14 | 14/14 |
| Claude Code · Sonnet 5.5 | No index | 98% | 97% | 73K | 5 | 27 | 10 | – | 14/14 |
| Claude Code · Sonnet 5.5 | Index, free choice | 99% | 97% | 41K | 3 | 19 | 4 | 14/14 | 14/14 |
| Claude Code · Sonnet 5.5 | Index, guided | 100% | 93% | 34K | 3 | 18 | 3 | 13/14 | 14/14 |
| Antigravity · Gemini 4 Neon | No index | 100% | 98% | 246K | 8 | 79 | 26 | – | 14/14 |
| Antigravity · Gemini 4 Neon | Index, free choice | 100% | 100% | 199K | 8 | 78 | 21 | 14/14 | 14/14 |
| Antigravity · Gemini 4 Neon | Index, guided | 100% | 100% | 156K | 7 | 72 | 14 | 14/14 | 14/14 |
| Antigravity · Gemini 4 Hydrogen | No index | 97% | 96% | 241K | 9 | 45 | 23 | – | 14/14 |
| Antigravity · Gemini 4 Hydrogen | Index, free choice | 100% | 98% | 187K | 7 | 42 | 20 | 14/14 | 14/14 |
| Antigravity · Gemini 4 Hydrogen | Index, guided | 99% | 100% | 122K | 6 | 35 | 12 | 14/14 | 14/14 |
| Antigravity · Opus 5.5 | No index | 99% | 100% | 338K | 10 | 62 | 16 | – | 14/14 |
| Antigravity · Opus 5.5 | Index, free choice | 100% | 100% | 244K | 8 | 53 | 12 | 14/14 | 14/14 |
| Antigravity · Opus 5.5 | Index, guided | 99% | 99% | 259K | 8 | 54 | 10 | 14/14 | 14/14 |
| Codex · GPT-6.2-Sol | No index | 99% | 97% | 231K | 7 | 50 | 24 | – | 14/14 |
| Codex · GPT-6.2-Sol | Index, free choice | 98% | 94% | 186K | 5 | 49 | 18 | 14/14 | 14/14 |
| Codex · GPT-6.2-Sol | Index, guided | 98% | 95% | 177K | 6 | 46 | 11 | 14/14 | 14/14 |
| Codex · GPT-6.2-Astra | No index | 100% | 93% | 169K | 6 | 47 | 14 | – | 14/14 |
| Codex · GPT-6.2-Astra | Index, free choice | 100% | 99% | 127K | 4 | 45 | 10 | 14/14 | 14/14 |
| Codex · GPT-6.2-Astra | Index, guided | 99% | 98% | 104K | 4 | 39 | 6 | 14/14 | 14/14 |

### Paired effect (in brackets: pairs where the index arm was lower)

| agent · model | arm | pairs | total tokens | uncached input | requests | seconds | tool calls | score (base → index) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | Index, free choice | 14 | -21% (10/14) | -13% (9/14) | -30% (10/14) | -25% (12/14) | -46% (11/14) | 100% → 100% |
| Claude Code · Fable 5.2 | Index, guided | 14 | -32% (10/14) | -33% (12/14) | -27% (9/14) | -27% (13/14) | -52% (13/14) | 100% → 100% |
| Claude Code · Opus 5.5 | Index, free choice | 14 | -37% (11/14) | -19% (9/14) | -41% (13/14) | -27% (13/14) | -39% (10/14) | 99% → 100% |
| Claude Code · Opus 5.5 | Index, guided | 14 | -52% (13/14) | -40% (14/14) | -46% (13/14) | -33% (13/14) | -60% (13/14) | 99% → 100% |
| Claude Code · Sonnet 5.5 | Index, free choice | 14 | -45% (10/14) | -36% (10/14) | -43% (11/14) | -27% (11/14) | -51% (10/14) | 98% → 99% |
| Claude Code · Sonnet 5.5 | Index, guided | 14 | -45% (10/14) | -46% (10/14) | -38% (11/14) | -29% (11/14) | -59% (10/14) | 98% → 100% |
| Antigravity · Gemini 4 Neon | Index, free choice | 14 | -23% (13/14) | -19% (10/14) | -16% (12/14) | -1% (8/14) | -19% (11/14) | 100% → 100% |
| Antigravity · Gemini 4 Neon | Index, guided | 14 | -36% (12/14) | -34% (12/14) | -23% (11/14) | -16% (10/14) | -44% (14/14) | 100% → 100% |
| Antigravity · Gemini 4 Hydrogen | Index, free choice | 14 | -29% (13/14) | -11% (11/14) | -24% (12/14) | -13% (10/14) | -19% (13/14) | 97% → 100% |
| Antigravity · Gemini 4 Hydrogen | Index, guided | 14 | -45% (14/14) | -25% (13/14) | -34% (11/14) | -22% (10/14) | -46% (14/14) | 97% → 99% |
| Antigravity · Opus 5.5 | Index, free choice | 14 | -22% (11/14) | -17% (10/14) | -18% (11/14) | -19% (11/14) | -30% (10/14) | 99% → 100% |
| Antigravity · Opus 5.5 | Index, guided | 14 | -24% (11/14) | -16% (9/14) | -18% (10/14) | -20% (11/14) | -44% (13/14) | 99% → 99% |
| Codex · GPT-6.2-Sol | Index, free choice | 14 | -23% (12/14) | -1% (5/14) | -27% (12/14) | -45% (12/14) | -27% (13/14) | 99% → 98% |
| Codex · GPT-6.2-Sol | Index, guided | 14 | -9% (10/14) | +11% (7/14) | -10% (8/14) | -42% (10/14) | -48% (14/14) | 99% → 98% |
| Codex · GPT-6.2-Astra | Index, free choice | 14 | -21% (10/14) | -43% (13/14) | -30% (10/14) | -9% (8/14) | -40% (11/14) | 100% → 100% |
| Codex · GPT-6.2-Astra | Index, guided | 14 | -22% (9/14) | -30% (10/14) | -32% (11/14) | -16% (10/14) | -59% (13/14) | 100% → 99% |

### Score per question · No index

| agent · model | K1 | K2 | K3 | N1 | N2 | N3 | N4 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Claude Code · Opus 5.5 | 100% | 100% | 100% | 100% | 96% | 100% | 100% |
| Claude Code · Sonnet 5.5 | 100% | 100% | 94% | 100% | 100% | 100% | 92% |
| Antigravity · Gemini 4 Neon | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Antigravity · Gemini 4 Hydrogen | 100% | 100% | 100% | 100% | 98% | 83% | 100% |
| Antigravity · Opus 5.5 | 100% | 100% | 100% | 96% | 100% | 100% | 100% |
| Codex · GPT-6.2-Sol | 100% | 100% | 100% | 100% | 100% | 100% | 96% |
| Codex · GPT-6.2-Astra | 100% | 100% | 100% | 100% | 100% | 100% | 98% |

### Score per question · Index, free choice

| agent · model | K1 | K2 | K3 | N1 | N2 | N3 | N4 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Claude Code · Opus 5.5 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Claude Code · Sonnet 5.5 | 97% | 100% | 100% | 100% | 98% | 100% | 100% |
| Antigravity · Gemini 4 Neon | 100% | 100% | 100% | 100% | 98% | 100% | 100% |
| Antigravity · Gemini 4 Hydrogen | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Antigravity · Opus 5.5 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Codex · GPT-6.2-Sol | 100% | 100% | 100% | 100% | 100% | 92% | 96% |
| Codex · GPT-6.2-Astra | 100% | 100% | 100% | 100% | 100% | 100% | 100% |

### Score per question · Index, guided

| agent · model | K1 | K2 | K3 | N1 | N2 | N3 | N4 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Claude Code · Opus 5.5 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Claude Code · Sonnet 5.5 | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Antigravity · Gemini 4 Neon | 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| Antigravity · Gemini 4 Hydrogen | 100% | 97% | 100% | 100% | 100% | 96% | 100% |
| Antigravity · Opus 5.5 | 100% | 100% | 100% | 100% | 100% | 96% | 100% |
| Codex · GPT-6.2-Sol | 100% | 100% | 100% | 100% | 98% | 92% | 98% |
| Codex · GPT-6.2-Astra | 100% | 100% | 100% | 100% | 100% | 96% | 100% |

## Project B (Python) · shared tools

A second corpus, Project B: a smaller open-source Python repository with questions written for this run. 8 sessions per cell (4 questions × 2 repeats).

### Score (mean of two judges, per reference fact)

| agent · model | No index | Index, guided |
| --- | ---: | ---: |
| Claude Code · Fable 5.2 | 89% | 84% |
| Claude Code · Opus 5.5 | 89% | 86% |
| Claude Code · Sonnet 5.5 | 77% | 64% |
| Antigravity · Gemini 4 Neon | 87% | 87% |
| Antigravity · Gemini 4 Hydrogen | 82% | 84% |
| Antigravity · Opus 5.5 | 85% | 88% |
| Codex · GPT-6.2-Sol | 83% | 85% |
| Codex · GPT-6.2-Astra | 84% | 83% |

### Median total tokens per session (input incl. cached + output)

| agent · model | No index | Index, guided |
| --- | ---: | ---: |
| Claude Code · Fable 5.2 | 101K | 89K |
| Claude Code · Opus 5.5 | 123K | 117K |
| Claude Code · Sonnet 5.5 | 91K | 109K |
| Antigravity · Gemini 4 Neon | 216K | 230K |
| Antigravity · Gemini 4 Hydrogen | 263K | 242K |
| Antigravity · Opus 5.5 | 478K | 447K |
| Codex · GPT-6.2-Sol | 185K | 256K |
| Codex · GPT-6.2-Astra | 162K | 218K |

### Change in total tokens of the index arm against the matched baseline (summed over pairs)

| agent · model | arm | Δ | pairs where the index arm was lower |
| --- | --- | ---: | ---: |
| Claude Code · Fable 5.2 | Index, guided | -9% | 6/8 |
| Claude Code · Opus 5.5 | Index, guided | -12% | 6/8 |
| Claude Code · Sonnet 5.5 | Index, guided | +0% | 4/8 |
| Antigravity · Gemini 4 Neon | Index, guided | +6% | 4/8 |
| Antigravity · Gemini 4 Hydrogen | Index, guided | -15% | 5/8 |
| Antigravity · Opus 5.5 | Index, guided | -11% | 2/8 |
| Codex · GPT-6.2-Sol | Index, guided | +31% | 1/8 |
| Codex · GPT-6.2-Astra | Index, guided | +30% | 0/8 |

### Change in model requests (summed over pairs)

| agent · model | arm | Δ | pairs where the index arm was lower |
| --- | --- | ---: | ---: |
| Claude Code · Fable 5.2 | Index, guided | -13% | 6/8 |
| Claude Code · Opus 5.5 | Index, guided | -25% | 8/8 |
| Claude Code · Sonnet 5.5 | Index, guided | -17% | 6/8 |
| Antigravity · Gemini 4 Neon | Index, guided | +6% | 4/8 |
| Antigravity · Gemini 4 Hydrogen | Index, guided | -14% | 5/8 |
| Antigravity · Opus 5.5 | Index, guided | -13% | 2/8 |
| Codex · GPT-6.2-Sol | Index, guided | +20% | 1/8 |
| Codex · GPT-6.2-Astra | Index, guided | +25% | 0/8 |

### Per cell

| agent · model | arm | Score | Lines in range | Total tokens (median) | Model requests (median) | Seconds (median) | Tool calls (median) | Sessions that used trellis | Sessions |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | No index | 89% | 100% | 101K | 6 | 50 | 18 | – | 8/8 |
| Claude Code · Fable 5.2 | Index, guided | 84% | 99% | 89K | 6 | 47 | 15 | 8/8 | 8/8 |
| Claude Code · Opus 5.5 | No index | 89% | 98% | 123K | 10 | 60 | 16 | – | 8/8 |
| Claude Code · Opus 5.5 | Index, guided | 86% | 98% | 117K | 8 | 48 | 14 | 8/8 | 8/8 |
| Claude Code · Sonnet 5.5 | No index | 77% | 87% | 91K | 8 | 32 | 14 | – | 8/8 |
| Claude Code · Sonnet 5.5 | Index, guided | 64% | 71% | 109K | 7 | 31 | 12 | 8/8 | 8/8 |
| Antigravity · Gemini 4 Neon | No index | 87% | 100% | 216K | 9 | 84 | 23 | – | 8/8 |
| Antigravity · Gemini 4 Neon | Index, guided | 87% | 98% | 230K | 9 | 86 | 24 | 8/8 | 8/8 |
| Antigravity · Gemini 4 Hydrogen | No index | 82% | 98% | 263K | 10 | 51 | 26 | – | 8/8 |
| Antigravity · Gemini 4 Hydrogen | Index, guided | 84% | 98% | 242K | 10 | 52 | 25 | 8/8 | 8/8 |
| Antigravity · Opus 5.5 | No index | 85% | 98% | 478K | 13 | 71 | 20 | – | 8/8 |
| Antigravity · Opus 5.5 | Index, guided | 88% | 99% | 447K | 12 | 69 | 20 | 8/8 | 8/8 |
| Codex · GPT-6.2-Sol | No index | 83% | 99% | 185K | 6 | 49 | 20 | – | 8/8 |
| Codex · GPT-6.2-Sol | Index, guided | 85% | 98% | 256K | 8 | 54 | 20 | 8/8 | 8/8 |
| Codex · GPT-6.2-Astra | No index | 84% | 99% | 162K | 6 | 53 | 16 | – | 8/8 |
| Codex · GPT-6.2-Astra | Index, guided | 83% | 100% | 218K | 7 | 59 | 12 | 8/8 | 8/8 |

### Paired effect (in brackets: pairs where the index arm was lower)

| agent · model | arm | pairs | total tokens | uncached input | requests | seconds | tool calls | score (base → index) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | Index, guided | 8 | -9% (6/8) | -15% (7/8) | -13% (6/8) | -10% (7/8) | -15% (6/8) | 89% → 84% |
| Claude Code · Opus 5.5 | Index, guided | 8 | -12% (6/8) | -9% (5/8) | -25% (8/8) | +10% (5/8) | -18% (7/8) | 89% → 86% |
| Claude Code · Sonnet 5.5 | Index, guided | 8 | +0% (4/8) | -8% (5/8) | -17% (6/8) | -9% (6/8) | -12% (7/8) | 77% → 64% |
| Antigravity · Gemini 4 Neon | Index, guided | 8 | +6% (4/8) | +7% (4/8) | +6% (4/8) | +10% (3/8) | +2% (3/8) | 87% → 87% |
| Antigravity · Gemini 4 Hydrogen | Index, guided | 8 | -15% (5/8) | +1% (4/8) | -14% (5/8) | -1% (3/8) | -6% (4/8) | 82% → 84% |
| Antigravity · Opus 5.5 | Index, guided | 8 | -11% (2/8) | +4% (3/8) | -13% (2/8) | -6% (3/8) | -1% (2/8) | 85% → 88% |
| Codex · GPT-6.2-Sol | Index, guided | 8 | +31% (1/8) | -2% (5/8) | +20% (1/8) | +7% (1/8) | -8% (5/8) | 83% → 85% |
| Codex · GPT-6.2-Astra | Index, guided | 8 | +30% (0/8) | +28% (1/8) | +25% (0/8) | +9% (2/8) | -19% (6/8) | 84% → 83% |

### Score per question · No index

| agent · model | B1 | B2 | B3 | B4 |
| --- | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 86% | 89% | 85% | 95% |
| Claude Code · Opus 5.5 | 88% | 80% | 92% | 95% |
| Claude Code · Sonnet 5.5 | 80% | 46% | 85% | 95% |
| Antigravity · Gemini 4 Neon | 91% | 88% | 80% | 88% |
| Antigravity · Gemini 4 Hydrogen | 89% | 80% | 68% | 90% |
| Antigravity · Opus 5.5 | 79% | 84% | 85% | 92% |
| Codex · GPT-6.2-Sol | 82% | 82% | 78% | 90% |
| Codex · GPT-6.2-Astra | 82% | 82% | 85% | 88% |

### Score per question · Index, guided

| agent · model | B1 | B2 | B3 | B4 |
| --- | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 82% | 80% | 80% | 92% |
| Claude Code · Opus 5.5 | 80% | 84% | 85% | 95% |
| Claude Code · Sonnet 5.5 | 82% | 21% | 65% | 88% |
| Antigravity · Gemini 4 Neon | 93% | 88% | 80% | 88% |
| Antigravity · Gemini 4 Hydrogen | 93% | 80% | 75% | 88% |
| Antigravity · Opus 5.5 | 84% | 82% | 98% | 90% |
| Codex · GPT-6.2-Sol | 86% | 75% | 88% | 90% |
| Codex · GPT-6.2-Astra | 79% | 75% | 92% | 88% |

## Project A · each agent's native tools

Each agent reads the repository with its own built-in tools (Claude Code: Read/Grep/Glob; Codex: read-only shell); the index arm adds trellis. Not applicable to Antigravity (see Setup). 8 sessions per cell.

### Score (mean of two judges, per reference fact)

| agent · model | Native tools | Native tools + index, guided |
| --- | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% |
| Claude Code · Opus 5.5 | 100% | 100% |
| Claude Code · Sonnet 5.5 | 98% | 100% |
| Codex · GPT-6.2-Sol | 100% | 99% |
| Codex · GPT-6.2-Astra | 100% | 100% |

### Median total tokens per session (input incl. cached + output)

| agent · model | Native tools | Native tools + index, guided |
| --- | ---: | ---: |
| Claude Code · Fable 5.2 | 116K | 72K |
| Claude Code · Opus 5.5 | 111K | 66K |
| Claude Code · Sonnet 5.5 | 72K | 53K |
| Codex · GPT-6.2-Sol | 229K | 220K |
| Codex · GPT-6.2-Astra | 179K | 78K |

### Change in total tokens of the index arm against the matched baseline (summed over pairs)

| agent · model | arm | Δ | pairs where the index arm was lower |
| --- | --- | ---: | ---: |
| Claude Code · Fable 5.2 | Native tools + index, guided | -34% | 6/8 |
| Claude Code · Opus 5.5 | Native tools + index, guided | -32% | 5/8 |
| Claude Code · Sonnet 5.5 | Native tools + index, guided | -53% | 6/8 |
| Codex · GPT-6.2-Sol | Native tools + index, guided | -13% | 6/8 |
| Codex · GPT-6.2-Astra | Native tools + index, guided | -29% | 6/8 |

### Change in model requests (summed over pairs)

| agent · model | arm | Δ | pairs where the index arm was lower |
| --- | --- | ---: | ---: |
| Claude Code · Fable 5.2 | Native tools + index, guided | -38% | 7/8 |
| Claude Code · Opus 5.5 | Native tools + index, guided | -48% | 7/8 |
| Claude Code · Sonnet 5.5 | Native tools + index, guided | -53% | 6/8 |
| Codex · GPT-6.2-Sol | Native tools + index, guided | -16% | 5/8 |
| Codex · GPT-6.2-Astra | Native tools + index, guided | -45% | 7/8 |

### Per cell

| agent · model | arm | Score | Lines in range | Total tokens (median) | Model requests (median) | Seconds (median) | Tool calls (median) | Sessions that used trellis | Sessions |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | Native tools | 100% | 100% | 116K | 6 | 49 | 16 | – | 8/8 |
| Claude Code · Fable 5.2 | Native tools + index, guided | 100% | 100% | 72K | 4 | 32 | 6 | 8/8 | 8/8 |
| Claude Code · Opus 5.5 | Native tools | 100% | 100% | 111K | 6 | 44 | 10 | – | 8/8 |
| Claude Code · Opus 5.5 | Native tools + index, guided | 100% | 100% | 66K | 4 | 31 | 4 | 8/8 | 8/8 |
| Claude Code · Sonnet 5.5 | Native tools | 98% | 100% | 72K | 5 | 28 | 8 | – | 8/8 |
| Claude Code · Sonnet 5.5 | Native tools + index, guided | 100% | 100% | 53K | 3 | 17 | 3 | 8/8 | 8/8 |
| Codex · GPT-6.2-Sol | Native tools | 100% | 96% | 229K | 7 | 63 | 12 | – | 8/8 |
| Codex · GPT-6.2-Sol | Native tools + index, guided | 99% | 92% | 220K | 7 | 51 | 13 | 8/8 | 8/8 |
| Codex · GPT-6.2-Astra | Native tools | 100% | 96% | 179K | 7 | 56 | 6 | – | 8/8 |
| Codex · GPT-6.2-Astra | Native tools + index, guided | 100% | 96% | 78K | 2 | 34 | 2 | 8/8 | 8/8 |

### Paired effect (in brackets: pairs where the index arm was lower)

| agent · model | arm | pairs | total tokens | uncached input | requests | seconds | tool calls | score (base → index) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | Native tools + index, guided | 8 | -34% (6/8) | -20% (6/8) | -38% (7/8) | -37% (8/8) | -58% (7/8) | 100% → 100% |
| Claude Code · Opus 5.5 | Native tools + index, guided | 8 | -32% (5/8) | -2% (4/8) | -48% (7/8) | -33% (8/8) | -60% (7/8) | 100% → 100% |
| Claude Code · Sonnet 5.5 | Native tools + index, guided | 8 | -53% (6/8) | -28% (4/8) | -53% (6/8) | -45% (5/8) | -68% (5/8) | 98% → 100% |
| Codex · GPT-6.2-Sol | Native tools + index, guided | 8 | -13% (6/8) | +2% (3/8) | -16% (5/8) | -23% (8/8) | -12% (5/8) | 100% → 99% |
| Codex · GPT-6.2-Astra | Native tools + index, guided | 8 | -29% (6/8) | -29% (6/8) | -45% (7/8) | -35% (8/8) | -27% (6/8) | 100% → 100% |

### Score per question · Native tools

| agent · model | K1 | K2 | N1 | N2 |
| --- | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% | 100% | 100% |
| Claude Code · Opus 5.5 | 100% | 100% | 100% | 100% |
| Claude Code · Sonnet 5.5 | 100% | 97% | 96% | 100% |
| Codex · GPT-6.2-Sol | 100% | 100% | 100% | 100% |
| Codex · GPT-6.2-Astra | 100% | 100% | 100% | 100% |

### Score per question · Native tools + index, guided

| agent · model | K1 | K2 | N1 | N2 |
| --- | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 100% | 100% | 100% | 100% |
| Claude Code · Opus 5.5 | 100% | 100% | 100% | 100% |
| Claude Code · Sonnet 5.5 | 100% | 100% | 100% | 100% |
| Codex · GPT-6.2-Sol | 100% | 100% | 100% | 98% |
| Codex · GPT-6.2-Astra | 100% | 100% | 100% | 100% |

## Tool behaviour

### Did the free-choice arm use the index?

| agent · model | sessions that used trellis | traces per session | most used trellis tools (calls) | tool calls before the first trellis call (median) |
| --- | ---: | ---: | --- | ---: |
| Claude Code · Fable 5.2 | 14/14 | 0.7 | grep 11, trace 10, ask 6, symbol_search 1 | 0.0 |
| Claude Code · Opus 5.5 | 14/14 | 0.9 | trace 12, grep 6, ask 4, file_symbols 1 | 0.0 |
| Claude Code · Sonnet 5.5 | 14/14 | 0.7 | grep 16, trace 10, ask 5 | 0.0 |
| Antigravity · Gemini 4 Neon | 14/14 | 1.3 | trace 18, grep 12, symbol_search 9, ask 2 | 5.0 |
| Antigravity · Gemini 4 Hydrogen | 14/14 | 1.2 | trace 17, grep 12, symbol_search 9, ask 1 | 5.0 |
| Antigravity · Opus 5.5 | 14/14 | 0.6 | grep 13, trace 8, symbol_search 2 | 3.0 |
| Codex · GPT-6.2-Sol | 14/14 | 0.9 | trace 13, ask 4, grep 2, symbol_search 1 | 0.0 |
| Codex · GPT-6.2-Astra | 14/14 | 1.1 | trace 16, ask 4, grep 3 | 0.0 |

### Average tool calls per session, by kind

| agent · model | arm | source | trellis | native | Antigravity schema/overflow reads | failed calls | tool result bytes (median) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | No index | 16.4 | 0.0 | 0.0 | 0.0 | 0.23 | 45K |
| Claude Code · Fable 5.2 | Index, free choice | 6.4 | 2.0 | 0.0 | 0.0 | 0.00 | 42K |
| Claude Code · Fable 5.2 | Index, guided | 9.0 | 1.3 | 0.0 | 0.0 | 0.05 | 33K |
| Claude Code · Fable 5.2 | Native tools | 0.0 | 0.0 | 14.8 | 0.0 | 0.12 | 60K |
| Claude Code · Fable 5.2 | Native + index, guided | 0.0 | 2.4 | 3.9 | 0.0 | 0.12 | 41K |
| Claude Code · Opus 5.5 | No index | 15.0 | 0.0 | 0.0 | 0.0 | 0.09 | 40K |
| Claude Code · Opus 5.5 | Index, free choice | 7.1 | 1.6 | 0.0 | 0.0 | 0.00 | 25K |
| Claude Code · Opus 5.5 | Index, guided | 7.0 | 1.5 | 0.0 | 0.0 | 0.00 | 20K |
| Claude Code · Opus 5.5 | Native tools | 0.0 | 0.0 | 12.5 | 0.0 | 0.00 | 38K |
| Claude Code · Opus 5.5 | Native + index, guided | 0.0 | 3.2 | 1.8 | 0.0 | 0.00 | 38K |
| Claude Code · Sonnet 5.5 | No index | 11.5 | 0.0 | 0.0 | 0.0 | 0.00 | 31K |
| Claude Code · Sonnet 5.5 | Index, free choice | 2.9 | 2.2 | 0.0 | 0.0 | 0.00 | 21K |
| Claude Code · Sonnet 5.5 | Index, guided | 4.7 | 2.3 | 0.0 | 0.0 | 0.09 | 18K |
| Claude Code · Sonnet 5.5 | Native tools | 0.0 | 0.0 | 12.6 | 0.0 | 0.00 | 38K |
| Claude Code · Sonnet 5.5 | Native + index, guided | 0.0 | 2.1 | 1.9 | 0.0 | 0.00 | 28K |
| Antigravity · Gemini 4 Neon | No index | 21.9 | 0.0 | 0.0 | 3.0 | 0.09 | 50K |
| Antigravity · Gemini 4 Neon | Index, free choice | 12.9 | 2.9 | 0.0 | 5.6 | 0.07 | 43K |
| Antigravity · Gemini 4 Neon | Index, guided | 10.0 | 3.2 | 0.0 | 4.5 | 0.09 | 22K |
| Antigravity · Gemini 4 Hydrogen | No index | 22.0 | 0.0 | 0.0 | 2.6 | 0.18 | 41K |
| Antigravity · Gemini 4 Hydrogen | Index, free choice | 11.0 | 2.8 | 0.0 | 5.5 | 0.29 | 23K |
| Antigravity · Gemini 4 Hydrogen | Index, guided | 9.2 | 3.0 | 0.0 | 4.9 | 0.14 | 19K |
| Antigravity · Opus 5.5 | No index | 16.7 | 0.0 | 0.0 | 2.1 | 0.09 | 33K |
| Antigravity · Opus 5.5 | Index, free choice | 7.9 | 1.6 | 0.1 | 3.1 | 0.50 | 19K |
| Antigravity · Opus 5.5 | Index, guided | 8.4 | 2.6 | 0.0 | 2.6 | 0.45 | 24K |
| Codex · GPT-6.2-Sol | No index | 23.4 | 0.0 | 0.0 | 0.0 | 0.18 | 54K |
| Codex · GPT-6.2-Sol | Index, free choice | 16.7 | 1.4 | 0.0 | 0.0 | 0.00 | 58K |
| Codex · GPT-6.2-Sol | Index, guided | 7.6 | 7.4 | 0.0 | 0.0 | 0.09 | 42K |
| Codex · GPT-6.2-Sol | Native tools | 0.0 | 0.0 | 13.9 | 0.0 | 1.25 | 76K |
| Codex · GPT-6.2-Sol | Native + index, guided | 0.0 | 10.0 | 2.2 | 0.0 | 0.50 | 73K |
| Codex · GPT-6.2-Astra | No index | 15.5 | 0.0 | 0.0 | 0.0 | 0.09 | 34K |
| Codex · GPT-6.2-Astra | Index, free choice | 7.4 | 1.6 | 0.0 | 0.0 | 0.00 | 20K |
| Codex · GPT-6.2-Astra | Index, guided | 3.6 | 5.1 | 0.0 | 0.0 | 0.09 | 23K |
| Codex · GPT-6.2-Astra | Native tools | 0.0 | 0.0 | 8.0 | 0.0 | 1.12 | 31K |
| Codex · GPT-6.2-Astra | Native + index, guided | 0.0 | 4.8 | 1.1 | 0.0 | 0.00 | 16K |

### Protocol deviations

A session deviates when it calls a native tool in the shared-tools background, or a source tool in the native background. In all, 1 session deviated (Antigravity · Opus 5.5), with one call: `native:run_command`. Codex sessions in the shared-tools background that tried the shell and were rejected by policy: none.

### Session completion

Of 544 sessions, 0 did not complete; 2 retries in all.

## Same model, different host

Claude Opus 5.5 ran in both Claude Code (CC) and Antigravity (AG) with the same questions, tools and rules; differences come only from the host's system prompt, tool wrapping and reasoning setting (CC with --effort medium, AG with claude-opus-5-5-medium). Tokens are medians.

| background | arm | CC score | CC tokens | CC requests | CC s | AG score | AG tokens | AG requests | AG s |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Project A · shared tools | No index | 99% | 123K | 8 | 47 | 99% | 338K | 10 | 62 |
| Project A · shared tools | Index, free choice | 100% | 91K | 6 | 34 | 100% | 244K | 8 | 53 |
| Project A · shared tools | Index, guided | 100% | 51K | 4 | 28 | 99% | 259K | 8 | 54 |
| Project B · shared tools | No index | 89% | 123K | 10 | 60 | 85% | 478K | 13 | 71 |
| Project B · shared tools | Index, guided | 86% | 117K | 8 | 48 | 88% | 447K | 12 | 69 |

## Grading reliability

Both judges graded every answer fact by fact: 544 answers, 2,820 facts. Exact agreement on 87%, within half a point on 100%.

### Average score from each judge per combination (checking for same-vendor preference)

| agent · model | Claude Opus 5.5 judge | GPT-6.2-Sol judge | difference (points) | contradictions (Claude judge) | contradictions (GPT judge) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Claude Code · Fable 5.2 | 99% | 95% | +4.2 | 0 | 2 |
| Claude Code · Opus 5.5 | 99% | 95% | +4.4 | 0 | 13 |
| Claude Code · Sonnet 5.5 | 95% | 91% | +4.7 | 16 | 48 |
| Antigravity · Gemini 4 Neon | 99% | 94% | +5.3 | 0 | 0 |
| Antigravity · Gemini 4 Hydrogen | 98% | 91% | +6.5 | 0 | 2 |
| Antigravity · Opus 5.5 | 99% | 93% | +6.8 | 0 | 9 |
| Codex · GPT-6.2-Sol | 99% | 92% | +6.6 | 0 | 4 |
| Codex · GPT-6.2-Astra | 99% | 93% | +6.0 | 0 | 4 |

Correlation of the mechanical checks with the judged score (session-level Pearson r): identifiers 0.90, files 0.61, lines ±3 0.51

## Product-side metrics

Index cost is separate and not counted in any session: a full Project A build took 33.5 s, Project B 2.3 s; an unchanged recheck took 139 ms / 97 ms.

Elapsed seconds from call to result of the trellis calls the agents actually made, taken from each host's event stream. They include the host's own relay overhead, not just the server's query time. Antigravity stores long results in a file and reports 0 bytes for them, so the byte column mostly reflects Claude Code and Codex.

| tool | calls | median s | P95 s | result bytes (median) | Claude Code median | Antigravity median | Codex median |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `trace` | 710 | 0.02 | 0.10 | 4.1K | 0.03 | 0.02 | 0.02 |
| `grep` | 189 | 0.03 | 0.40 | 2.1K | 0.03 | 0.03 | 0.02 |
| `ask` | 43 | 0.56 | 1.22 | 6.1K | 0.55 | 0.51 | 0.76 |
| `symbol_search` | 27 | 0.13 | 0.62 | 5.5K | 0.36 | 0.10 | 0.85 |
| `file_symbols` | 5 | 0.01 | 0.01 | 7.8K | 0.01 | 0.00 | – |

## Limitations and threats

- **Seconds are affected by parallel load.** Eight lanes ran at once, and both judges ran alongside for most of the run; machine load and service latency were not controlled. Treat seconds as indicative. Tokens and requests do not depend on local load.

- **Absolute tokens are not comparable across hosts.** Each host sends its own system prompt, tool descriptions and cache accounting with every request (Codex alone sends about 20,000 tokens per request), so the main measure of the SemanticTrellis effect is the paired difference within one combination, on the same question and repeat.

- **Codex request counts are estimates** (a gap of more than a second between events counts as a new request). Codex calls several MCP tools from one script inside a single request, so its ratio of tool calls to requests differs from the other two hosts.

- **Antigravity arms ran in phases, not interleaved**, with its three models in parallel inside a phase. Its built-in Gemini documentation MCP server was visible to the model (calls denied). It reads MCP tool schemas and long tool results through read_file; those reads are counted separately and not as deviations. The CLI updated itself to 1.5.27 twenty minutes before the run; every recorded session used that version.

- **The native background differs by agent:** Claude Code uses Read/Grep/Glob, Codex only a read-only sandboxed shell, and Antigravity is not applicable. It compares each agent's everyday way of reading a repository, not one tool set.

- **The judges are language models.** The report gives their per-fact agreement and each judge's scores so that a same-vendor preference would show; the mechanical checks need no model and serve as a cross-check.

- **Where the questions come from.** K1–K3 and N1–N4 are reused from the earlier Codex benchmark; their reference lines match this corpus copy byte for byte. B1–B4 were written for this run by a sub-agent; every call site of B3 and B4 and the key lines of B1 and B2 were re-derived with ripgrep. Some questions are near the ceiling, so the differences show mostly in cost.

- **Sample size.** 8 to 14 sessions per cell. An earlier measurement on this machine found about 11% token variation between two identical runs; differences smaller than that should not be read as effects.

- **Anonymized corpora.** Project A is private. This report names neither project and quotes no file paths, identifiers or business descriptions from either one. The full report with those details stays outside the repository.

- **One setting.** Medium reasoning effort and Chinese prompts for every model; other efforts, languages and larger repositories are not covered. Index build time is reported separately and not charged to any session.

## Reproduction and raw data

The raw data stays outside the repository because it quotes Project A source: the questions with reference facts and line ranges, every session record with its answer and tool calls, the excluded first-pass Codex native rows, both judges' grades, the aggregates, environment and index statistics, and the scripts.

The pipeline runs in this order: prepare the corpus copies and indexes, assemble the questions, run the sessions, grade them with both judges, aggregate, then render the reports. The 32 Codex native sessions were rerun with the sandbox setting restored, and a parser fix reclassified 154 Antigravity calls that name an MCP tool directly (`mcp_<server>_<tool>`) from native to MCP calls. The product is SemanticTrellis 0.17.0 (commit `ea030e5`). Antigravity's MCP configuration was restored to empty after the run.
