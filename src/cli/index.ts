#!/usr/bin/env node

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agentAsk,
  agentBridges,
  agentConfigQuery,
  agentFileSymbols,
  agentGrep,
  agentImpact,
  agentSymbolSearch,
  agentTrace,
  analyzeProjectImpact,
  askProject,
  auditProject,
  buildStructuralIndex,
  curateProject,
  getAgentBootstrapStatus,
  getFileSymbols,
  buildReviewContext,
  changedFilesOf,
  grepStructure,
  initializeProject,
  previewAgentBootstrap,
  projectStatus,
  queryProjectConfig,
  queryStructuralBridges,
  searchProjectSymbols,
  startAgentBootstrap,
  syncProject,
  traceProjectStructure,
  type TableTypes,
  type TraceMentions,
  type TraceTypeUsers,
} from "../application/index.js";
import type { AuditIssue } from "../domain/model.js";
import {
  STRUCTURAL_REFERENCE_KINDS,
  traceDirectionOf,
  type LeftOutFiles,
  type StructuralReferenceKind,
} from "../domain/structural.js";
import { VERSION } from "../version.js";

const HELP = `SemanticTrellis ${VERSION}

Usage:
  strellis init [repository] [--add-extensions "<.ext>,<.ext>"]
  strellis bootstrap [repository] [--allow-source-disclosure] [--max-chunk-characters N]
  strellis bootstrap-preview [repository]
  strellis bootstrap-status [repository]
  strellis curate <patch-file> [repository]
  strellis sync [repository]
  strellis review-context [repository] [--in <path>] [--include-unclassified] [--json]
  strellis audit [repository]
  strellis status [repository]
  strellis structure [repository] [--json]
  strellis grep <pattern> [repository] [--regex] [--ignore-case] [--kinds "<kind>,<kind>"] [--in <path>] [--context-lines N] [--include-body] [--max-hit-characters N] [--no-refresh] [--include-unindexed] [--json | --agent]
  strellis symbols <file> [repository] [--offset N] [--max-symbol-characters N] [--include-body] [--no-refresh] [--json | --agent]
  strellis trace <symbol or text> [repository] [--direction incoming|outgoing|both] [--depth N] [--follow] [--include-body] [--no-refresh] [--json]
  strellis trace <symbol> [repository] --agent [--also <symbol>]... [--direction incoming|outgoing|both] [--depth N] [--limit N] [--no-body] [--no-refresh]
  strellis search-symbols <query> [repository] [--limit N] [--in <path>] [--no-refresh] [--json | --agent]
  strellis ask <query> [repository] [--limit N] [--in <path>] [--full] [--no-body] [--no-refresh] [--json | --agent]
  strellis query-config [repository] [--table <name>] [--id <rowId>] [--query <text>] [--limit N] [--no-refresh] [--json | --agent]
  strellis bridges [repository] [--kinds "<kind>,<kind>"] [--target <text>] [--limit N] [--offset N] [--no-refresh] [--json | --agent]
  strellis impact --files "<path>,<path>" [repository] [--max-callers N] [--no-refresh] [--json | --agent]
  strellis mcp [repository] [--mode query] [--no-refresh]
  strellis version
  strellis help

Lifecycle:
  init       Create versioned project metadata and an empty curated graph, or
             list more file types in an existing configuration. Names the
             directories with source that the configuration leaves out.
  bootstrap  Freeze the repository and start or resume full Agent-driven AI review.
  bootstrap-preview  Show the source-disclosure manifest without returning source.
  bootstrap-status  Show full-review coverage and current bootstrap stage.
  curate     Apply an explicit, validated graph patch.
  sync       Record repository deltas and classify structural review items.
  review-context  Show the incremental review package and candidate patch.
  audit      Verify graph integrity, provenance, and source coverage.
  status     Show the current repository and review state.
  structure  Build or incrementally refresh disposable structural contributions.
  grep       Search indexed source, group hits by symbol, and deprioritize tests.
  symbols    List symbols extracted from one source file.
  trace      Walk resolved structural references around a symbol, or around the symbols that hold a text.
             A class also lists the files that use it or one of its members.
  search-symbols  Rank structural symbols by natural-language terms and graph importance.
  ask        Return ranked symbols, callee cruxes, curated nodes, and bounded source.
  query-config  Find rows of indexed configuration tables by table, row ID, or text.
  bridges    List references that cross a layer: xLua hotfixes, protocols, and table reads.
  impact     Say how much review a change to some files needs, and why.
  mcp        Serve SemanticTrellis tools and resources over stdio.

Reads that do not refresh:
  --no-refresh  Answer from the index as it is stored: no file is checked and
                nothing is repaired. Only a missing index is built. The source
                of a file that changed since is left out, and the answer names
                the file. A grep searches such a file as it is on disk. It
                then also searches the text files outside the index that are
                nearest to the root, and says when it left some out.
                --include-unindexed searches all of them, refreshed or not.

For agents:
  --agent    Print one line of the compact JSON that the MCP read tools return,
             with their defaults. A trace then takes two levels in both
             directions with bounded source, and a text that names no symbol
             is a miss. The agent skill in skills/semantic-trellis uses this.
`;

