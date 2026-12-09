import { MAX_SOURCE_WORD_CHARACTERS } from "./source-evidence.js";

/**
 * A text that every match of one alternative of a search pattern holds, so
 * that a file without it cannot match that alternative.
 */
export interface SourceNeed {
  /** A run of letters, digits, and underscores, or two adjacent CJK characters. */
  text: string;
  /**
   * Whether the text is a whole stored term in every match: a CJK pair, or a
   * run with no letter, digit, or underscore next to it. A run that is not
   * whole may be a part of a longer word.
   */
  whole: boolean;
}

/** A run shorter than this is part of too many words to be looked up. */
const MIN_PART_CHARACTERS = 3;

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/**
 * One place of a pattern, as far as a need can be read from it: a character
 * that stands there in every match, an edge next to which no letter, digit,
 * or underscore of the same word can stand, or anything else, with what the
 * matches of it need when that is known.
 */
type Item =
  | { kind: "character"; value: string }
  | { kind: "edge" }
  | { kind: "other"; needs: SourceNeed[] | null };

const OTHER: Item = { kind: "other", needs: null };
const EDGE: Item = { kind: "edge" };

function isNameCharacter(value: string): boolean {
  const code = value.charCodeAt(0);
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) || code === 0x5f;
}

/** The weakest text of a list: a list is only as good as its shortest text. */
function shortest(needs: readonly SourceNeed[]): number {
  return Math.min(...needs.map((need) => need.text.length));
}

/**
 * The better of two lists of needs: the one whose shortest text is longer,
 * then the one made of whole terms, then the shorter list.
 */
function better(left: SourceNeed[] | null, right: SourceNeed[]): SourceNeed[] {
  if (left === null) return right;
  const byLength = shortest(right) - shortest(left);
  if (byLength !== 0) return byLength > 0 ? right : left;
  const whole = (needs: readonly SourceNeed[]): boolean => needs.every((need) => need.whole);
  if (whole(left) !== whole(right)) return whole(right) ? right : left;
  return right.length < left.length ? right : left;
}

/**
 * What a sequence of places needs: the best of what each stretch of fixed
 * characters and each other place in it needs. Every match holds every
 * stretch, so any one of them will do.
 */
function needsOfSequence(items: readonly Item[]): SourceNeed[] | null {
  let best: SourceNeed[] | null = null;
  let index = 0;
  while (index < items.length) {
    const item = items[index] as Item;
    if (item.kind !== "character") {
      if (item.kind === "other" && item.needs !== null) best = better(best, item.needs);
      index += 1;
      continue;
    }
    let end = index;
    let text = "";
    while (end < items.length && (items[end] as Item).kind === "character") {
      text += (items[end] as { value: string }).value;
      end += 1;
    }
    const closedBefore = index > 0 && (items[index - 1] as Item).kind === "edge";
    const closedAfter = end < items.length && (items[end] as Item).kind === "edge";
    let start = -1;
    for (let position = 0; position <= text.length; position += 1) {
      if (position < text.length && isNameCharacter(text[position] as string)) {
        if (start < 0) start = position;
        continue;
      }
      if (start < 0) continue;
      // A character of the stretch that is not of a name closes the run on
      // that side; at an end of the stretch only an edge does.
      const whole = (start > 0 || closedBefore) && (position < text.length || closedAfter);
      const length = position - start;
      if (length <= MAX_SOURCE_WORD_CHARACTERS && (whole || length >= MIN_PART_CHARACTERS)) {
        best = better(best, [{ text: text.slice(start, position), whole }]);
      }
      start = -1;
    }
    for (const run of text.match(CJK_RUN) ?? []) {
      const characters = [...run];
      if (characters.length >= 2) {
        best = better(best, [{ text: `${characters[0]}${characters[1]}`, whole: true }]);
      }
    }
    index = end;
  }
  return best;
}

/** What a choice between sequences needs: one need of each, or nothing. */
function needsOfChoice(alternatives: readonly Item[][]): SourceNeed[] | null {
  const needs = new Map<string, SourceNeed>();
  for (const alternative of alternatives) {
    const found = needsOfSequence(alternative);
    if (found === null) return null;
    for (const need of found) needs.set(`${need.whole ? "w" : "p"}${need.text}`, need);
  }
  return needs.size === 0 ? null : [...needs.values()];
}

/** Thrown for a construct this reader does not know; the pattern then has no known need. */
class UnreadPattern extends Error {}

const CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  t: "\t",
  n: "\n",
  r: "\r",
  f: "\f",
  v: "\v",
  0: "\0",
};

/**
 * Reads a regular expression of the kind `new RegExp(pattern)` accepts
 * without the `u` or `v` flag, far enough to tell which characters stand in
 * every match. Anything it is not sure of counts as a place that needs
 * nothing, and a construct it does not know ends the reading.
 */
class PatternReader {
  private position = 0;

  constructor(private readonly pattern: string) {}

  read(): Item[][] {
    const alternatives = this.choice();
    if (this.position < this.pattern.length) throw new UnreadPattern();
    return alternatives;
  }

  private peek(): string {
    return this.pattern[this.position] ?? "";
  }

  private choice(): Item[][] {
    const alternatives: Item[][] = [this.sequence()];
    while (this.peek() === "|") {
      this.position += 1;
      alternatives.push(this.sequence());
    }
    return alternatives;
  }

