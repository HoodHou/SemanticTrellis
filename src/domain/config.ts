import { SCHEMA_VERSION, type ProjectConfig } from "./model.js";

const DEFAULT_EXTENSIONS = [
  ".c",
  ".cc",
  ".cjs",
  ".cpp",
  ".cs",
  ".csv",
  ".erl",
  ".go",
  ".h",
  ".hpp",
  ".hrl",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".kt",
  ".lua",
  ".md",
  ".mjs",
  ".php",
  ".proto",
  ".ps1",
  ".py",
  ".pyi",
  ".rb",
  ".rs",
  ".sh",
  ".sql",
  ".swift",
  ".toml",
  ".ts",
  ".tsx",
  ".yaml",
  ".yml",
] as const;

const DEFAULT_EXCLUDED_DIRECTORIES = [
  ".git",
  ".hg",
  ".svn",
  ".claude",
  ".codex",
  ".semantic-trellis",
  ".idea",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".venv",
  ".vscode",
  "Library",
  "Temp",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "graft",
  "node_modules",
  "obj",
  "out",
  "target",
  "venv",
  "vendor",
] as const;

const GENERATED_LOCKFILES = new Set([
  "bun.lock",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

export function isGeneratedLockfile(path: string): boolean {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  return GENERATED_LOCKFILES.has(name);
}

export interface DirectoryExclusionRules {
  /** Single directory/file names (no `/`), lowercased. */
  names: ReadonlySet<string>;
  /** Repository-relative directory paths (containing `/`), normalized with `/` and lowercased. */
  paths: readonly string[];
}

export function compileDirectoryExclusions(entries: Iterable<string>): DirectoryExclusionRules {
  const names = new Set<string>();
  const pathSet = new Set<string>();
  for (const raw of entries) {
    const normalized = raw
      .replace(/\\/g, "/")
      .trim()
      .replace(/^\.\//, "")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    if (!normalized) continue;
    if (normalized.includes("/")) pathSet.add(normalized);
    else names.add(normalized);
  }
  return { names, paths: [...pathSet] };
}

export function isPathExcludedByDirectory(
  relativePath: string,
  rules: DirectoryExclusionRules,
): boolean {
  const normalized = relativePath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  if (!normalized) return false;
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (rules.names.has(segment)) return true;
  }
  for (const prefix of rules.paths) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/** An extension as a source policy lists it: `.erl` for `erl` or `.ERL`. */
export function normalizeExtension(value: string): string {
  const name = value.trim().toLowerCase();
  const extension = name.startsWith(".") ? name : `.${name}`;
  // Only what follows the last dot of a file name counts as its extension.
  if (!/^\.[^\s./\\*?]+$/.test(extension)) {
    throw new Error(`Not a file extension: "${value}". Write it like .erl.`);
  }
  return extension;
}

export function normalizeProjectId(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "repository";
}

export function createDefaultConfig(projectName: string): ProjectConfig {
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId: normalizeProjectId(projectName),
    source: {
      extensions: [...DEFAULT_EXTENSIONS],
      excludeDirectories: [...DEFAULT_EXCLUDED_DIRECTORIES],
      maxFileBytes: 1_000_000,
    },
    maintenance: {
      impactDepth: 2,
      fullAuditChangeRatio: 0.1,
    },
  };
}