export interface CliIo {
  out(message: string): void;
  error(message: string): void;
}

const consoleIo: CliIo = {
  out: (message) => console.log(message),
  error: (message) => console.error(message),
};

function rootFrom(argument: string | undefined): string {
  return resolve(argument ?? process.cwd());
}

/**
 * Names the file types that the configuration keeps out of the index, with
 * the command that lists them. The command names the repository: run anywhere
 * else without it, it would start a project there.
 */
function unlistedNotice(root: string, unlistedFiles: Record<string, number> | undefined): string | null {
  const counts = Object.entries(unlistedFiles ?? {});
  if (counts.length === 0) return null;
  const files = counts.reduce((total, [, count]) => total + count, 0);
  const types = counts.map(([extension, count]) => `${extension} (${count})`).join(", ");
  const extensions = counts.map(([extension]) => extension).join(",");
  return `Not indexed: ${files} file(s) whose type source.extensions does not list: ${types}.\n` +
    `To index them: strellis init --add-extensions "${extensions}" "${root}"`;
}

/** The excluded directories that a line of text names. */
const EXCLUDED_DIRECTORIES_NAMED = 10;

/**
 * Names the directories that hold source files and that the configuration
 * leaves out by their name alone, and says how to change that.
 */
function excludedNotice(root: string, result: LeftOutFiles): string | null {
  const counts = Object.entries(result.excludedFiles ?? {});
  if (counts.length === 0) return null;
  const files = counts.reduce((total, [, count]) => total + count, 0);
  const directories = counts
    .slice(0, EXCLUDED_DIRECTORIES_NAMED)
    .map(([directory, count]) => `${directory} (${count})`)
    .join(", ");
  const more = counts.length - EXCLUDED_DIRECTORIES_NAMED;
  return `Not indexed: ${result.excludedFilesTruncated === true ? "at least " : ""}${files} file(s) ` +
    "of an indexed type in directories that source.excludeDirectories excludes by name, in any letter case: " +
    `${directories}${more > 0 ? ` and ${more} more` : ""}.\n` +
    `To index them, remove the name from that list in "${join(root, ".semantic-trellis", "config.json")}", ` +
    'and list by path, such as "/build" or "tools/build", each directory of that name that should stay out.';
}

/** Names the files that only the configuration keeps out of the index. */
function printLeftOut(root: string, result: LeftOutFiles, io: CliIo): void {
  for (const notice of [unlistedNotice(root, result.unlistedFiles), excludedNotice(root, result)]) {
    if (notice !== null) io.out(notice);
  }
}

// The changed files that a line of text names.
const STALE_FILES_NAMED = 10;

/** Names the files that a read met and that the index no longer describes, after what the read did. */
function staleNotice(did: string, staleFiles: readonly string[] | undefined): string | null {
  if (staleFiles === undefined || staleFiles.length === 0) return null;
  const more = staleFiles.length - STALE_FILES_NAMED;
  return `${did}, because changed or deleted since the index was built: ` +
    `${staleFiles.slice(0, STALE_FILES_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

/** How many there are, and how many of them the lines below leave out. */
function counted(listed: number, omitted: number): string {
  return `${listed + omitted}${omitted > 0 ? ` (${omitted} not listed)` : ""}`;
}

/** Who uses a type: the files that reference it or a member of it, then those that only name it. */
function printTypeUsers(users: TraceTypeUsers, io: CliIo): void {
  const listed = (shown: number, total: number): string => shown < total ? ` (${shown} listed)` : "";
  io.out(
    `Users of ${users.symbolId}, by a reference to it or to a member: ` +
      `${users.totalReferences} references in ${users.totalFiles} files${listed(users.files.length, users.totalFiles)}.`,
  );
  for (const file of users.files) {
    const uses = file.uses.map(({ member, symbolName, lines, omittedLines }) =>
      `${member} from ${symbolName} L${lines.join(",")}${omittedLines > 0 ? `+${omittedLines}` : ""}`);
    io.out(`  ${file.path} · ${file.references} · ${uses.join("; ")}`);
  }
  if (users.totalMentions === null) {
    io.out(`Other types are named like ${users.of}, so files that only name it are not counted.`);
    return;
  }
  io.out(`Files that only name it: ${users.totalMentions}${listed(users.mentions.length, users.totalMentions)}.`);
  for (const mention of users.mentions) io.out(`  ${mention.path}:L${mention.line} · ${mention.text}`);
}

/** The classes that carry the name of a table which no code reads by it. */
function printTableTypes(result: TableTypes, table: string, io: CliIo): void {
  if (result.types === undefined) return;
  const more = result.omittedTypes === undefined ? "" : ` (${result.omittedTypes} more not listed)`;
  io.out(`No code reads a table by the name ${table}. Classes that carry it, as classes generated from tables do${more}:`);
  for (const users of result.types) printTypeUsers(users, io);
  io.out("For the members and the source of one: strellis trace <class>.");
  const stale = staleNotice("Not read", result.staleFiles);
  if (stale !== null) io.out(stale);
}

function formatIssue(issue: AuditIssue): string {
  return `${issue.severity.toUpperCase()} ${issue.code} [${issue.subject}] ${issue.message}`;
}

interface ParsedArguments {
  positionals: string[];
  flags: Set<string>;
  options: Map<string, string>;
}

function parseArguments(
  values: string[],
  valueOptions: Set<string> = new Set(),
  repeated?: Map<string, string[]>,
): ParsedArguments {
  const positionals: string[] = [];
  const flags = new Set<string>();
  const options = new Map<string, string>();
  let endOfOptions = false;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === undefined) continue;
    if (endOfOptions) {
      positionals.push(value);
      continue;
    }
    if (value === "--") {
      endOfOptions = true;
      continue;
    }
    const collected = repeated?.get(value);
    if (valueOptions.has(value) || collected) {
      const optionValue = values[index + 1];
      if (optionValue === undefined || (collected && optionValue.startsWith("--"))) {
        throw new Error(`${value} requires a value.`);
      }
      if (collected) collected.push(optionValue);
      else options.set(value, optionValue);
      index += 1;
    } else if (value.startsWith("-")) {
      flags.add(value);
    } else {
      positionals.push(value);
    }
  }
  return { positionals, flags, options };
}

function positiveInteger(value: string | undefined, fallback: number, option: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${option} must be a non-negative integer.`);
  return parsed;
}

