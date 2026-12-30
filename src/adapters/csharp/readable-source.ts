/*
 * C# that the grammar does not read, written so that it does. Characters are
 * replaced one for one, so a position in the tree is the position in the file.
 * Only the parser sees this text: what is shown is cut from the file itself.
 */

/** A comment or a string: a star, a brace, or a directive in one is no code. */
const COMMENT_OR_STRING =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|@"(?:[^"]|"")*"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;

function blanked(text: string): string {
  return text.replace(/[^\r\n]/g, " ");
}

/** Blanks a range in place; line breaks stay, so every line keeps its number. */
function blank(characters: string[], start: number, end: number): void {
  for (let index = start; index < end; index += 1) {
    if (characters[index] !== "\n" && characters[index] !== "\r") characters[index] = " ";
  }
}

const NAME = String.raw`@?[\p{L}_][\p{L}\p{N}_]*`;
const TYPE = String.raw`(?:${NAME}\s*(?:\.|::)\s*)*${NAME}\s*(?:<[^()*;{}]*>\s*)?`;
/** `*(Type*)value` or `*(Type*)&value`, with the stars before the cast and inside of it. */
const DEREFERENCED_CAST = new RegExp(String.raw`(\*[\s*]*)\(\s*${TYPE}(\*[\s*]*)\)(\s*&)?\s*`, "gu");
const VALUE_NAME = new RegExp(NAME, "uy");
const VALUE_MEMBER = new RegExp(String.raw`\s*(?:\.|->)\s*${NAME}`, "uy");
const ASSIGNMENT = /\s*(?:=(?![=>])|(?:[-+*/%&|^]|<<|>>|\?\?)=)/y;

function matchEnd(pattern: RegExp, code: string, start: number): number | null {
  pattern.lastIndex = start;
  return pattern.test(code) ? pattern.lastIndex : null;
}

/** The offset of the bracket that closes the one at `open`, or null. */
function closingBracket(code: string, open: number): number | null {
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    const character = code[index];
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
}

/** Whether the value at an offset, with its members, calls, and indexes, is assigned to. */
function isAssigned(code: string, start: number): boolean {
  let end = matchEnd(VALUE_NAME, code, start) ?? start;
  for (;;) {
    const member = matchEnd(VALUE_MEMBER, code, end);
    if (member !== null) {
      end = member;
      continue;
    }
    if (code[end] !== "(" && code[end] !== "[") break;
    const close = closingBracket(code, end);
    if (close === null) return false;
    end = close + 1;
  }
  return end > start && matchEnd(ASSIGNMENT, code, end) !== null;
}

function blankLastStars(characters: string[], start: number, end: number, count: number): void {
  let left = count;
  for (let index = end - 1; index >= start && left > 0; index -= 1) {
    if (characters[index] !== "*") continue;
    characters[index] = " ";
    left -= 1;
  }
}

/**
 * The source with every `*(Type*)value` as `(Type)value`. The grammar knows no
 * star before a cast, and where one stands in a conditional expression it drops
 * the namespace around it and every member after it. Both forms are of the type
 * `Type`.
 *
 * The grammar assigns to no cast either. `*(Type*)value = 1` is read as
 * `value = 1`, and `*(Type*)(value + 4) = 1` as an element, `_[value + 4] = 1`.
 */
export function withReadablePointers(source: string): string {
  if (!/\*\s*\)/.test(source)) return source;
  const code = source.replace(COMMENT_OR_STRING, blanked);
  const characters = source.split("");
  for (const match of code.matchAll(DEREFERENCED_CAST)) {
    const [whole, before = "", inside = "", address = ""] = match;
    const start = match.index;
    const value = start + whole.length;
    if (isAssigned(code, value)) {
      blank(characters, start, value);
      const close = code[value] === "(" ? closingBracket(code, value) : null;
      if (close !== null) {
        characters[start] = "_";
        characters[value] = "[";
        characters[close] = "]";
      }
      continue;
    }
    // `**(Type**)value` takes both stars of the type away, `*(Type**)value` one,
    // and in `2 * *(Type*)value` the first star multiplies.
    const taken = Math.min(before.split("*").length, inside.split("*").length) - 1;
    const castEnd = start + whole.lastIndexOf(")");
    blankLastStars(characters, start, start + before.length, taken);
    blankLastStars(characters, castEnd - inside.length, castEnd, taken);
    if (address !== "") blank(characters, castEnd + 1, value);
  }
  return characters.join("");
}

const CONDITIONAL_DIRECTIVE = /^[ \t]*#[ \t]*(if|elif|else|endif)\b[^\r\n]*/gm;
const ANY_DIRECTIVE = /^[ \t]*#[^\r\n]*/gm;
/** What goes on with a statement, a property, a switch, or an expression that began before it. */
const CONTINUATION = new RegExp(
  String.raw`^(?:(?:else|catch|finally|case)\b|default\s*:|` +
    String.raw`(?:(?:private|protected|internal|readonly)\s+)*(?:get|set|init|add|remove)\s*(?:[{;]|=>)|` +
    String.raw`(?!\+\+|--)[^\p{L}_@[{(*~;])`,
  "u",
);

/** Whether text without comments and strings is a list of whole statements or declarations. */
function isWhole(text: string): boolean {
  if (text === "") return true;
  if (CONTINUATION.test(text) || !/[;}]$/.test(text)) return false;
  let depth = 0;
  for (const character of text) {
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * The source without the `#if` sections that the grammar cannot read. It reads
 * a section of whole statements or declarations. One that holds a part, as an
 * `else if`, an attribute, a base type, or the head of a loop, breaks what is
 * around it, up to the class.
 *
 * Such a section loses its directives and becomes a part of the code around it.
 * Its branches exclude each other, so only the longest stays, of equal ones the
 * last. Inner sections come first: a section is whole when they are.
 */
export function withWholeSections(source: string): string {
  const text = source.replace(COMMENT_OR_STRING, blanked);
  const code = text.split("");
  const characters = source.split("");
  const remove = (start: number, end: number): void => {
    blank(characters, start, end);
    blank(code, start, end);
  };
  const open: Array<Array<{ start: number; end: number }>> = [];
  for (const match of text.matchAll(CONDITIONAL_DIRECTIVE)) {
    const directive = { start: match.index, end: match.index + match[0].length };
    if (match[1] === "if") {
      open.push([directive]);
      continue;
    }
    open.at(-1)?.push(directive);
    if (match[1] !== "endif") continue;
    const directives = open.pop() ?? [];
    const branches = directives.slice(0, -1).map((from, index) => {
      const start = from.end;
      const end = directives[index + 1]?.start ?? start;
      return { start, end, text: code.slice(start, end).join("").replace(ANY_DIRECTIVE, blanked).trim() };
    });
    if (branches.every((branch) => isWhole(branch.text))) continue;
    for (const { start, end } of directives) remove(start, end);
    const sizes = branches.map((branch) => branch.text.replace(/\s+/g, "").length);
    const kept = sizes.lastIndexOf(Math.max(...sizes));
    branches.forEach(({ start, end }, index) => {
      if (index !== kept) remove(start, end);
    });
  }
  return characters.join("");
}
