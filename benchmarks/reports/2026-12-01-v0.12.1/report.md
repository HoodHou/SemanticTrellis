# SemanticTrellis 0.12.1 benchmark on a private Python repository

December 1, 2026 · Windows x64 · Six paired trials per version

**Version 0.12.1 found a newly created Python file on the very next read in all six trials. Version 0.12.0 missed it on all six.** The successful read took a median of 303 ms, including refresh. The cost on an unchanged repository was 1.84 ms per freshness check (40.25 ms versus 38.41 ms). Building from an empty index took about 1.84 seconds in both versions.

## Corpus and measurement

- Product commits were `2c87d3a5f561a05d69688be9a5c97566b9d26133` (0.12.0) and `8e3c4317aaa6a623c9a9aefc24064a8a1fa2e3bb` (0.12.1). Each was compiled from its own clean checkout with the same installed, lockfile-matched dependency versions.
- The corpus is one commit of a private Python repository with 962 tracked files. This report names neither the repository nor any file path or identifier in it. Each trial initialized an empty curated graph in a new clone and committed the local setup before measurement. Both versions indexed 613 files, 9,466 symbols, 17,441 references and 5,721 resolved edges. The SQLite file was 13.19 MiB in every trial. Zero parser diagnostics were recorded; 10,955 references were unresolved and another 765 were ambiguous.
- Six pairs ran serially on an AMD Ryzen 7 7700X, 16 logical CPUs, 31.73 GiB RAM, Windows build 19045, Node.js 24.13.0, Git 2.53.0.windows.2 and ripgrep 15.1.0. Pair order alternated AB/BA. Each version in each pair had a fresh application process and an empty index. Cold-build timings exclude cloning, initialization and module import. The operating-system file cache was uncontrolled.
- Each read operation had one untimed warm-up and seven timed samples per trial, with rotating operation order. The table pools the 42 samples per version and operation. P50 is the median and P95 uses nearest rank. Single-event workloads below use the median and full range of six trials. Differences are descriptive; these runs establish no release-wide performance threshold.

## Query latency

Elapsed wall time in milliseconds. All product queries except the explicitly unprobed read used the default freshness check. CLI and ripgrep times include process creation and captured output. In-process queries exclude transport and formatting.

| Operation | 0.12.0 P50 | 0.12.0 P95 | 0.12.1 P50 | 0.12.1 P95 |
| --- | ---: | ---: | ---: | ---: |
| Unchanged index, default freshness check | 38.41 | 40.73 | 40.25 | 45.76 |
| Unchanged index, freshness check disabled | 1.96 | 2.31 | 1.93 | 2.36 |
| Ask for a function by a description, in process | 40.02 | 42.45 | 41.63 | 45.80 |
| Trace incoming calls to one function, in process | 38.25 | 42.01 | 39.59 | 43.51 |
| Scoped literal grep, in process | 40.10 | 43.10 | 42.24 | 46.05 |
| Scoped literal grep, fresh CLI process | 186.45 | 195.52 | 191.72 | 224.68 |
| Same literal with ripgrep, fresh process | 35.18 | 42.90 | 35.91 | 44.45 |

Both CLIs found all four literal occurrences of one function name under `src`. SemanticTrellis emitted 627 bytes of human-readable, symbol-grouped output. Ripgrep emitted 243 bytes of path, line and match text. For this lookup, the median fresh SemanticTrellis CLI invocation took 5.34 times as long as ripgrep under 0.12.1. The unchanged ripgrep command is a run-to-run timing control across the two version slots.

## Build and change detection

| Workload | 0.12.0 median [min, max] | 0.12.1 median [min, max] |
| --- | ---: | ---: |
| Empty-index build (ms) | 1,842 [1,811, 2,050] | 1,836 [1,805, 2,035] |
| Process peak RSS through end of build (MiB) | 241.3 [240.5, 271.2] | 242.9 [231.7, 273.4] |
| First read after adding a function to a tracked file (ms) | 192 [187, 195] | 196 [191, 222] |
| First read after adding a file in a schema-only directory (ms) | 38 [37, 39], missed 6/6 | 303 [286, 323], found 6/6 |