/** An integer option that leaves the default to the agent read when absent. */
function optionalInteger(parsed: ParsedArguments, option: string): number | undefined {
  const value = parsed.options.get(option);
  return value === undefined ? undefined : positiveInteger(value, 0, option);
}

/**
 * The words of a list. PowerShell takes an unquoted `a,b` for two values, and
 * the launcher that npm writes for it hands them on as `a b`.
 */
function listOf(value: string): string[] {
  return value.trim().split(/[\s,]+/);
}

function kindsOf(parsed: ParsedArguments): string[] | undefined {
  const value = parsed.options.get("--kinds");
  return value === undefined ? undefined : listOf(value).filter(Boolean);
}

export async function runCli(args: string[], io: CliIo = consoleIo): Promise<number> {
  const [command = "help", ...rest] = args;

  try {
    switch (command) {
      case "help":
      case "--help":
      case "-h":
        io.out(HELP.trimEnd());
        return 0;
      case "version":
      case "--version":
      case "-v":
        io.out(VERSION);
        return 0;
      case "init": {
        const parsed = parseArguments(rest, new Set(["--add-extensions"]));
        const extensions = parsed.options.get("--add-extensions");
        const result = await initializeProject(rootFrom(parsed.positionals[0]), {
          addExtensions: extensions === undefined ? undefined : listOf(extensions),
        });
        io.out(`Initialized ${result.projectId} at ${result.root}`);
        const added = result.addedExtensions.length > 0
          ? `added ${result.addedExtensions.join(", ")} to source.extensions`
          : null;
        io.out(`Config: ${[result.createdConfig ? "created" : null, added].filter(Boolean).join(", ") || "unchanged"}`);
        io.out(`Graph: ${result.createdGraph ? "created" : "unchanged"}`);
        if (!result.localStateIgnored) {
          io.out("This tree is not in Git, so no .gitignore was written. " +
            "Keep .semantic-trellis/local out of version control: it holds the index, which can be rebuilt.");
        }
        printLeftOut(result.root, result, io);
        return 0;
      }
      case "bootstrap": {
        const parsed = parseArguments(rest, new Set(["--max-chunk-characters"]));
        const result = await startAgentBootstrap(rootFrom(parsed.positionals[0]), {
          sourceDisclosureApproved: parsed.flags.has("--allow-source-disclosure"),
          maxChunkCharacters: positiveInteger(
            parsed.options.get("--max-chunk-characters"),
            20_000,
            "--max-chunk-characters",
          ),
        });
        io.out(
          `AI bootstrap ${result.status.sessionId}: ${result.status.stage}, ` +
            `${result.status.summarizedChunks}/${result.status.totalChunks} chunks, ` +
            `${result.status.summarizedFiles}/${result.status.totalFiles} files.`,
        );
        if (!result.status.sourceDisclosureApproved) {
          io.out(
            "Source disclosure is not approved. Re-run with --allow-source-disclosure after explicit user approval.",
          );
        }
        return 0;
      }
      case "bootstrap-preview": {
        const result = await previewAgentBootstrap(rootFrom(rest[0]));
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      case "bootstrap-status": {
        const result = await getAgentBootstrapStatus(rootFrom(rest[0]));
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      case "sync": {
        const result = await syncProject(rootFrom(rest[0]));
        io.out(
          `Sync complete: ${result.changes} changes ` +
            `(${result.byKind.added} added, ${result.byKind.changed} changed, ${result.byKind.removed} removed).`,
        );
        io.out(`${result.pendingReviews} review items are pending.`);
        if (result.fullAuditRecommended) {
          io.out("A full audit is recommended because the change ratio crossed the configured threshold.");
        }
        return 0;
      }
      case "review-context": {
        const parsed = parseArguments(rest, new Set(["--in"]));
        const result = await buildReviewContext(
          rootFrom(parsed.positionals[0]),
          parsed.options.get("--in"),
          100,
          parsed.flags.has("--include-unclassified"),
        );
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
          return 0;
        }
        io.out(`${result.returned} of ${result.total} review items.`);
        for (const item of result.items) {
          io.out(
            `${item.path} · ${item.structuralDelta?.nature ?? item.reason} · ` +
              `${item.affectedNodes.length} curated nodes`,
          );
        }
        if (result.candidatePatch !== null) {
          io.out("Candidate patch:");
          io.out(JSON.stringify(result.candidatePatch, null, 2));
        }
        if (result.draftPatch !== null) {
          io.out("Draft patch:");
          io.out(JSON.stringify(result.draftPatch, null, 2));
        }
        return 0;
      }
      case "curate": {
        const patchFile = rest[0];
        if (patchFile === undefined) throw new Error("curate requires a patch file.");
        const result = await curateProject(rootFrom(rest[1]), resolve(patchFile));
        io.out(`Curated graph: ${result.nodes} nodes, ${result.edges} edges.`);
        io.out(
          `Reviewed ${result.reviewedPaths} paths; ${result.pendingReviews} review items remain.`,
        );
        return 0;
      }
      case "audit": {
        const result = await auditProject(rootFrom(rest[0]));
        io.out(
          `Audit ${result.projectId}: ${result.errors} errors, ${result.warnings} warnings, ` +
            `${result.information} informational issues.`,
        );
        const important = result.issues.filter((issue) => issue.severity !== "info");
        for (const issue of important.slice(0, 20)) io.out(formatIssue(issue));
        if (important.length > 20) io.out(`... ${important.length - 20} more warnings or errors.`);
        return result.errors === 0 ? 0 : 1;
      }
      case "status": {
        const root = rootFrom(rest[0]);
        const result = await projectStatus(root);
        io.out(`Project: ${result.projectId}`);
        io.out(`Inventory snapshot: ${result.bootstrapped ? "yes" : "no"}`);
        io.out(`AI bootstrap: ${result.aiBootstrapStage ?? "not started"}`);
        io.out(`Files: ${result.files}`);
        io.out(`Curated graph: ${result.nodes} nodes, ${result.edges} edges`);
        io.out(`Pending reviews: ${result.pendingReviews}`);
        printLeftOut(root, result, io);
        return 0;
      }
      case "structure": {
        const parsed = parseArguments(rest);
        const root = rootFrom(parsed.positionals[0]);
        const result = await buildStructuralIndex(root);
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result.metrics, null, 2));
        } else {
          io.out(
            `Structure: ${result.metrics.symbols} symbols, ${result.metrics.references} references, ` +
              `${result.metrics.edges} resolved edges, ${result.metrics.diagnostics} parse diagnostics ` +
              `in ${result.metrics.diagnosticFiles} files.`,
          );
          io.out(
            `Resolution: ${result.metrics.resolvedReferences} resolved, ` +
              `${result.metrics.ambiguousReferences} ambiguous, ` +
              `${result.metrics.unresolvedReferences} unresolved ` +
              `(${result.metrics.unknownReceiverReferences} unknown receivers).`,
          );
          io.out(
            `Files: ${result.metrics.parsedFiles} parsed, ${result.metrics.reusedFiles} reused, ` +
              `${result.metrics.removedFiles} removed, ${result.metrics.resolvedFiles} re-resolved ` +
              `(${result.metrics.durationMs} ms).`,
          );
          printLeftOut(root, result.metrics, io);
        }
        return 0;
      }
      case "grep": {
        const parsed = parseArguments(
          rest,
          new Set([
            "--in",
            "--kinds",
            "--limit",
            "--context-lines",
            "--max-source-characters",
            "--max-hits-per-group",
            "--max-hit-characters",
          ]),
        );
        const pattern = parsed.positionals[0];
        if (pattern === undefined) throw new Error("grep requires a pattern.");
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentGrep(rootFrom(parsed.positionals[1]), pattern, {
            fixed: parsed.flags.has("--fixed") || !parsed.flags.has("--regex"),
            ignoreCase: parsed.flags.has("--ignore-case") || parsed.flags.has("-i"),
            pathPrefix: parsed.options.get("--in"),
            symbolKinds: kindsOf(parsed),
            limit: optionalInteger(parsed, "--limit"),
            maxHitsPerGroup: optionalInteger(parsed, "--max-hits-per-group"),
            maxHitCharacters: optionalInteger(parsed, "--max-hit-characters"),
            contextLines: optionalInteger(parsed, "--context-lines"),
            includeBody: parsed.flags.has("--include-body"),
            maxSourceCharacters: optionalInteger(parsed, "--max-source-characters"),
            ...(parsed.flags.has("--include-unindexed") ? { includeUnindexed: true } : {}),
            repairStale: !parsed.flags.has("--no-refresh"),
          })));
          return 0;
        }
        const noRefresh = parsed.flags.has("--no-refresh");
        const result = await grepStructure(rootFrom(parsed.positionals[1]), pattern, {
          fixed: parsed.flags.has("--fixed") || !parsed.flags.has("--regex"),
          ignoreCase: parsed.flags.has("--ignore-case") || parsed.flags.has("-i"),
          ...(parsed.options.has("--in")
            ? { pathPrefix: parsed.options.get("--in") as string }
            : {}),
          ...(parsed.options.has("--kinds") ? { symbolKinds: kindsOf(parsed) as string[] } : {}),
          limit: positiveInteger(parsed.options.get("--limit"), 2_000, "--limit"),
          refresh: parsed.flags.has("--refresh"),
          repairStale: !noRefresh,
          allowStale: noRefresh,
          includeUnindexed: parsed.flags.has("--include-unindexed") || (noRefresh ? "nearest" : false),
          contextLines: positiveInteger(
            parsed.options.get("--context-lines"),
            0,
            "--context-lines",
          ),
          includeBody: parsed.flags.has("--include-body"),
          maxSourceCharacters: positiveInteger(
            parsed.options.get("--max-source-characters"),
            20_000,
            "--max-source-characters",
          ),
          maxHitsPerGroup: positiveInteger(
            parsed.options.get("--max-hits-per-group"),
            50,
            "--max-hits-per-group",
          ),
          maxHitCharacters: positiveInteger(
            parsed.options.get("--max-hit-characters"),
            40_000,
            "--max-hit-characters",
          ),
        });
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          io.out(
            `${JSON.stringify(pattern)}: ${result.totalHits} hits in ${result.groups.length} symbols ` +
              `across ${result.filesSearched} files.`,
          );
          if (result.unindexedTruncated === true) {
            io.out(
              "Not every text file outside the index was searched. " +
                (parsed.flags.has("--include-unindexed")
                  ? "Some directories could not be read."
                  : "Narrow the search with --in, or read all of them with --include-unindexed."),
            );
          }
          const stale = staleNotice("Searched as on disk", result.staleFiles);
          if (stale !== null) io.out(stale);
          printLeftOut(rootFrom(parsed.positionals[1]), result, io);
          for (const group of result.groups) {
            io.out(
              `${group.symbolName} · ${group.symbolKind} · ${group.path} · ` +
                `${group.inDegree} incoming edges`,
            );
            for (const hit of group.hits) {
              // A line that was cut is shown between ellipses.
              io.out(`  L${hit.line}:C${hit.column} ${hit.truncated === true ? `…${hit.text}…` : hit.text}`);
              if (hit.context !== undefined) io.out(hit.context.text);
            }
            if (group.sourceContext !== undefined) io.out(group.sourceContext.text);
          }
        }
        return 0;
      }
      case "symbols": {
        const parsed = parseArguments(
          rest,
          new Set(["--max-source-characters", "--max-symbol-characters", "--offset"]),
        );
        const file = parsed.positionals[0];
        if (file === undefined) throw new Error("symbols requires a file path or unique basename.");
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentFileSymbols(rootFrom(parsed.positionals[1]), file, {
            offset: optionalInteger(parsed, "--offset"),
            includeBody: parsed.flags.has("--include-body"),
            maxSourceCharacters: optionalInteger(parsed, "--max-source-characters"),
            repairStale: !parsed.flags.has("--no-refresh"),
          })));
          return 0;
        }
        const result = await getFileSymbols(
          rootFrom(parsed.positionals[1]),
          file,
          parsed.flags.has("--refresh"),
          {
            offset: positiveInteger(parsed.options.get("--offset"), 0, "--offset"),
            maxSymbolCharacters: positiveInteger(
              parsed.options.get("--max-symbol-characters"),
              40_000,
              "--max-symbol-characters",
            ),
            includeBody: parsed.flags.has("--include-body"),
            maxSourceCharacters: positiveInteger(
              parsed.options.get("--max-source-characters"),
              20_000,
              "--max-source-characters",
            ),
            repairStale: !parsed.flags.has("--no-refresh"),
          },
        );
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          for (const symbol of result.symbols) {
            io.out(
              `${symbol.qualifiedName} · ${symbol.kind} · ` +
                `L${symbol.span.startLine}-L${symbol.span.endLine} · ${symbol.signature}`,
            );
          }
          if (result.omittedSymbols > 0) {
            const kinds = Object.entries(result.omittedKinds)
              .map(([kind, count]) => `${count} ${kind}`)
              .join(", ");
            io.out(
              `${result.omittedSymbols} more of ${result.totalSymbols} symbols: ${kinds}. ` +
                `Go on with --offset ${result.offset + result.symbols.length}.`,
            );
          }
          const stale = staleNotice("Not read", result.staleFiles);
          if (stale !== null) io.out(stale);
          for (const source of result.sourceContexts) io.out(source.context.text);
        }
        return 0;
      }
      case "trace": {
        const also: string[] = [];
        const parsed = parseArguments(
          rest,
          new Set(["--direction", "--depth", "--limit", "--max-source-characters"]),
          new Map([["--also", also]]),
        );
        const query = parsed.positionals[0];
        if (query === undefined) throw new Error("trace requires a symbol ID, a name, or a text.");
        const agent = parsed.flags.has("--agent");
        if (also.length > 0 && !agent) throw new Error("--also requires --agent.");
        // An agent trace goes both ways unless told otherwise, as the MCP tool does.
        const direction = traceDirectionOf(
          parsed.options.get("--direction") ?? (agent ? "both" : "incoming"),
        );
        if (direction === null) throw new Error("--direction must be incoming, outgoing, or both.");
        if (agent) {
          io.out(JSON.stringify(await agentTrace(rootFrom(parsed.positionals[1]), query, {
            also,
            direction,
            depth: optionalInteger(parsed, "--depth"),
            limit: optionalInteger(parsed, "--limit"),
            includeBody: !parsed.flags.has("--no-body"),
            maxSourceCharacters: optionalInteger(parsed, "--max-source-characters"),
            repairStale: !parsed.flags.has("--no-refresh"),
          })));
          return 0;
        }
        // Past the depth, the chain as far as it goes.
        const follow = parsed.flags.has("--follow");
        const result = await traceProjectStructure(
          rootFrom(parsed.positionals[1]),
          query,
          direction,
          positiveInteger(parsed.options.get("--depth"), 1, "--depth"),
          parsed.flags.has("--refresh"),
          {
            followChain: follow,
            includeBody: parsed.flags.has("--include-body"),
            maxSourceCharacters: positiveInteger(
              parsed.options.get("--max-source-characters"),
              20_000,
              "--max-source-characters",
            ),
            repairStale: !parsed.flags.has("--no-refresh"),
          },
        );
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          io.out(
            `Trace ${JSON.stringify(query)}: ${result.trace.symbols.length} symbols, ` +
              `${result.trace.edges.length} edges${result.trace.ambiguous ? " (ambiguous focus)" : ""}` +
              `${follow ? `, levels followed: ${result.trace.depth}` : ""}` +
              `${result.omittedSymbols > 0
                ? `; reached and not listed: ${result.omittedSymbols}`
                : ""}.`,
          );
          if (result.anchor !== null) {
            const { anchor } = result;
            io.out(
              "No symbol carries that name. " +
                (result.trace.found
                  ? `Started from ${result.trace.focus.length} of the ${anchor.symbols} symbols whose source holds it`
                  : `${anchor.symbols} symbols hold it in their source and none is named after it, too many to start from`) +
                `: ${anchor.total} lines match ${anchor.pattern}.`,
            );
            for (const symbol of result.trace.focus) {
              io.out(`  ${symbol.kind} ${symbol.qualifiedName} · ${symbol.path}:L${symbol.span.startLine}`);
            }
            const also = result.trace.found ? "also " : "";
            for (const group of anchor.groups) {
              for (const hit of group.hits) io.out(`  ${also}${group.symbolId} L${hit.line}: ${hit.text}`);
            }
          }
          for (const edge of result.trace.edges) {
            io.out(`${edge.from} -${edge.kind}-> ${edge.to} · L${edge.line}`);
          }
          for (const path of result.through) {
            io.out(
              `Calls of ${path.symbolId} are made through` +
                `${path.omitted > 0 ? ` (${path.omitted} more not listed)` : ""}:`,
            );
            for (const member of path.members) {
              io.out(
                `  ${member.kind} ${member.qualifiedName} · ` +
                  `${member.path}:L${member.span.startLine} · ${member.signature}`,
              );
            }
          }
          if (!result.trace.found) {
            for (const suggestion of result.trace.suggestions) {
              io.out(`  Did you mean ${suggestion.symbol.qualifiedName}?`);
            }
          }
          for (const users of result.users ?? []) printTypeUsers(users, io);
          if (result.omittedUsers !== undefined) {
            io.out(`More types carry that name: ${result.omittedUsers}. Trace one by its ID for its users.`);
          }
          for (const group of result.members) {
            io.out(
              `Members of ${group.of}: ${group.members.length + group.omitted}` +
                `${group.omitted > 0 ? ` (${group.omitted} not listed)` : ""}.`,
            );
            for (const member of group.members) {
              io.out(
                `  ${member.kind} ${member.qualifiedName} · ` +
                  `${member.path}:L${member.span.startLine}-L${member.span.endLine}`,
              );
            }
          }
          const printMentions = (why: string, mentions: TraceMentions): void => {
            const listed = mentions.groups.reduce((total, group) => total + group.hits.length, 0);
            io.out(
              `${why} Lines that match ${mentions.pattern}: ` +
                `${mentions.total}${listed < mentions.total ? ` (${listed} listed)` : ""}` +
                `${mentions.broader === undefined
                  ? ""
                  : `; lines that match ${mentions.broader.pattern}: ${mentions.broader.total}`}.`,
            );
            for (const group of mentions.groups) {
              for (const hit of group.hits) io.out(`  ${group.path}:L${hit.line} · ${hit.text}`);
            }
            if (mentions.narrower !== undefined) {
              io.out(`No line matches ${mentions.narrower.pattern}.`);
            }
          };
          if (result.mentions !== null) printMentions("No resolved reference leads to it.", result.mentions);
          for (const { mentions } of result.missing ?? []) printMentions("No symbol carries that name.", mentions);
          if (result.owner !== null) {
            const { owner } = result;
            if (owner.mentions !== null) {
              const named = owner.mentions.groups.reduce((total, group) => total + group.hits.length, 0);
              io.out(
                `Lines that name ${owner.of}: ${owner.mentions.total}` +
                  `${named < owner.mentions.total ? ` (${named} listed)` : ""}.`,
              );
              for (const group of owner.mentions.groups) {
                for (const hit of group.hits) io.out(`  ${group.path}:L${hit.line} · ${hit.text}`);
              }
            }
            const others = owner.referenced.length + owner.omittedReferenced;
            const unused = owner.unreferenced.length + owner.omittedUnreferenced;
            io.out(
              `Other functions and methods of ${owner.of}: ${others} with a resolved reference` +
                `${owner.omittedReferenced > 0 ? ` (${owner.omittedReferenced} not listed)` : ""}, ` +
                `${unused} without` +
                `${owner.omittedUnreferenced > 0 ? ` (${owner.omittedUnreferenced} not listed)` : ""}.`,
            );
            for (const use of owner.referenced) {
              io.out(
                `  ${use.member.name} · ${use.total} · ${use.path}:L${use.line}` +
                  `${use.text === null ? "" : ` · ${use.text}`}`,
              );
            }
            for (const member of owner.unreferenced) io.out(`  ${member.name} · 0`);
          }
          const stale = staleNotice("Not read", result.staleFiles);
          if (stale !== null) io.out(stale);
          for (const source of result.sourceContexts) io.out(source.context.text);
        }
        return 0;
      }
      case "search-symbols": {
        const parsed = parseArguments(rest, new Set(["--limit", "--in"]));
        const query = parsed.positionals[0];
        if (query === undefined) throw new Error("search-symbols requires a query.");
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentSymbolSearch(rootFrom(parsed.positionals[1]), query, {
            limit: optionalInteger(parsed, "--limit"),
            pathPrefix: parsed.options.get("--in"),
            repairStale: !parsed.flags.has("--no-refresh"),
          })));
          return 0;
        }
        const result = await searchProjectSymbols(
          rootFrom(parsed.positionals[1]),
          query,
          positiveInteger(parsed.options.get("--limit"), 20, "--limit"),
          parsed.flags.has("--refresh"),
          !parsed.flags.has("--no-refresh"),
          parsed.options.get("--in") ?? null,
        );
        if (parsed.flags.has("--json")) io.out(JSON.stringify(result, null, 2));
        else {
          for (const hit of result.hits) {
            io.out(
              `${hit.symbol.qualifiedName} · ${hit.symbol.kind} · score ${hit.score.toFixed(1)} · ` +
                `${hit.symbol.path}:L${hit.symbol.span.startLine}`,
            );
          }
          const stale = staleNotice("Not read", result.staleFiles);
          if (stale !== null) io.out(stale);
        }
        return 0;
      }
      case "ask": {
        const parsed = parseArguments(
          rest,
          new Set(["--limit", "--in", "--max-source-characters"]),
        );
        const query = parsed.positionals[0];
        if (query === undefined) throw new Error("ask requires a query.");
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentAsk(rootFrom(parsed.positionals[1]), query, {
            limit: optionalInteger(parsed, "--limit"),
            pathPrefix: parsed.options.get("--in"),
            includeBody: !parsed.flags.has("--no-body"),
            fullBody: parsed.flags.has("--full"),
            maxSourceCharacters: optionalInteger(parsed, "--max-source-characters"),
            repairStale: !parsed.flags.has("--no-refresh"),
          })));
          return 0;
        }
        const result = await askProject(rootFrom(parsed.positionals[1]), query, {
          limit: positiveInteger(parsed.options.get("--limit"), 4, "--limit"),
          ...(parsed.options.has("--in")
            ? { pathPrefix: parsed.options.get("--in") as string }
            : {}),
          includeBody: !parsed.flags.has("--no-body"),
          fullBody: parsed.flags.has("--full"),
          maxSourceCharacters: positiveInteger(
            parsed.options.get("--max-source-characters"),
            parsed.flags.has("--full") ? 20_000 : 4_000,
            "--max-source-characters",
          ),
          refresh: parsed.flags.has("--refresh"),
          repairStale: !parsed.flags.has("--no-refresh"),
        });
        if (parsed.flags.has("--json")) io.out(JSON.stringify(result, null, 2));
        else {
          for (const hit of result.hits) {
            io.out(
              `${hit.symbol.qualifiedName} · ${hit.symbol.kind} · score ${hit.score.toFixed(1)} · ` +
                `${hit.symbol.path}:L${hit.symbol.span.startLine}`,
            );
          }
          const stale = staleNotice("Not read", result.staleFiles);
          if (stale !== null) io.out(stale);
          for (const source of result.sourceContexts) {
            io.out(
              `${source.path}:L${source.context.startLine}-L${source.context.endLine}`,
            );
            io.out(source.context.text);
          }
          for (const source of result.calleeCruxes) {
            io.out(
              `callee ${source.path}:L${source.context.startLine}-L${source.context.endLine}`,
            );
            io.out(source.context.text);
          }
          for (const hit of result.curatedNodes) {
            io.out(`${hit.node.id} · ${hit.node.kind} · ${hit.node.name}`);
            io.out(hit.node.summary);
          }
        }
        return 0;
      }
      case "query-config": {
        const parsed = parseArguments(rest, new Set(["--table", "--id", "--query", "--limit"]));
        const root = rootFrom(parsed.positionals[0]);
        const options = {
          table: parsed.options.get("--table"),
          rowId: parsed.options.get("--id"),
          query: parsed.options.get("--query"),
          limit: positiveInteger(parsed.options.get("--limit"), 20, "--limit"),
          repairStale: !parsed.flags.has("--no-refresh"),
        };
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentConfigQuery(root, options)));
          return 0;
        }
        const result = await queryProjectConfig(root, { ...options, refresh: parsed.flags.has("--refresh") });
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          io.out(
            `Config tables: ${counted(result.tables.length, result.omittedTables)}, ` +
              `matched rows: ${counted(result.rows.length, result.omittedRows)}.`,
          );
          for (const table of result.tables) {
            io.out(
              `  ${table.tableName} (${table.rowCount} rows, ${table.fields.length} fields) · ${table.path}` +
                (table.foreignKeys.length > 0 ? ` · FK: ${table.foreignKeys.join(", ")}` : ""),
            );
          }
          for (const row of result.rows) {
            io.out(`  ${row.tableName}#${row.rowId} (${row.path}:L${row.line}) ${JSON.stringify(row.row)}`);
          }
          if (result.codeReaders.length > 0) {
            io.out(`Places in code that read them: ${counted(result.codeReaders.length, result.omittedCodeReaders)}.`);
          }
          for (const reader of result.codeReaders) {
            io.out(`  ${reader.ownerName} · ${reader.path}:L${reader.line} · ${reader.reads}`);
          }
          printTableTypes(result, result.table ?? "", io);
        }
        return 0;
      }
      case "bridges": {
        const parsed = parseArguments(rest, new Set(["--kinds", "--target", "--limit", "--offset"]));
        const kinds = kindsOf(parsed) as StructuralReferenceKind[] | undefined;
        for (const kind of kinds ?? []) {
          if (!STRUCTURAL_REFERENCE_KINDS.includes(kind)) throw new Error(`Unknown reference kind: ${kind}`);
        }
        const root = rootFrom(parsed.positionals[0]);
        const options = {
          kinds,
          target: parsed.options.get("--target"),
          limit: positiveInteger(parsed.options.get("--limit"), 100, "--limit"),
          offset: positiveInteger(parsed.options.get("--offset"), 0, "--offset"),
          repairStale: !parsed.flags.has("--no-refresh"),
        };
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentBridges(root, options)));
          return 0;
        }
        const result = await queryStructuralBridges(root, { ...options, refresh: parsed.flags.has("--refresh") });
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          const others = result.offset + result.omittedEntries;
          io.out(
            `Bridges: ${result.entries.length + others} entries` +
              `${others > 0 ? ` (${others} not listed)` : ""}.`,
          );
          for (const entry of result.entries) {
            io.out(
              `  [${entry.kind}] ${entry.ownerName} (${entry.path}:L${entry.line}) -> ${entry.targetQualifier ?? entry.targetName}`,
            );
          }
          if (result.omittedEntries > 0) {
            io.out(`  To go on: --offset ${result.offset + result.entries.length}`);
          }
          printTableTypes(result, result.targetFilter ?? "", io);
        }
        return 0;
      }
      case "impact": {
        const parsed = parseArguments(rest, new Set(["--files", "--max-callers"]));
        const root = rootFrom(parsed.positionals[0]);
        const files = await changedFilesOf(root, parsed.options.get("--files") ?? "");
        if (files.length === 0) throw new Error('impact requires --files "<path>,<path>".');
        const options = {
          files,
          maxCallers: positiveInteger(parsed.options.get("--max-callers"), 40, "--max-callers"),
          repairStale: !parsed.flags.has("--no-refresh"),
        };
        if (parsed.flags.has("--agent")) {
          io.out(JSON.stringify(await agentImpact(root, options)));
          return 0;
        }
        const result = await analyzeProjectImpact(root, { ...options, refresh: parsed.flags.has("--refresh") });
        if (parsed.flags.has("--json")) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          io.out(`Impact review tier: ${result.reviewTier} (${result.indexedChangedFiles.length}/${result.changedFiles.length} indexed files).`);
          for (const reason of result.reasons) io.out(`  - ${reason}`);
          for (const risk of result.hotfixRisks) {
            io.out(`  [hotfix:${risk.direction}] ${risk.luaPath}:L${risk.line} -> ${risk.targetName}`);
          }
          for (const caller of result.upstreamCallers) {
            io.out(`  [caller:${caller.kind}] ${caller.fromName} (${caller.fromPath}:L${caller.line}) -> ${caller.toName}`);
          }
          for (const mention of result.mentions) {
            io.out(`  [names:${mention.name}] ${mention.path}:L${mention.line}: ${mention.text}`);
          }
        }
        return 0;
      }
      case "mcp": {
        const { parseStdioArguments, serveSemanticTrellisStdio } = await import("../mcp/stdio.js");
        const parsed = parseStdioArguments(rest);
        serveSemanticTrellisStdio(rootFrom(parsed.repository), {
          mode: parsed.mode,
          ...(parsed.noRefresh ? { repairStale: false } : {}),
        });
        return 0;
      }
      default:
        io.error(`Unknown command: ${command}`);
        io.error("Run `strellis help` for usage.");
        return 1;
    }
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
