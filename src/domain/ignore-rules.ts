/**
 * The rules of an ignore file, in the syntax of `.gitignore`, which `.ignore`
 * and `.rgignore` share.
 *
 * - A blank line and a line that starts with `#` say nothing.
 * - A rule with a slash at its start or inside it is matched against the path
 *   from the directory of the file. Any other rule is matched against the
 *   name of an entry at any depth.
 * - A rule that ends in a slash matches directories only.
 * - `*` and `?` do not match a slash, `[...]` matches one character of a set,
 *   and `**` matches across directories next to a slash.
 * - A rule that starts with `!` takes back what an earlier rule ignored.
 * - The last rule that matches decides, and letter case counts.
 */
export interface IgnoreRule {
  /** The rule takes a path back instead of ignoring it. */
  negated: boolean;
  /** The rule matches a directory and not a file. */
  directoryOnly: boolean;
  /** Matches the path from the directory of the ignore file, with forward slashes. */
  expression: RegExp;
}

/** The rules that hold below one directory, and those of the directories above it. */
export interface IgnoreScope {
  /** The directory of the ignore file from the root, with forward slashes; empty for the root. */
  base: string;
  rules: readonly IgnoreRule[];
  parent: IgnoreScope | null;
}

const REGULAR_EXPRESSION_CHARACTER = /[.*+?^${}()|[\]\\]/;

function literal(character: string): string {
  return REGULAR_EXPRESSION_CHARACTER.test(character) ? `\\${character}` : character;
}

/** A set of characters as written between brackets, or null when the bracket never closes. */
function characterSet(pattern: string, start: number): { source: string; end: number } | null {
  let index = start + 1;
  let source = "[";
  if (pattern[index] === "!" || pattern[index] === "^") {
    source += "^";
    index += 1;
  }
  // A closing bracket right after the opening one is a member of the set.
  if (pattern[index] === "]") {
    source += "\\]";
    index += 1;
  }
  for (; index < pattern.length; index += 1) {
    const character = pattern[index] as string;
    if (character === "]") return { source: `${source}]`, end: index };
    if (character === "\\" && index + 1 < pattern.length) {
      index += 1;
      source += literal(pattern[index] as string);
    } else if (character === "/") {
      // A set never matches a slash, so a slash inside one ends nothing.
      return null;
    } else {
      source += character === "[" || character === "^" ? `\\${character}` : character;
    }
  }
  return null;
}

/** The regular expression of one rule without its `!` and without a slash at its end. */
function ruleExpression(pattern: string, anchored: boolean): RegExp {
  let source = anchored ? "^" : "^(?:.*/)?";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] as string;
    if (character === "\\" && index + 1 < pattern.length) {
      index += 1;
      source += literal(pattern[index] as string);
    } else if (character === "*") {
      let stars = 1;
      while (pattern[index + stars] === "*") stars += 1;
      const before = index === 0 || pattern[index - 1] === "/";
      const after = index + stars === pattern.length || pattern[index + stars] === "/";
      if (stars > 1 && before && after) {
        if (index + stars === pattern.length) {
          // `a/**` is everything below `a`.
          source += ".*";
        } else {
          // `**/` is any number of directories, none included.
          source += "(?:.*/)?";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
      index += stars - 1;
    } else if (character === "?") {
      source += "[^/]";
    } else if (character === "[") {
      const set = characterSet(pattern, index);
      if (set === null) {
        source += "\\[";
      } else {
        source += set.source;
        index = set.end;
      }
    } else {
      source += literal(character);
    }
  }
  return new RegExp(`${source}$`, "u");
}

/** A line without the spaces at its end, unless a backslash keeps one. */
function withoutTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " " && line[end - 2] !== "\\") end -= 1;
  return line.slice(0, end);
}

export function parseIgnoreRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    let pattern = withoutTrailingSpaces(raw);
    if (pattern === "" || pattern.startsWith("#")) continue;
    const negated = pattern.startsWith("!");
    if (negated) pattern = pattern.slice(1);
    const directoryOnly = pattern.endsWith("/") && !pattern.endsWith("\\/");
    if (directoryOnly) pattern = pattern.replace(/\/+$/, "");
    // A slash at the start or inside binds the rule to the directory of its file.
    const anchored = pattern.includes("/");
    if (pattern.startsWith("/")) pattern = pattern.slice(1);
    if (pattern === "") continue;
    try {
      rules.push({ negated, directoryOnly, expression: ruleExpression(pattern, anchored) });
    } catch {
      // A rule that cannot be read ignores nothing.
    }
  }
  return rules;
}

/**
 * Whether the rules ignore one entry. `path` is from the root with forward
 * slashes. The rules of the nearest directory are asked first and, in one
 * file, the last rule first; the first that matches decides.
 *
 * Only the entry itself is asked. Whoever lists a tree does not enter an
 * ignored directory, which is how everything below one is ignored and why a
 * rule cannot take back a path inside one.
 */
export function ignoredBy(scope: IgnoreScope | null, path: string, directory: boolean): boolean {
  for (let current = scope; current !== null; current = current.parent) {
    if (current.base !== "" && !path.startsWith(`${current.base}/`)) continue;
    const relative = current.base === "" ? path : path.slice(current.base.length + 1);
    for (let index = current.rules.length - 1; index >= 0; index -= 1) {
      const rule = current.rules[index] as IgnoreRule;
      if (rule.directoryOnly && !directory) continue;
      if (rule.expression.test(relative)) return !rule.negated;
    }
  }
  return false;
}

/**
 * Whether the rules ignore a path whatever kind of entry it is, or ignore a
 * directory above it. This is what can be said of a path that is only known
 * by its name, as a reported change is.
 */
export function ignoredWithAncestors(scope: IgnoreScope | null, path: string): boolean {
  if (scope === null) return false;
  const segments = path.split("/");
  for (let length = 1; length < segments.length; length += 1) {
    if (ignoredBy(scope, segments.slice(0, length).join("/"), true)) return true;
  }
  return ignoredBy(scope, path, true) && ignoredBy(scope, path, false);
}