  private sequence(): Item[] {
    const items: Item[] = [];
    while (this.position < this.pattern.length && this.peek() !== "|" && this.peek() !== ")") {
      const atom = this.atom();
      const quantity = this.quantity();
      if (quantity === null) {
        items.push(...atom);
        continue;
      }
      // An edge cannot be repeated, and neither can the start of a group
      // that only looks ahead or behind.
      if (atom.length === 1 && atom[0] === EDGE) throw new UnreadPattern();
      // What may be left out needs nothing. What stands at least once needs
      // what one of it needs, but its ends are no longer known.
      items.push(quantity === 0 ? OTHER : { kind: "other", needs: needsOfSequence([OTHER, ...atom, OTHER]) });
    }
    return items;
  }

  /** The least number of times the atom before stands, or null when it stands once. */
  private quantity(): number | null {
    const character = this.peek();
    let least: number;
    if (character === "*" || character === "?") {
      least = 0;
      this.position += 1;
    } else if (character === "+") {
      least = 1;
      this.position += 1;
    } else if (character === "{") {
      const counted = /^\{(\d+)(?:,\d*)?\}/.exec(this.pattern.slice(this.position));
      // A brace that counts nothing is a brace.
      if (counted === null) return null;
      least = Number(counted[1]);
      this.position += counted[0].length;
    } else {
      return null;
    }
    if (this.peek() === "?") this.position += 1;
    return least;
  }

  private atom(): Item[] {
    const character = this.peek();
    this.position += 1;
    switch (character) {
      case "^":
      case "$":
        return [EDGE];
      case ".":
        return [OTHER];
      case "[":
        this.characterClass();
        return [OTHER];
      case "(":
        return this.group();
      case "\\":
        return [this.escape()];
      case "*":
      case "+":
      case "?":
        throw new UnreadPattern();
      default:
        return [{ kind: "character", value: character }];
    }
  }

  private characterClass(): void {
    for (;;) {
      const character = this.peek();
      if (character === "") throw new UnreadPattern();
      this.position += 1;
      if (character === "\\") this.position += 1;
      else if (character === "]") return;
    }
  }

  private group(): Item[] {
    let looks = false;
    if (this.peek() === "?") {
      const head = /^\?(?::|<[A-Za-z_$][\w$]*>|<?[=!])/.exec(this.pattern.slice(this.position));
      if (head === null) throw new UnreadPattern();
      looks = /[=!]$/.test(head[0]);
      this.position += head[0].length;
    }
    const alternatives = this.choice();
    if (this.peek() !== ")") throw new UnreadPattern();
    this.position += 1;
    // What a group looks at is not part of the match.
    if (looks) return [OTHER];
    // A group of one sequence is that sequence.
    if (alternatives.length === 1) {
      const only = alternatives[0] as Item[];
      // A group that holds nothing still stands between its neighbors.
      return only.length === 0 ? [OTHER] : only;
    }
    return [{ kind: "other", needs: needsOfChoice(alternatives.map((items) => [OTHER, ...items, OTHER])) }];
  }

  private escape(): Item {
    const character = this.peek();
    if (character === "") throw new UnreadPattern();
    this.position += 1;
    if (character === "b") return EDGE;
    if ("BdDwWsS".includes(character)) return OTHER;
    if (character >= "1" && character <= "9") {
      while (this.peek() >= "0" && this.peek() <= "9") this.position += 1;
      return OTHER;
    }
    if (character === "k") {
      const name = /^<[^>]*>/.exec(this.pattern.slice(this.position));
      if (name === null) throw new UnreadPattern();
      this.position += name[0].length;
      return OTHER;
    }
    if (character === "x" || character === "u") {
      const digits = character === "x" ? 2 : 4;
      const code = this.pattern.slice(this.position, this.position + digits);
      if (code.length !== digits || !/^[0-9A-Fa-f]+$/.test(code)) throw new UnreadPattern();
      this.position += digits;
      return { kind: "character", value: String.fromCharCode(Number.parseInt(code, 16)) };
    }
    const control = CONTROL_ESCAPES[character];
    if (control !== undefined) {
      // `\0` followed by a digit is an octal escape.
      if (character === "0" && this.peek() >= "0" && this.peek() <= "9") throw new UnreadPattern();
      return { kind: "character", value: control };
    }
    // Any other letter or digit after a backslash may mean more than itself.
    if (/[A-Za-z0-9]/.test(character)) throw new UnreadPattern();
    return { kind: "character", value: character };
  }
}

/**
 * The texts of which every match of a search pattern holds at least one, or
 * null when no such list is known: the pattern can then match a file that
 * holds none of them, and every file has to be read.
 *
 * A text is a run of letters, digits, and underscores that stands in the
 * pattern, or two adjacent CJK characters of it. A run between two characters
 * of another kind is a whole word in every match; a run at an end of the
 * pattern, or next to a part that can match anything, may be continued there
 * and is then a part of a longer word. Letter case is left to the caller: the
 * texts are as the pattern gives them.
 *
 * `fixed` says that the pattern is plain text. Otherwise it is a regular
 * expression without the `u` flag.
 */
export function sourceNeedsOf(pattern: string, fixed: boolean): SourceNeed[] | null {
  if (fixed) {
    const items: Item[] = [OTHER];
    for (let index = 0; index < pattern.length; index += 1) {
      items.push({ kind: "character", value: pattern[index] as string });
    }
    items.push(OTHER);
    return needsOfSequence(items);
  }
  try {
    const alternatives = new PatternReader(pattern).read();
    return needsOfChoice(alternatives.map((items) => [OTHER, ...items, OTHER]));
  } catch (error) {
    if (error instanceof UnreadPattern) return null;
    throw error;
  }
}
