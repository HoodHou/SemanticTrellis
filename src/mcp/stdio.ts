#!/usr/bin/env node

import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { watchStructuralChanges } from "../application/index.js";
import {
  createSemanticTrellisMcpServer,
  type McpServerMode,
  type McpServerOptions,
} from "./server.js";

export interface StdioArguments {
  /** The repository argument as given; undefined when none was. */
  repository: string | undefined;
  mode: McpServerMode;
  noRefresh?: true | undefined;
}

function modeFrom(value: string | undefined): McpServerMode {
  if (value === "full" || value === "query") return value;
  throw new Error(`Unknown MCP mode: ${value ?? "(missing)"}. Use --mode full or --mode query.`);
}

/**
 * Reads `[repository] [--mode full|query] [--no-refresh]`. Without the option
 * the mode comes from `SEMANTIC_TRELLIS_MCP_MODE`, and is `full` when that is
 * unset too.
 */
export function parseStdioArguments(
  argumentsList: readonly string[],
  environment: Record<string, string | undefined> = process.env,
): StdioArguments {
  let repository: string | undefined;
  let mode: McpServerMode | undefined;
  let noRefresh = false;
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index] as string;
    if (argument === "--mode") {
      index += 1;
      mode = modeFrom(argumentsList[index]);
    } else if (argument.startsWith("--mode=")) {
      mode = modeFrom(argument.slice("--mode=".length));
    } else if (argument === "--no-refresh") {
      noRefresh = true;
    } else if (argument.startsWith("--")) {
      throw new Error(`Unknown option: ${argument}. Supported options: --mode full|query, --no-refresh.`);
    } else if (repository === undefined) {
      repository = argument;
    } else {
      throw new Error(`Unexpected argument: ${argument}. One server serves one repository.`);
    }
  }
  const configured = environment.SEMANTIC_TRELLIS_MCP_MODE;
  const envNoRefresh = environment.SEMANTIC_TRELLIS_NO_REFRESH === "1" ||
    environment.SEMANTIC_TRELLIS_NO_REFRESH === "true";
  return {
    repository,
    mode: mode ?? (configured === undefined || configured === "" ? "full" : modeFrom(configured)),
    ...(noRefresh || envNoRefresh ? { noRefresh: true as const } : {}),
  };
}

/**
 * How long after a call the tree is still checked beside the calls. An agent
 * thinks for up to a minute between two calls of one task; after that the
 * server leaves the tree alone until it is asked again.
 */
const KEEP_CHECKED_MS = 60_000;

export function serveSemanticTrellisStdio(
  repositoryRoot: string,
  options: McpServerOptions = {},
): StdioServerHandle {
  const root = resolve(repositoryRoot);
  // The server lives long and reads often: without Git it lets a watch of the
  // tree say that nothing changed instead of checking every indexed file for
  // each read (ADR 0033). The check that the watch rests on is made when the
  // server starts and beside the calls while they keep coming, so that a call
  // seldom waits for it (ADR 0048). SEMANTIC_TRELLIS_WATCH=0 turns both off.
  if (options.repairStale !== false && process.env.SEMANTIC_TRELLIS_WATCH !== "0") {
    watchStructuralChanges(root, { keepCheckedMs: KEEP_CHECKED_MS });
  }
  const handle = serveStdio(() => createSemanticTrellisMcpServer(root, options));
  const suffix = options.mode === "query" ? " in query mode" : "";
  console.error(`[semantic-trellis] MCP server ready for ${root}${suffix}`);
  return handle;
}

function installShutdown(handle: StdioServerHandle): void {
  const close = () => {
    void handle.close();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  try {
    const parsed = parseStdioArguments(process.argv.slice(2));
    const root = parsed.repository ?? process.env.SEMANTIC_TRELLIS_ROOT ?? process.cwd();
    installShutdown(
      serveSemanticTrellisStdio(root, {
        mode: parsed.mode,
        ...(parsed.noRefresh ? { repairStale: false } : {}),
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
