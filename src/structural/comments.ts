/**
 * The comments and the strings of a language, as one pattern each. A comment
 * is the first group. Strings are matched as well, so that `"--"` and
 * `"http://…"` start no comment; one that is never closed ends with its line.
 */
const TOKENS: Readonly<Record<string, RegExp>> = {
  c: /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|@"(?:[^"]|"")*"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`/g,
  lua: /(--\[(=*)\[[\s\S]*?(?:\]\2\]|$)|--[^\n]*)|\[(=*)\[[\s\S]*?\]\3\]|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'/g,
  erl: /(%[^\n]*)|\$\\?.|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\\n]|\\.)*'/g,
  py: /(#[^\n]*)|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g,
};
const SYNTAX_OF: Readonly<Record<string, string>> = {
  cs: "c",
  proto: "c",
  ts: "c",
  tsx: "c",
  mts: "c",
  cts: "c",
  js: "c",
  jsx: "c",
  mjs: "c",
  cjs: "c",
  lua: "lua",
  erl: "erl",
  hrl: "erl",
  py: "py",
  pyi: "py",
};

/**
 * The text of a source file with every comment blanked out, and with all else
 * at its line and column. Text in a language that is not known here is
 * returned as it is.
 */
export function withoutComments(path: string, source: string): string {
  const tokens = TOKENS[SYNTAX_OF[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? ""];
  if (tokens === undefined) return source;
  return source.replace(tokens, (token: string, comment: string | undefined) =>
    comment === undefined ? token : token.replace(/[^\r\n]/g, " "));
}

/** A line of code that holds a name. */
export interface NamingLine {
  line: number;
  name: string;
  text: string;
}

/** The line around a name in the code, with single blanks and cut to `characters` that hold the name. */
function lineAround(code: string, start: number, name: string, characters: number): NamingLine {
  const before = code.slice(0, start).split("\n");
  const end = code.indexOf("\n", start);
  const head = (before.at(-1) ?? "").replace(/\s+/g, " ").trimStart();
  const text = head + code.slice(start, end < 0 ? undefined : end).replace(/\s+/g, " ").trimEnd();
  const cut = Math.max(0, head.length + name.length - characters);
  return { line: before.length, name, text: text.slice(cut, cut + characters) };
}

/**
 * The first line that holds one of the names as a word, or behind a dot when
 * they are `members`; null when no line does. The code comes without comments,
 * and the names are words of letters, digits, and underscores.
 */
export function firstLineNaming(
  code: string,
  names: readonly string[],
  characters: number,
  members = false,
): NamingLine | null {
  if (names.length === 0) return null;
  const match = new RegExp(`${members ? "(?<=\\.\\s*)" : ""}\\b(?:${names.join("|")})\\b`).exec(code);
  return match === null ? null : lineAround(code, match.index, match[0], characters);
}

/** What stands in front of the name that ends the import or the declaration of a C# namespace. */
const NAMESPACE_BEFORE = /^\s*(?:(?:global\s+)?using|namespace)\s+[\w.]*$/;

/**
 * The first line of code that holds one of the names of a type as a word. The
 * import of a namespace that ends with the name does not name the type. With
 * `onlyBehind` a name behind a dot counts only where that word is in front of
 * the dot: elsewhere it is a member that carries the same name.
 */
export function firstLineNamingType(
  code: string,
  names: readonly string[],
  onlyBehind: string | null,
  characters: number,
): NamingLine | null {
  if (names.length === 0) return null;
  for (const match of code.matchAll(new RegExp(`\\b(?:${names.join("|")})\\b`, "g"))) {
    const before = code.slice(code.lastIndexOf("\n", match.index - 1) + 1, match.index);
    if (NAMESPACE_BEFORE.test(before)) continue;
    const owner = onlyBehind === null ? undefined : /(\w*)\s*[?!]?\.\s*$/.exec(before)?.[1];
    if (owner !== undefined && (owner === "" || owner !== onlyBehind)) continue;
    return lineAround(code, match.index, match[0], characters);
  }
  return null;
}

/**
 * The first line of C# code that names a member of a type which `isWanted`
 * takes, `Items` in `Shop.Items`, by the name of the type or by an alias of
 * the file for it.
 */
export function firstLineNamingMember(
  code: string,
  type: string,
  isWanted: (member: string) => boolean,
  characters: number,
): NamingLine | null {
  const aliases = [...code.matchAll(new RegExp(`\\busing\\s+(\\w+)\\s*=[^;]*\\b${type}\\s*;`, "g"))]
    .map((match) => match[1] ?? "");
  const written = [`\\b${type}`, ...aliases.map((alias) => `(?<![\\w.])${alias}`)].join("|");
  for (const match of code.matchAll(new RegExp(`(?:${written})\\s*\\.\\s*(\\w+)`, "g"))) {
    const member = match[1] ?? "";
    if (isWanted(member)) return lineAround(code, match.index + match[0].length - member.length, member, characters);
  }
  return null;
}
