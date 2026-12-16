import { extname } from "node:path";

export const EXTRACTOR_FINGERPRINT = [
  "csharp:ast-grep-napi-0.45.1-csharp-0.0.6-v6",
  "csv-config:csv-config-v1",
  "erlang:erlang-v3",
  "lua:ast-grep-napi-0.45.1-lua-0.0.7-v6",
  "markdown:markdown-v1",
  "proto:proto-v1",
  "python:ast-grep-napi-0.45.1-python-0.0.6-v1",
  "strellis-json:strellis-json-v2",
  "typescript:typescript-compiler-5.9.3-v4",
].join("\n");

/**
 * Advances whenever the same references may resolve to other targets than
 * before. An index resolved by an earlier value resolves every file again.
 */
export const RESOLVER_VERSION = 8;

/** What an index was extracted and resolved with; an index that stores another value is refreshed. */
export const INDEX_FINGERPRINT = `${EXTRACTOR_FINGERPRINT}\nresolver:${RESOLVER_VERSION}`;

const STRUCTURAL_EXTENSIONS = new Set([
  ".cjs",
  ".cs",
  ".csv",
  ".erl",
  ".hrl",
  ".js",
  ".jsx",
  ".lua",
  ".md",
  ".mjs",
  ".proto",
  ".py",
  ".pyi",
  ".ts",
  ".tsx",
]);

export function pathMayHaveStructure(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  if (normalized.endsWith(".strellis.json")) return true;
  if (normalized.endsWith(".json")) return false;
  return STRUCTURAL_EXTENSIONS.has(extname(normalized));
}
