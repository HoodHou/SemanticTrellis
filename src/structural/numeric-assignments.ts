import type { SourceContext } from "../domain/structural.js";

export interface AssignmentLine {
  line: number;
  text: string;
}

// These are matching source lines, not resolved bindings. Only simple
// assignments to upper-case names and numeric constants qualify. A dispatch table can
// assign several names on one line. Reject partial lists and repeated names.
const NAME = /\b[A-Z]\w{2,}\b/g;
const NUMBER = /^[+-]?(?:0x[\da-f]+|\d+(?:\.\d+)?)(?:[ful]+)?$/i;

function numericAssignments(lines: readonly string[]) {
  const byName = new Map<string, AssignmentLine | null>();
  for (const [index, text] of lines.entries()) {
    if (text.length > 240 || !text.includes("=") || !/(?:\bconst\b|[A-Z][A-Z0-9_]{2,})/.test(text)) continue;
    const code = text.split(/\/\/|--|#/, 1)[0]?.trim();
    if (!code || !/^[\w$]/.test(code)) continue;
    const equals = code.indexOf("=");
    if (equals < 1) continue;
    const names = code.slice(0, equals).trim().split(",");
    const values = code.slice(equals + 1).replace(/;$/, "").split(",");
    if (names.length !== values.length || !values.every(value => NUMBER.test(value.trim()))) continue;
    const match = { line: index + 1, text };
    for (const part of names) {
      const name = /(?:^|[.\s])([A-Z]\w{2,})$/.exec(part.trim())?.[1];
      if (name && /[a-z]/.test(name) && !/\bconst\b/.test(part)) continue;
      if (name) byName.set(name, byName.has(name) ? null : match);
    }
  }
  return byName;
}

/** Within a single trace, show a matching line at most once across excerpts. */
export class NumericAssignments {
  private readonly files = new WeakMap<readonly string[], ReturnType<typeof numericAssignments>>();
  private readonly shown = new Set<AssignmentLine>();
  private readonly headers = new WeakSet<readonly string[]>();
  private remaining: number;

  constructor(sourceBudget: number) {
    this.remaining = Math.min(480, Math.floor(sourceBudget / 10));
  }

  /** A short, complete block of local feature defines used by a guard. */
  directives(lines: readonly string[], context: SourceContext, available: number): AssignmentLine[] {
    if (this.headers.has(lines) || !/^\s*#\s*(?:if|elif)\b/m.test(context.text)) return [];
    const names = new Set(context.text.match(NAME));
    const found: AssignmentLine[] = [];
    let relevant = false;
    let depth = 0;
    let used = 0;
    for (let i = 0; i < Math.min(13, lines.length); i++) {
      const text = lines[i] ?? "";
      const kind = /^\s*#\s*(if|elif|else|endif|define|undef)\b/.exec(text)?.[1];
      if (!kind) break;
      used += text.length;
      if (used > Math.min(available, this.remaining) || i + 1 >= context.startLine || i === 12) return [];
      if (kind === "if") depth++;
      if (kind === "endif" && --depth < 0) return [];
      if ((kind === "else" || kind === "elif") && depth === 0) return [];
      const name = /^\s*#\s*define\s+(\w+)/.exec(text)?.[1];
      if (name && names.has(name)) relevant = true;
      found.push({ line: i + 1, text });
    }
    if (!relevant || depth !== 0) return [];
    this.headers.add(lines);
    this.remaining -= used;
    return found;
  }

  take(lines: readonly string[], context: SourceContext, available: number): AssignmentLine[] {
    if (this.remaining <= 0 || available <= 0 || lines.length > 12_000) return [];
    const names = context.text.match(NAME);
    if (!names) return [];
    let assignments = this.files.get(lines);
    if (!assignments) {
      assignments = numericAssignments(lines);
      this.files.set(lines, assignments);
    }
    const result: AssignmentLine[] = [];
    for (const name of names) {
      const match = assignments.get(name);
      if (!match || this.shown.has(match)) continue;
      if (match.line >= context.startLine && match.line <= context.endLine) {
        this.shown.add(match);
        continue;
      }
      if (match.text.length > Math.min(this.remaining, available)) continue;
      this.shown.add(match);
      result.push(match);
      this.remaining -= match.text.length;
      available -= match.text.length;
    }
    return result;
  }
}
