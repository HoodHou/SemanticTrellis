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

/**
 * Directory names that only a tool gives, as it gives every name that starts
 * with a dot. What lies in such a directory is nobody's own code.
 */
const TOOL_DIRECTORIES: ReadonlySet<string> = new Set(["__pycache__", "node_modules", "venv"]);

/** C# files that a build writes into the `obj` of every project, such as `Shop.AssemblyInfo.cs`. */
const WRITTEN_BY_A_BUILD = /\.(?:AssemblyAttributes|AssemblyInfo|g|g\.i)\.cs$/i;

export interface DirectoryExclusionRules {
  /** Single directory/file names (no `/`), lowercased. */
  names: ReadonlySet<string>;
  /** The same names as the configuration writes them. */
  written: ReadonlySet<string>;
  /** Repository-relative directory paths, normalized with `/` and lowercased. */
  paths: readonly string[];
}

/**
 * Reads the entries of `source.excludeDirectories`. One with a slash at its
 * start or inside, such as `/build` and `tools/build`, is a path from the
 * root; any other is a name that holds everywhere.
 */
export function compileDirectoryExclusions(entries: Iterable<string>): DirectoryExclusionRules {
  const names = new Set<string>();
  const written = new Set<string>();
  const pathSet = new Set<string>();
  for (const raw of entries) {
    const text = raw.replace(/\\/g, "/").trim();
    const entry = text.replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
    if (!entry) continue;
    if (entry.includes("/") || /^\.?\//.test(text)) {
      pathSet.add(entry.toLowerCase());
    } else {
      names.add(entry.toLowerCase());
      written.add(entry);
    }
  }
  return { names, written, paths: [...pathSet] };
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

/**
 * The outermost directory above a file that is excluded by its name alone.
 *
 * Null when no name excludes the file, and also where nobody would miss it:
 * an entry with a path excludes it, which means this very directory, the
 * file lies in a directory that only a tool makes, or a build writes it.
 * Takes a path with forward slashes; one that ends with a slash stands for
 * the directory itself.
 */
export function directoryExcludedByName(
  relativePath: string,
  rules: DirectoryExclusionRules,
): string | null {
  const directories = relativePath.split("/").slice(0, -1);
  const names = directories.map((name) => name.toLowerCase());
  const outermost = names.findIndex((name) => rules.names.has(name));
  if (outermost < 0 || WRITTEN_BY_A_BUILD.test(relativePath)) return null;
  const inside = names.slice(outermost);
  if (inside.some((name) => name.startsWith(".") || TOOL_DIRECTORIES.has(name))) return null;
  const normalized = relativePath.toLowerCase();
  if (rules.paths.some((path) => normalized === path || normalized.startsWith(`${path}/`))) return null;
  return directories.slice(0, outermost + 1).join("/");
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