The tracked edit added a named function to one source file. Every trial reparsed exactly one file and returned the new symbol. The separate new-file case wrote a named function in a directory that otherwise held only two JSON schemas. Success required the symbol to appear on the first ordinary file-symbol lookup. The old version's 38 ms measures time to report a miss. The benchmark only checked that first read.

## Retrieval checks

The expected symbols were chosen from the pinned source before timing. Each question searched `src` with the default freshness check and a four-hit limit. Ranks were identical across all trials and both versions.

| Query | Expected definition | Rank |
| --- | --- | ---: |
| The name of a function | That function | 1 |
| Four words that describe a second function of the same file | That function | 1 |
| Four words that describe a function of another file | That function | Outside top 4 |

Both versions also returned the expected directed edge from the first function to the second in a one-hop incoming trace. These three queries and one edge are targeted checks. They do not estimate repository-wide retrieval accuracy or agent token savings.

## Built-in workloads on 0.12.1

The repository's two existing benchmark programs ran serially after the paired trials. These use generated data. The memory suite ran one fresh process per size on call-dense C# files of approximately 180 KiB each. Peak RSS is sampled by the harness. Heap is measured after forced garbage collection. The query batch is five rounds of grep, ask and trace (15 calls total).

| C# files | Source (MiB) | References | Build (s) | Build peak RSS (MiB) | Post-build heap (MiB) | Query batch (s) | One-file refresh (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20 | 3.6 | 59,480 | 3.33 | 361.4 | 35.9 | 0.48 | 253 |
| 40 | 7.1 | 118,400 | 6.40 | 415.8 | 37.4 | 0.82 | 277 |
| 80 | 14.2 | 236,560 | 12.79 | 479.9 | 44.7 | 1.51 | 287 |

All three incremental builds parsed and resolved one file. [Structural memory samples](structural-memory.jsonl)

The filesystem suite used two generated trees without Git. Warm read times are medians of 15 calls per shape. Each discovery time is one observation from file creation through refresh, using the harness's parsed-file signal and 100 ms polling interval after a miss.

| Indexed files | Directories | Warm freshness check (ms) | Read without check (ms) | New file beside subdirectories (ms) | New file beside assets (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 160 | 57 | 11.4 | 1.7 | 65.0 | 78.4 |
| 1,800 | 761 | 105.2 | 1.8 | 291.2 | 290.9 |

Both shapes stayed below the 768-directory threshold. Larger filesystem-only trees and other private repositories were outside this run. [Filesystem freshness samples](filesystem-freshness.jsonl)

## Reproduction and raw data

From the SemanticTrellis repository root, with the pinned commits available locally and the package dependencies installed, run the following commands. The paired runner takes a local Git repository, a JSON file that describes the corpus, and a new JSON output path. The description names the revision, the three questions, and the files that the change workloads touch; the head of the runner documents it. The one used here is not published. The runner compiles both product commits, creates disposable corpus clones and writes the individual samples. No external service is needed for the benchmark itself.

```powershell
npm run verify
node benchmarks/reports/2026-12-01-v0.12.1/run.mjs '<corpus repository>' '<corpus description.json>' "$env:TEMP\benchmark-rerun.json"
node --expose-gc benchmarks/structural-store-memory.mjs --sizes 20,40,80 --file-kb 180 --json
node benchmarks/freshness-probe.mjs --no-git --shapes '40+10,450+240' --rounds 15 --json
```

The initial product verification passed 193 tests in 38 files, type checking and compilation. A final workspace verification passed 200 tests in 39 files after concurrent CLI and MCP changes appeared in the working tree. The paired runner compiled its own pinned checkouts. The built-in suites used the application layer, whose sources and benchmark programs matched the measured release. [Paired runner](run.mjs) · [All paired samples and checks](results.json)
