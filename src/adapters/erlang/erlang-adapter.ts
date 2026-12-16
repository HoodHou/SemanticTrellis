import { basename } from "node:path";
import type { StructuralConfig } from "../../domain/model.js";
import type {
  ConfigRowEntry,
  FileContribution,
  SourceSpan,
  StructuralDiagnostic,
  StructuralReference,
  StructuralReferenceKind,
  StructuralSymbol,
} from "../../domain/structural.js";
import type { LanguageAdapter, LanguageExtractionInput } from "../../ports/language-adapter.js";
import { compactPrefix } from "../compact-text.js";

const VERSION = "erlang-v4";
const EXTENSIONS = new Set([".erl", ".hrl"]);

const DEFAULT_ERLANG_PROTO_SENDERS = new Set([
  "send_proto",
  "send_msg",
  "pack_send",
  "role_send",
  "sys_conn.pack_send",
  "role.pack_send",
]);
const DEFAULT_ERLANG_PROTO_HANDLERS = new Set([
  "handle",
  "rpc",
  "handle_proto",
  "on_proto",
]);
const ERLANG_CONFIG_MODULE = /^(?:(?:data|cfg|config)_[a-z0-9_]+|[a-z0-9_]+_(?:data|cfg|config))$/;
const ERLANG_CONFIG_PATH = /(?:^|\/)(?:data|cfg|config|server_data|fix_data)(?:\/|$)/i;
const ERLANG_PROTO_RECORD = /^(?:m_\d+_to[sc]|(?:cs|sc|c2s|s2c)_[a-z0-9_]+)$/;

type TokenKind =
  | "atom"
  | "var"
  | "number"
  | "string"
  | "char"
  | "punct";

interface Token {
  kind: TokenKind;
  text: string;
  value: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

const ERLANG_KEYWORDS = new Set([
  "after",
  "and",
  "andalso",
  "band",
  "begin",
  "bnot",
  "bor",
  "bsl",
  "bsr",
  "bxor",
  "case",
  "catch",
  "cond",
  "div",
  "end",
  "fun",
  "if",
  "let",
  "maybe",
  "not",
  "of",
  "or",
  "orelse",
  "receive",
  "rem",
  "try",
  "when",
  "xor",
]);

const BLOCK_OPENERS = new Set(["begin", "case", "fun", "if", "maybe", "receive", "try"]);

const OTP_CALLBACKS: Readonly<Record<string, ReadonlySet<string>>> = {
  gen_server: new Set([
    "init/1",
    "handle_call/3",
    "handle_cast/2",
    "handle_info/2",
    "handle_continue/2",
    "terminate/2",
    "code_change/3",
    "format_status/1",
    "format_status/2",
  ]),
  gen_statem: new Set([
    "init/1",
    "callback_mode/0",
    "handle_event/4",
    "terminate/3",
    "code_change/4",
    "format_status/1",
    "format_status/2",
  ]),
  gen_fsm: new Set([
    "init/1",
    "handle_event/3",
    "handle_sync_event/4",
    "handle_info/3",
    "terminate/3",
    "code_change/4",
  ]),
  gen_event: new Set([
    "init/1",
    "handle_event/2",
    "handle_call/2",
    "handle_info/2",
    "terminate/2",
    "code_change/3",
  ]),
  supervisor: new Set(["init/1"]),
  application: new Set(["start/2", "stop/1", "prep_stop/1", "config_change/3"]),
};

const MULTI_CHAR_PUNCTS = [
  "=/=",
  "=:=",
  "...",
  "<-",
  "<=",
  ">=",
  "==",
  "/=",
  "->",
  "::",
  ":=",
  "=>",
  "||",
  "++",
  "--",
  "<<",
  ">>",
  "..",
] as const;

const DYNAMIC_MFA_CALLS = new Set([
  "apply",
  "spawn",
  "spawn_link",
  "spawn_monitor",
  "spawn_opt",
]);

function isIdentPart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "@"
  );
}

function isLower(ch: string): boolean {
  return ch >= "a" && ch <= "z";
}

function isUpperOrUnderscore(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || ch === "_";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function lineCountOf(source: string): number {
  if (source.length === 0) return 1;
  const lines = source.split(/\r?\n/);
  return lines.at(-1) === "" ? Math.max(1, lines.length - 1) : lines.length;
}

function unquote(text: string): string {
  if (text.length < 2) return text;
  const inner = text.slice(1, -1);
  return inner.replace(/\\(.)/g, "$1");
}

function tokenizeErlang(source: string): { tokens: Token[]; diagnostics: StructuralDiagnostic[] } {
  const tokens: Token[] = [];
  const diagnostics: StructuralDiagnostic[] = [];
  let offset = 0;
  let line = 1;
  let column = 1;
  const length = source.length;

  const advance = (): string => {
    const ch = source[offset] ?? "";
    offset += 1;
    if (ch === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return ch;
  };

  while (offset < length) {
    const ch = source[offset] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      advance();
      continue;
    }
    if (ch === "%") {
      while (offset < length && source[offset] !== "\n") advance();
      continue;
    }

    const startOffset = offset;
    const startLine = line;
    const startColumn = column;

    if (ch === '"') {
      advance();
      let closed = false;
      while (offset < length) {
        const next = advance();
        if (next === "\\" && offset < length) {
          advance();
          continue;
        }
        if (next === '"') {
          closed = true;
          break;
        }
      }
      const text = source.slice(startOffset, offset);
      if (!closed) {
        diagnostics.push({
          path: "",
          code: "erlang-unterminated-string",
          message: "Unterminated string literal.",
          line: startLine,
          column: startColumn,
        });
      }
      tokens.push({
        kind: "string",
        text,
        value: unquote(text),
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    if (ch === "'") {
      advance();
      let closed = false;
      while (offset < length) {
        const next = advance();
        if (next === "\\" && offset < length) {
          advance();
          continue;
        }
        if (next === "'") {
          closed = true;
          break;
        }
      }
      const text = source.slice(startOffset, offset);
      if (!closed) {
        diagnostics.push({
          path: "",
          code: "erlang-unterminated-atom",
          message: "Unterminated quoted atom.",
          line: startLine,
          column: startColumn,
        });
      }
      tokens.push({
        kind: "atom",
        text,
        value: unquote(text),
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    if (ch === "$") {
      advance();
      if (offset < length) {
        const escaped = advance();
        if (escaped === "\\" && offset < length) {
          const code = advance();
          if (code === "x" && source[offset] === "{") {
            while (offset < length && source[offset] !== "}") advance();
            if (source[offset] === "}") advance();
          } else if (code === "x" && offset + 1 < length) {
            advance();
            advance();
          } else if (code === "^" && offset < length) {
            advance();
          } else if (code >= "0" && code <= "7") {
            let oct = 0;
            while (oct < 2 && offset < length && (source[offset] ?? "") >= "0" && (source[offset] ?? "") <= "7") {
              advance();
              oct += 1;
            }
          }
        }
      }
      const text = source.slice(startOffset, offset);
      tokens.push({
        kind: "char",
        text,
        value: text,
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    if (isDigit(ch)) {
      while (offset < length && (isDigit(source[offset] ?? "") || source[offset] === "_")) advance();
      if (source[offset] === "#") {
        advance();
        while (offset < length && isIdentPart(source[offset] ?? "")) advance();
      } else if (source[offset] === "." && isDigit(source[offset + 1] ?? "")) {
        advance();
        while (offset < length && (isDigit(source[offset] ?? "") || source[offset] === "_")) advance();
        if (source[offset] === "e" || source[offset] === "E") {
          advance();
          if (source[offset] === "+" || source[offset] === "-") advance();
          while (offset < length && isDigit(source[offset] ?? "")) advance();
        }
      }
      const text = source.slice(startOffset, offset);
      tokens.push({
        kind: "number",
        text,
        value: text,
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    if (isLower(ch)) {
      while (offset < length && isIdentPart(source[offset] ?? "")) advance();
      const text = source.slice(startOffset, offset);
      tokens.push({
        kind: "atom",
        text,
        value: text,
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    if (isUpperOrUnderscore(ch)) {
      while (offset < length && isIdentPart(source[offset] ?? "")) advance();
      const text = source.slice(startOffset, offset);
      tokens.push({
        kind: "var",
        text,
        value: text,
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    let matchedPunct: string | null = null;
    for (const punct of MULTI_CHAR_PUNCTS) {
      if (source.startsWith(punct, offset)) {
        matchedPunct = punct;
        break;
      }
    }
    if (matchedPunct !== null) {
      for (let i = 0; i < matchedPunct.length; i += 1) advance();
      tokens.push({
        kind: "punct",
        text: matchedPunct,
        value: matchedPunct,
        startOffset,
        endOffset: offset,
        startLine,
        startColumn,
        endLine: line,
        endColumn: column,
      });
      continue;
    }

    advance();
    tokens.push({
      kind: "punct",
      text: ch,
      value: ch,
      startOffset,
      endOffset: offset,
      startLine,
      startColumn,
      endLine: line,
      endColumn: column,
    });
  }

  return { tokens, diagnostics };
}

function isFormTerminator(source: string, token: Token): boolean {
  if (token.kind !== "punct" || token.text !== ".") return false;
  const next = source[token.endOffset];
  return (
    next === undefined ||
    next === " " ||
    next === "\t" ||
    next === "\r" ||
    next === "\n" ||
    next === "\f" ||
    next === "%"
  );
}

/**
 * Whether `fun` opens a `fun ... end` block rather than a `fun Name/Arity`
 * or `fun Mod:Name/Arity` reference.
 */
function isFunBlockOpener(tokens: readonly Token[], index: number): boolean {
  const next = tokens[index + 1];
  if (next === undefined) return false;
  if (next.kind === "punct" && next.text === "(") return true;
  if (next.kind === "var" && tokens[index + 2]?.kind === "punct" && tokens[index + 2]?.text === "(") {
    return true;
  }
  return false;
}

function splitForms(source: string, tokens: readonly Token[]): Token[][] {
  const forms: Token[][] = [];
  let current: Token[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let blockDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    current.push(token);
    if (token.kind === "punct") {
      if (token.text === "(") parenDepth += 1;
      else if (token.text === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (token.text === "[") bracketDepth += 1;
      else if (token.text === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (token.text === "{") braceDepth += 1;
      else if (token.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (
        token.text === "." &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        blockDepth === 0 &&
        isFormTerminator(source, token)
      ) {
        forms.push(current);
        current = [];
      }
    } else if (token.kind === "atom") {
      if (token.text === "fun") {
        if (isFunBlockOpener(tokens, i)) blockDepth += 1;
      } else if (BLOCK_OPENERS.has(token.text)) {
        blockDepth += 1;
      } else if (token.text === "end") {
        blockDepth = Math.max(0, blockDepth - 1);
      }
    }
  }
  if (current.length > 0) forms.push(current);
  return forms;
}

function spanFromTokens(first: Token, last: Token): SourceSpan {
  return {
    startLine: first.startLine,
    startColumn: first.startColumn,
    endLine: last.endLine,
    endColumn: last.endColumn,
  };
}

/** Finds matching closing delimiter `close` for `open` at `openIndex`. */
function findMatching(
  tokens: readonly Token[],
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.kind !== "punct") continue;
    if (token.text === open) depth += 1;
    else if (token.text === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Counts top-level comma-separated items inside `( ... )` or `[ ... ]`. */
function countArguments(tokens: readonly Token[], openIndex: number, closeIndex: number): number {
  if (closeIndex <= openIndex + 1) return 0;
  let count = 1;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let binary = 0;
  for (let i = openIndex + 1; i < closeIndex; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.kind !== "punct") continue;
    if (token.text === "(") paren += 1;
    else if (token.text === ")") paren = Math.max(0, paren - 1);
    else if (token.text === "[") bracket += 1;
    else if (token.text === "]") bracket = Math.max(0, bracket - 1);
    else if (token.text === "{") brace += 1;
    else if (token.text === "}") brace = Math.max(0, brace - 1);
    else if (token.text === "<<") binary += 1;
    else if (token.text === ">>") binary = Math.max(0, binary - 1);
    else if (token.text === "," && paren === 0 && bracket === 0 && brace === 0 && binary === 0) {
      count += 1;
    }
  }
  return count;
}

/** Splits top-level comma-separated token slices inside a delimiter pair. */
function splitArgumentSlices(
  tokens: readonly Token[],
  openIndex: number,
  closeIndex: number,
): Token[][] {
  if (closeIndex <= openIndex + 1) return [];
  const slices: Token[][] = [];
  let current: Token[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let binary = 0;
  for (let i = openIndex + 1; i < closeIndex; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token.kind === "punct") {
      if (token.text === "(") paren += 1;
      else if (token.text === ")") paren = Math.max(0, paren - 1);
      else if (token.text === "[") bracket += 1;
      else if (token.text === "]") bracket = Math.max(0, bracket - 1);
      else if (token.text === "{") brace += 1;
      else if (token.text === "}") brace = Math.max(0, brace - 1);
      else if (token.text === "<<") binary += 1;
      else if (token.text === ">>") binary = Math.max(0, binary - 1);
      else if (token.text === "," && paren === 0 && bracket === 0 && brace === 0 && binary === 0) {
        slices.push(current);
        current = [];
        continue;
      }
    }
    current.push(token);
  }
  if (current.length > 0) slices.push(current);
  return slices;
}

interface ParsedFunctionForm {
  name: string;
  arity: number;
  firstToken: Token;
  lastToken: Token;
  paramEndOffset: number;
  bodyTokens: readonly Token[];
  headPatternTokens: readonly Token[];
}

function splitTopLevelClauses(form: readonly Token[]): Token[][] {
  const clauses: Token[][] = [];
  let current: Token[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let block = 0;
  for (let i = 0; i < form.length; i += 1) {
    const tok = form[i];
    if (tok === undefined) continue;
    if (tok.kind === "punct") {
      if (tok.text === "(") paren += 1;
      else if (tok.text === ")") paren = Math.max(0, paren - 1);
      else if (tok.text === "[") bracket += 1;
      else if (tok.text === "]") bracket = Math.max(0, bracket - 1);
      else if (tok.text === "{") brace += 1;
      else if (tok.text === "}") brace = Math.max(0, brace - 1);
      else if (
        tok.text === ";" &&
        paren === 0 &&
        bracket === 0 &&
        brace === 0 &&
        block === 0
      ) {
        if (current.length > 0) clauses.push(current);
        current = [];
        continue;
      }
    } else if (tok.kind === "atom") {
      if (tok.text === "fun") {
        if (isFunBlockOpener(form, i)) block += 1;
      } else if (BLOCK_OPENERS.has(tok.text)) {
        block += 1;
      } else if (tok.text === "end") {
        block = Math.max(0, block - 1);
      }
    }
    current.push(tok);
  }
  if (current.length > 0) clauses.push(current);
  return clauses;
}

function parseFunctionForm(form: readonly Token[]): ParsedFunctionForm | null {
  const first = form[0];
  const open = form[1];
  if (
    first === undefined ||
    open === undefined ||
    first.kind !== "atom" ||
    ERLANG_KEYWORDS.has(first.value) ||
    open.kind !== "punct" ||
    open.text !== "("
  ) {
    return null;
  }
  const closeIndex = findMatching(form, 1, "(", ")");
  if (closeIndex < 0) return null;
  const arity = countArguments(form, 1, closeIndex);
  const clauses = splitTopLevelClauses(form);
  const bodyTokens: Token[] = [];
  const headPatternTokens: Token[] = [];
  let sawArrow = false;

  for (const clause of clauses) {
    if (clause.length < 3 || clause[1]?.kind !== "punct" || clause[1].text !== "(") continue;
    const clauseClose = findMatching(clause, 1, "(", ")");
    if (clauseClose < 0) continue;
    let arrowIndex = -1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = clauseClose + 1; i < clause.length; i += 1) {
      const tok = clause[i];
      if (tok === undefined || tok.kind !== "punct") continue;
      if (tok.text === "(") paren += 1;
      else if (tok.text === ")") paren = Math.max(0, paren - 1);
      else if (tok.text === "[") bracket += 1;
      else if (tok.text === "]") bracket = Math.max(0, bracket - 1);
      else if (tok.text === "{") brace += 1;
      else if (tok.text === "}") brace = Math.max(0, brace - 1);
      else if (tok.text === "->" && paren === 0 && bracket === 0 && brace === 0) {
        arrowIndex = i;
        break;
      }
    }
    if (arrowIndex < 0) continue;
    sawArrow = true;
    // A clause of a generated data module can hold hundreds of thousands of tokens;
    // spreading into Function.prototype.apply/push overflows the V8 call stack.
    for (let k = 2; k < clauseClose; k += 1) headPatternTokens.push(clause[k]!);
    for (let k = clauseClose + 1; k < clause.length; k += 1) bodyTokens.push(clause[k]!);
  }

  if (!sawArrow) return null;
  const closeToken = form[closeIndex];
  const lastToken = form[form.length - 1];
  if (closeToken === undefined || lastToken === undefined) return null;
  return {
    name: first.value,
    arity,
    firstToken: first,
    lastToken,
    paramEndOffset: closeToken.endOffset,
    bodyTokens,
    headPatternTokens,
  };
}

interface RefCandidate {
  kind: StructuralReferenceKind;
  targetName: string;
  targetQualifier: string | null;
  argumentCount: number | null;
  line: number;
  column: number;
}

function listLengthOfSlice(slice: readonly Token[]): number | null {
  if (slice.length < 2) return null;
  const first = slice[0];
  const last = slice[slice.length - 1];
  if (first?.kind !== "punct" || first.text !== "[" || last?.kind !== "punct" || last.text !== "]") {
    return null;
  }
  if (slice.some((tok) => tok.kind === "punct" && tok.text === "|")) return null;
  return countArguments(slice, 0, slice.length - 1);
}

function extractErlangProtoArg(slice: readonly Token[] | undefined): string | null {
  if (slice === undefined || slice.length === 0) return null;
  if (slice.length === 1) {
    const only = slice[0];
    if (only === undefined) return null;
    if (only.kind === "number" || only.kind === "atom" || only.kind === "string") {
      return only.value;
    }
  }
  if (slice[0]?.kind === "punct" && slice[0].text === "#" && slice[1]?.kind === "atom") {
    return slice[1].value;
  }
  if (slice[0]?.kind === "punct" && slice[0].text === "?" && slice[1] !== undefined) {
    return slice[1].value;
  }
  return null;
}

function extractBodyReferences(
  tokens: readonly Token[],
  moduleName: string | null,
  structural?: StructuralConfig,
): RefCandidate[] {
  const protoSenders = new Set([
    ...DEFAULT_ERLANG_PROTO_SENDERS,
    ...(structural?.protoSenders ?? []),
  ]);
  const configReaders = new Set(structural?.configReaders ?? []);
  const refs: RefCandidate[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;

    // 1. Macro reference: ?MACRO or ?MACRO(...)
    if (tok.kind === "punct" && tok.text === "?") {
      const nameTok = tokens[i + 1];
      if (nameTok !== undefined && (nameTok.kind === "var" || nameTok.kind === "atom")) {
        const nextTok = tokens[i + 2];
        let arity: number | null = null;
        if (nextTok?.kind === "punct" && nextTok.text === "(") {
          const close = findMatching(tokens, i + 2, "(", ")");
          if (close > 0) arity = countArguments(tokens, i + 2, close);
        }
        refs.push({
          kind: "references",
          targetName: nameTok.value,
          targetQualifier: `erl::${nameTok.value}`,
          argumentCount: arity,
          line: nameTok.startLine,
          column: nameTok.startColumn,
        });
      }
      continue;
    }

    // 2. Record reference: #rec_name{...} or #rec_name.field
    if (tok.kind === "punct" && tok.text === "#") {
      const recTok = tokens[i + 1];
      const afterRec = tokens[i + 2];
      if (
        recTok !== undefined &&
        recTok.kind === "atom" &&
        !ERLANG_KEYWORDS.has(recTok.value) &&
        afterRec !== undefined &&
        afterRec.kind === "punct" &&
        (afterRec.text === "{" || afterRec.text === ".")
      ) {
        refs.push({
          kind: "references",
          targetName: recTok.value,
          targetQualifier: `erl::${recTok.value}`,
          argumentCount: null,
          line: recTok.startLine,
          column: recTok.startColumn,
        });
      }
      continue;
    }

    // 3. Fun captures: fun Mod:Fun/Arity or fun Fun/Arity
    if (tok.kind === "atom" && tok.value === "fun") {
      const a = tokens[i + 1];
      const b = tokens[i + 2];
      const c = tokens[i + 3];
      const d = tokens[i + 4];
      const e = tokens[i + 5];
      if (
        a?.kind === "atom" &&
        b?.kind === "punct" &&
        b.text === ":" &&
        c?.kind === "atom" &&
        d?.kind === "punct" &&
        d.text === "/" &&
        e?.kind === "number"
      ) {
        const arity = Number.parseInt(e.value, 10);
        refs.push({
          kind: "call",
          targetName: c.value,
          targetQualifier: `${a.value}.${c.value}`,
          argumentCount: Number.isNaN(arity) ? null : arity,
          line: c.startLine,
          column: c.startColumn,
        });
        i += 5;
        continue;
      }
      if (
        a?.kind === "atom" &&
        !ERLANG_KEYWORDS.has(a.value) &&
        b?.kind === "punct" &&
        b.text === "/" &&
        c?.kind === "number"
      ) {
        const arity = Number.parseInt(c.value, 10);
        refs.push({
          kind: "call",
          targetName: a.value,
          targetQualifier: moduleName === null ? null : `${moduleName}.${a.value}`,
          argumentCount: Number.isNaN(arity) ? null : arity,
          line: a.startLine,
          column: a.startColumn,
        });
        i += 3;
        continue;
      }
      continue;
    }

    // 4. Remote calls: Mod:Fun(...) or Var:Fun(...) or Mod:Var(...)
    if (tok.kind === "punct" && tok.text === ":") {
      const left = tokens[i - 1];
      const right = tokens[i + 1];
      const open = tokens[i + 2];
      if (
        left !== undefined &&
        right !== undefined &&
        open?.kind === "punct" &&
        open.text === "("
      ) {
        const close = findMatching(tokens, i + 2, "(", ")");
        const arity = close > 0 ? countArguments(tokens, i + 2, close) : null;
        if (left.kind === "atom" && right.kind === "atom") {
          const qualified = `${left.value}.${right.value}`;
          refs.push({
            kind: "call",
            targetName: right.value,
            targetQualifier: qualified,
            argumentCount: arity,
            line: right.startLine,
            column: right.startColumn,
          });
          if (ERLANG_CONFIG_MODULE.test(left.value) || configReaders.has(left.value) || configReaders.has(qualified)) {
            refs.push({
              kind: "reads_config",
              targetName: left.value,
              targetQualifier: `config::${left.value}`,
              argumentCount: null,
              line: left.startLine,
              column: left.startColumn,
            });
          }
          if ((protoSenders.has(right.value) || protoSenders.has(qualified)) && close > 0) {
            const args = splitArgumentSlices(tokens, i + 2, close);
            const anchor =
              extractErlangProtoArg(args[0]) ??
              extractErlangProtoArg(args[1]);
            if (anchor !== null) {
              refs.push({
                kind: "sends_proto",
                targetName: anchor,
                targetQualifier: `proto::${anchor}`,
                argumentCount: null,
                line: right.startLine,
                column: right.startColumn,
              });
            }
          }
          // Resolve literal MFA passed to erlang:apply/3 or spawn*/3-4.
          if (left.value === "erlang" && DYNAMIC_MFA_CALLS.has(right.value) && close > 0) {
            const args = splitArgumentSlices(tokens, i + 2, close);
            emitDynamicMfa(args, refs);
          }
        } else if (right.kind === "atom" && !ERLANG_KEYWORDS.has(right.value)) {
          refs.push({
            kind: "invoke",
            targetName: right.value,
            targetQualifier: null,
            argumentCount: arity,
            line: right.startLine,
            column: right.startColumn,
          });
        }
      }
      continue;
    }

    // 5. Local calls: Fun(...) (not preceded by `:`, `#`, `?`, or `-`)
    if (
      tok.kind === "atom" &&
      !ERLANG_KEYWORDS.has(tok.value) &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.text === "("
    ) {
      const prev = tokens[i - 1];
      if (
        prev?.kind === "punct" &&
        (prev.text === ":" || prev.text === "#" || prev.text === "?" || prev.text === "-")
      ) {
        continue;
      }
      // Skip clause heads inside `fun Name(Args) -> ...` (rare) or type specs.
      const close = findMatching(tokens, i + 1, "(", ")");
      const arity = close > 0 ? countArguments(tokens, i + 1, close) : null;
      refs.push({
        kind: "call",
        targetName: tok.value,
        targetQualifier: moduleName === null ? null : `${moduleName}.${tok.value}`,
        argumentCount: arity,
        line: tok.startLine,
        column: tok.startColumn,
      });
      if (protoSenders.has(tok.value) && close > 0) {
        const args = splitArgumentSlices(tokens, i + 1, close);
        const anchor = extractErlangProtoArg(args[0]) ?? extractErlangProtoArg(args[1]);
        if (anchor !== null) {
          refs.push({
            kind: "sends_proto",
            targetName: anchor,
            targetQualifier: `proto::${anchor}`,
            argumentCount: null,
            line: tok.startLine,
            column: tok.startColumn,
          });
        }
      }
      if (DYNAMIC_MFA_CALLS.has(tok.value) && close > 0) {
        const args = splitArgumentSlices(tokens, i + 1, close);
        emitDynamicMfa(args, refs);
      }
    }
  }

  return refs;
}

function emitDynamicMfa(args: readonly Token[][], refs: RefCandidate[]): void {
  // Handle apply(Mod, Fun, Args) or spawn(Node, Mod, Fun, Args)
  let modIndex = 0;
  if (args.length >= 4 && args[1]?.length === 1 && args[1][0]?.kind === "atom") {
    modIndex = 1;
  }
  const modSlice = args[modIndex];
  const funSlice = args[modIndex + 1];
  const listSlice = args[modIndex + 2];
  if (
    modSlice?.length === 1 &&
    modSlice[0]?.kind === "atom" &&
    funSlice?.length === 1 &&
    funSlice[0]?.kind === "atom"
  ) {
    const arity = listSlice === undefined ? null : listLengthOfSlice(listSlice);
    refs.push({
      kind: "call",
      targetName: funSlice[0].value,
      targetQualifier: `${modSlice[0].value}.${funSlice[0].value}`,
      argumentCount: arity,
      line: funSlice[0].startLine,
      column: funSlice[0].startColumn,
    });
  }
}

function parseExportList(form: readonly Token[]): Set<string> {
  const exported = new Set<string>();
  const bracketOpen = form.findIndex((tok) => tok.kind === "punct" && tok.text === "[");
  if (bracketOpen < 0) return exported;
  const bracketClose = findMatching(form, bracketOpen, "[", "]");
  if (bracketClose < 0) return exported;
  for (let i = bracketOpen + 1; i < bracketClose - 2; i += 1) {
    const nameTok = form[i];
    const slash = form[i + 1];
    const arityTok = form[i + 2];
    if (
      nameTok?.kind === "atom" &&
      slash?.kind === "punct" &&
      slash.text === "/" &&
      arityTok?.kind === "number"
    ) {
      exported.add(`${nameTok.value}/${arityTok.value}`);
      i += 2;
    }
  }
  return exported;
}

function parseRecordFields(
  form: readonly Token[],
  braceOpen: number,
  braceClose: number,
): Array<{ name: string; token: Token; endToken: Token }> {
  const fields: Array<{ name: string; token: Token; endToken: Token }> = [];
  const slices = splitArgumentSlices(form, braceOpen, braceClose);
  for (const slice of slices) {
    const head = slice[0];
    const tail = slice[slice.length - 1];
    if (head !== undefined && tail !== undefined && head.kind === "atom" && !ERLANG_KEYWORDS.has(head.value)) {
      fields.push({ name: head.value, token: head, endToken: tail });
    }
  }
  return fields;
}

const ERLANG_DATA_LOOKUP_FUNS = new Set([
  "get",
  "find",
  "row",
  "get_cfg",
  "get_data",
  "get_row",
  "get_info",
  "get_config",
  "lookup",
  "cfg",
]);
const ERLANG_DATA_LOOKUP_PREFIX = /^(?:get|find|lookup|row|cfg)_[a-z0-9_]+$/;
const ERLANG_EMPTY_ROW_ATOMS = new Set(["undefined", "false", "null", "nil", "none", "error"]);
const ERLANG_GENERIC_ID_STEMS = new Set(["id", "row", "cfg", "config", "data", "key", "index", "seq", "uid"]);

function isErlangDataLookupFn(name: string): boolean {
  return ERLANG_DATA_LOOKUP_FUNS.has(name) || ERLANG_DATA_LOOKUP_PREFIX.test(name);
}

function decodeErlangBinaryBytes(inner: readonly Token[]): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const tok = inner[i]!;
    if (tok.kind === "punct" && tok.text === ",") continue;
    if (tok.kind !== "number") return null;
    const n = Number(tok.value.replace(/_/g, ""));
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    bytes.push(n);
  }
  if (bytes.length === 0) return "";
  try {
    const decoded = Buffer.from(bytes).toString("utf8");
    // Reject binary blobs containing control chars other than tab/newline.
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function decodeErlangLiteral(slice: readonly Token[]): string | number | boolean | null {
  if (slice.length === 0) return null;
  if (slice.length === 1) {
    const tok = slice[0]!;
    if (tok.kind === "string") return tok.value;
    if (tok.kind === "number") {
      const n = Number(tok.value.replace(/_/g, ""));
      return Number.isFinite(n) ? n : tok.value;
    }
    if (tok.kind === "atom") {
      if (tok.value === "true") return true;
      if (tok.value === "false") return false;
      return tok.value;
    }
  }
  // Signed number: `-123`
  if (slice.length === 2 && slice[0]?.text === "-" && slice[1]?.kind === "number") {
    const n = -Number(slice[1].value.replace(/_/g, ""));
    return Number.isFinite(n) ? n : `-${slice[1].value}`;
  }
  // Binary UTF-8 string (`<<"冰霜新星"/utf8>>`, `<<"text">>`) or byte-array binary (`<<228,184,173>>`)
  if (slice[0]?.text === "<<" && slice.at(-1)?.text === ">>") {
    if (slice[1]?.kind === "string") return slice[1].value;
    const decodedBytes = decodeErlangBinaryBytes(slice.slice(1, -1));
    if (decodedBytes !== null) return decodedBytes;
  }
  return slice.map((t) => t.text).join("").slice(0, 200);
}

function decodeErlangClauseKey(keySlice: readonly Token[]): string | number | null {
  if (keySlice.length === 0) return null;
  // Single literal key or composite tuple/multi-arg key such as `(1001, 2)` or `({1001, 2})`
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  const pushPart = (slice: readonly Token[]): boolean => {
    const trimmed = slice[0]?.text === "{" && slice.at(-1)?.text === "}" && slice.length > 2
      ? slice.slice(1, -1)
      : slice;
    if (trimmed.length === 0) return false;
    // Reject variable or wildcard patterns (`Id`, `_`, `_Key`)
    for (const tok of trimmed) {
      if (tok.kind === "var") return false;
    }
    const decoded = decodeErlangLiteral(trimmed);
    if (decoded === null) return false;
    const text = String(decoded).trim();
    if (text.length === 0 || text.startsWith("_")) return false;
    parts.push(text);
    return true;
  };
  for (let i = 0; i < keySlice.length; i += 1) {
    const t = keySlice[i]!;
    if (t.kind === "punct") {
      if (t.text === "(" || t.text === "[" || t.text === "{" || t.text === "<<") depth += 1;
      else if (t.text === ")" || t.text === "]" || t.text === "}" || t.text === ">>") depth = Math.max(0, depth - 1);
      else if (t.text === "," && depth === 0) {
        if (!pushPart(keySlice.slice(start, i))) return null;
        start = i + 1;
      }
    }
  }
  if (!pushPart(keySlice.slice(start))) return null;
  if (parts.length === 1) {
    const single = parts[0]!;
    const numeric = Number(single);
    return /^-?\d+(?:\.\d+)?$/.test(single) && Number.isFinite(numeric) ? numeric : single;
  }
  return parts.join(",");
}

function dataTableNameFor(moduleName: string, fnName: string): string {
  if (ERLANG_DATA_LOOKUP_FUNS.has(fnName)) return moduleName;
  const stem = fnName.replace(/^(?:get|find|lookup|row|cfg)_/, "");
  if (!stem || moduleName.toLowerCase().includes(stem.toLowerCase())) return moduleName;
  return `${moduleName}:${stem}`;
}

function extractErlangDataRows(
  form: readonly Token[],
  moduleName: string,
  allowScalar: boolean,
): { rows: ConfigRowEntry[]; fields: Set<string> } {
  const rows: ConfigRowEntry[] = [];
  const fields = new Set<string>();
  const clauses = splitTopLevelClauses(form);
  for (const clause of clauses) {
    const head = clause[0];
    if (head?.kind !== "atom" || !isErlangDataLookupFn(head.value)) continue;
    if (clause[1]?.text !== "(") continue;
    const paramClose = findMatching(clause, 1, "(", ")");
    if (paramClose < 0) continue;
    const keyVal = decodeErlangClauseKey(clause.slice(2, paramClose));
    if (keyVal === null) continue;
    const rowId = String(keyVal).trim();
    if (rowId.length === 0) continue;

    // Locate top-level `->` and inspect returned body
    const arrowIndex = clause.findIndex((t, i) => i > paramClose && t.kind === "punct" && t.text === "->");
    if (arrowIndex < 0) continue;
    const body = clause.slice(arrowIndex + 1);
    if (body.length === 0) continue;
    if (body.length === 1 && body[0]?.kind === "atom" && ERLANG_EMPTY_ROW_ATOMS.has(body[0].value)) continue;
    if (body.length === 2 && body[0]?.text === "[" && body[1]?.text === "]") continue;

    const tableName = dataTableNameFor(moduleName, head.value);
    const rowObj: Record<string, unknown> = { id: keyVal };
    if (!ERLANG_DATA_LOOKUP_FUNS.has(head.value)) rowObj._fn = head.value;
    const searchParts: string[] = [tableName, moduleName, head.value, rowId];
    let extractedFields = 0;

    // 1. Map `#{k => v}` or Record `#rec{k = v}`
    const mapOrRecordOpen = body.findIndex((t, i) => {
      if (t.kind !== "punct" || t.text !== "{") return false;
      const prev = body[i - 1];
      const prev2 = body[i - 2];
      return prev?.text === "#" || (prev?.kind === "atom" && prev2?.text === "#");
    });
    if (mapOrRecordOpen >= 0) {
      const braceClose = findMatching(body, mapOrRecordOpen, "{", "}");
      if (braceClose > mapOrRecordOpen) {
        const entries = splitArgumentSlices(body, mapOrRecordOpen, braceClose);
        for (const entry of entries) {
          const sepIdx = entry.findIndex(
            (t) => t.kind === "punct" && (t.text === "=>" || t.text === ":=" || t.text === "="),
          );
          if (sepIdx <= 0) continue;
          const kTok = entry[0];
          if (kTok === undefined) continue;
          const fieldName = kTok.kind === "atom" || kTok.kind === "string" ? kTok.value : kTok.text;
          const val = decodeErlangLiteral(entry.slice(sepIdx + 1));
          if (val === null) continue;
          fields.add(fieldName);
          rowObj[fieldName] = val;
          searchParts.push(`${fieldName} ${String(val)}`);
          extractedFields += 1;
        }
      }
    } else if (body[0]?.kind === "punct" && body[0].text === "[") {
      // 2. Proplist `[{k, v}, ...]` or list constant
      const bracketClose = findMatching(body, 0, "[", "]");
      if (bracketClose > 1) {
        const items = splitArgumentSlices(body, 0, bracketClose);
        for (const item of items) {
          if (item[0]?.text === "{" && item.at(-1)?.text === "}" && item.length >= 4) {
            const pair = splitArgumentSlices(item, 0, item.length - 1);
            if (pair.length === 2 && pair[0]?.[0] !== undefined) {
              const kTok = pair[0][0];
              const fieldName = kTok.kind === "atom" || kTok.kind === "string" ? kTok.value : kTok.text;
              const val = decodeErlangLiteral(pair[1]!);
              if (val !== null) {
                fields.add(fieldName);
                rowObj[fieldName] = val;
                searchParts.push(`${fieldName} ${String(val)}`);
                extractedFields += 1;
              }
            }
          }
        }
        if (extractedFields === 0) {
          const rawVal = decodeErlangLiteral(body.slice(0, bracketClose + 1));
          if (rawVal !== null) {
            fields.add("value");
            rowObj.value = rawVal;
            searchParts.push(String(rawVal));
            extractedFields = 1;
          }
        }
      }
    } else if (body[0]?.kind === "punct" && body[0].text === "{") {
      // 3. Raw tuple `{record_tag, val1, val2, ...}` or `{val1, val2, ...}`
      const tupleClose = findMatching(body, 0, "{", "}");
      if (tupleClose > 1) {
        const elems = splitArgumentSlices(body, 0, tupleClose);
        let colOffset = 0;
        if (elems.length >= 2 && elems[0]?.length === 1 && elems[0][0]?.kind === "atom") {
          rowObj._record = elems[0][0].value;
          searchParts.push(elems[0][0].value);
          colOffset = 1;
        }
        for (let idx = colOffset; idx < elems.length; idx += 1) {
          const val = decodeErlangLiteral(elems[idx]!);
          if (val === null) continue;
          const fieldName = `col_${idx - colOffset + 1}`;
          fields.add(fieldName);
          rowObj[fieldName] = val;
          searchParts.push(String(val));
          extractedFields += 1;
        }
      }
    } else if (allowScalar) {
      // 4. Scalar / binary value constant (e.g., `get_const(max_lv) -> 100;`)
      const scalar = decodeErlangLiteral(body);
      if (scalar !== null && String(scalar).trim().length > 0) {
        fields.add("value");
        rowObj.value = scalar;
        searchParts.push(String(scalar));
        extractedFields = 1;
      }
    }

    if (extractedFields > 0) {
      rows.push({
        tableName,
        rowId,
        line: head.startLine,
        rowJson: JSON.stringify(rowObj),
        searchText: searchParts.join(" ").slice(0, 4_000),
      });
    }
  }
  return { rows, fields };
}

export class ErlangLanguageAdapter implements LanguageAdapter {
  readonly id = "erlang";
  readonly version = VERSION;
  readonly extensions = EXTENSIONS;

  extract(input: LanguageExtractionInput): FileContribution {
    const totalLines = lineCountOf(input.source);
    const fileSymbol: StructuralSymbol = {
      id: `${input.path}#file`,
      path: input.path,
      name: basename(input.path),
      qualifiedName: input.path,
      kind: "file",
      span: { startLine: 1, startColumn: 1, endLine: totalLines, endColumn: 1 },
      signature: input.path,
      parentId: null,
      callArity: null,
      partial: false,
    };

    const { tokens, diagnostics: lexDiagnostics } = tokenizeErlang(input.source);
    const diagnostics: StructuralDiagnostic[] = lexDiagnostics.map((item) => ({
      ...item,
      path: input.path,
    }));
    const forms = splitForms(input.source, tokens);

    let moduleName: string | null = null;
    let moduleSymbol: StructuralSymbol | null = null;
    const exportedFunctions = new Set<string>();
    const behaviours: string[] = [];
    const symbols: StructuralSymbol[] = [fileSymbol];
    const duplicateCounts = new Map<string, number>();
    const refCounts = new Map<string, number>();
    const references: StructuralReference[] = [];

    const nextSymbolId = (kind: StructuralSymbol["kind"], qualifiedName: string): string => {
      const key = `${kind}:${qualifiedName}`;
      const ordinal = (duplicateCounts.get(key) ?? 0) + 1;
      duplicateCounts.set(key, ordinal);
      const suffix = ordinal === 1 ? "" : `~${ordinal}`;
      return `${input.path}#${kind}:${qualifiedName}${suffix}`;
    };

    const addReference = (ownerSymbolId: string, candidate: RefCandidate): void => {
      const key = `${ownerSymbolId}|${candidate.kind}|${candidate.targetName}`;
      const ordinal = refCounts.get(key) ?? 0;
      refCounts.set(key, ordinal + 1);
      references.push({
        id: `${ownerSymbolId}#ref:${candidate.kind}:${candidate.targetName}:${ordinal}`,
        path: input.path,
        ownerSymbolId,
        kind: candidate.kind,
        targetName: candidate.targetName,
        targetQualifier: candidate.targetQualifier,
        argumentCount: candidate.argumentCount,
        line: candidate.line,
        column: candidate.column,
      });
    };

    // Pass 1: Read module name, exports, and behaviours first so function
    // declarations know their module qualifier, export flag, and OTP callbacks.
    for (const form of forms) {
      if (form[0]?.kind !== "punct" || form[0].text !== "-") continue;
      const attr = form[1];
      if (attr?.kind !== "atom") continue;
      if (attr.value === "module" && form[2]?.text === "(" && form[3]?.kind === "atom") {
        moduleName = form[3].value;
        const first = form[0];
        const last = form[form.length - 1] ?? first;
        moduleSymbol = {
          id: nextSymbolId("module", moduleName),
          path: input.path,
          name: moduleName,
          qualifiedName: moduleName,
          kind: "module",
          span: spanFromTokens(first, last),
          signature: `-module(${moduleName}).`,
          parentId: fileSymbol.id,
          callArity: null,
          partial: false,
        };
        symbols.push(moduleSymbol);
      } else if (attr.value === "export") {
        for (const item of parseExportList(form)) exportedFunctions.add(item);
      } else if (
        (attr.value === "behaviour" || attr.value === "behavior") &&
        form[2]?.text === "(" &&
        form[3]?.kind === "atom"
      ) {
        behaviours.push(form[3].value);
      }
    }

    const scopeOwnerId = moduleSymbol?.id ?? fileSymbol.id;
    const prefix = moduleName === null ? "" : `${moduleName}.`;
    const isDataTableModule = moduleName !== null &&
      (ERLANG_CONFIG_MODULE.test(moduleName) || ERLANG_CONFIG_PATH.test(input.path));
    const configRows: ConfigRowEntry[] = [];
    const dataFields = new Set<string>();
    let dataTableSymbol: StructuralSymbol | null = null;
    if (isDataTableModule && moduleName !== null) {
      dataTableSymbol = {
        id: nextSymbolId("table", moduleName),
        path: input.path,
        name: moduleName,
        qualifiedName: moduleName,
        kind: "table",
        span: moduleSymbol?.span ?? fileSymbol.span,
        signature: `config table ${moduleName}`,
        parentId: scopeOwnerId,
        callArity: null,
        partial: false,
      };
      symbols.push(dataTableSymbol);
    }

    const callbackBehaviourOf = (name: string, arity: number): string | null => {
      const key = `${name}/${arity}`;
      for (const behaviour of behaviours) {
        if (OTP_CALLBACKS[behaviour]?.has(key)) return behaviour;
      }
      return null;
    };

    // Pass 2: Extract attributes (includes, behaviours, records, types, macros)
    // and function definitions (merging consecutive clauses of the same name/arity).
    let activeFn: {
      name: string;
      arity: number;
      firstToken: Token;
      lastToken: Token;
      paramEndOffset: number;
      bodyTokens: Token[];
      headPatternTokens: Token[];
    } | null = null;

    const flushFunction = (): void => {
      if (activeFn === null) return;
      const fn = activeFn;
      activeFn = null;
      const qualifiedName = `${prefix}${fn.name}`;
      const id = nextSymbolId("function", qualifiedName);
      const isExported = exportedFunctions.has(`${fn.name}/${fn.arity}`);
      const behaviour = callbackBehaviourOf(fn.name, fn.arity);
      const header = compactPrefix(input.source, fn.firstToken.startOffset, fn.paramEndOffset, 220);
      const tags: string[] = [];
      if (isExported) tags.push("export");
      if (behaviour !== null) tags.push(`callback ${behaviour}`);
      const tagPrefix = tags.length > 0 ? `${tags.join(" ")} ` : "";
      const signature = `${tagPrefix}${fn.name}/${fn.arity} ${header}`.slice(0, 320);

      symbols.push({
        id,
        path: input.path,
        name: fn.name,
        qualifiedName,
        kind: "function",
        span: spanFromTokens(fn.firstToken, fn.lastToken),
        signature,
        parentId: scopeOwnerId,
        callArity: { min: fn.arity, max: fn.arity },
        partial: false,
      });

      const protoHandlers = new Set([
        ...DEFAULT_ERLANG_PROTO_HANDLERS,
        ...(input.structural?.protoHandlers ?? []),
      ]);
      for (const ref of extractBodyReferences(fn.headPatternTokens, moduleName, input.structural)) {
        if (ref.kind === "references") {
          addReference(id, ref);
          if (ERLANG_PROTO_RECORD.test(ref.targetName)) {
            addReference(id, {
              kind: "handles_proto",
              targetName: ref.targetName,
              targetQualifier: `proto::${ref.targetName}`,
              argumentCount: null,
              line: ref.line,
              column: ref.column,
            });
          }
        }
      }
      if (protoHandlers.has(fn.name)) {
        // Check numeric/atom/macro protocol IDs matched as first arg of handler clauses
        for (const tok of fn.headPatternTokens) {
          if (tok.kind === "number" && /^\d{3,8}$/.test(tok.value)) {
            addReference(id, {
              kind: "handles_proto",
              targetName: tok.value,
              targetQualifier: `proto::${tok.value}`,
              argumentCount: null,
              line: tok.startLine,
              column: tok.startColumn,
            });
          }
        }
      }
      for (const ref of extractBodyReferences(fn.bodyTokens, moduleName, input.structural)) {
        addReference(id, ref);
      }
    };

    for (const form of forms) {
      if (form.length === 0) continue;

      if (form[0]?.kind === "punct" && form[0].text === "-") {
        flushFunction();
        const attr = form[1];
        if (attr?.kind !== "atom") continue;
        const first = form[0];
        const last = form[form.length - 1] ?? first;

        if (
          (attr.value === "include" || attr.value === "include_lib") &&
          form[2]?.text === "(" &&
          form[3]?.kind === "string"
        ) {
          addReference(scopeOwnerId, {
            kind: "import",
            targetName: form[3].value,
            targetQualifier: null,
            argumentCount: null,
            line: form[3].startLine,
            column: form[3].startColumn,
          });
          continue;
        }

        if (
          (attr.value === "behaviour" || attr.value === "behavior") &&
          form[2]?.text === "(" &&
          form[3]?.kind === "atom"
        ) {
          addReference(scopeOwnerId, {
            kind: "implements",
            targetName: form[3].value,
            targetQualifier: form[3].value,
            argumentCount: null,
            line: form[3].startLine,
            column: form[3].startColumn,
          });
          continue;
        }

        if (attr.value === "record" && form[2]?.text === "(" && form[3]?.kind === "atom") {
          const recName = form[3].value;
          const recQualified = `${prefix}${recName}`;
          const recId = nextSymbolId("record", recQualified);
          symbols.push({
            id: recId,
            path: input.path,
            name: recName,
            qualifiedName: recQualified,
            kind: "record",
            span: spanFromTokens(first, last),
            signature: compactPrefix(input.source, first.startOffset, last.endOffset, 320),
            parentId: scopeOwnerId,
            callArity: null,
            partial: false,
          });
          const braceOpen = form.findIndex((tok) => tok.kind === "punct" && tok.text === "{");
          const braceClose = braceOpen >= 0 ? findMatching(form, braceOpen, "{", "}") : -1;
          if (braceOpen >= 0 && braceClose > braceOpen) {
            for (const field of parseRecordFields(form, braceOpen, braceClose)) {
              const fieldQualified = `${recQualified}.${field.name}`;
              symbols.push({
                id: nextSymbolId("field", fieldQualified),
                path: input.path,
                name: field.name,
                qualifiedName: fieldQualified,
                kind: "field",
                span: spanFromTokens(field.token, field.endToken),
                signature: compactPrefix(
                  input.source,
                  field.token.startOffset,
                  field.endToken.endOffset,
                  200,
                ),
                parentId: recId,
                callArity: null,
                partial: false,
              });
            }
          }
          continue;
        }

        if (
          (attr.value === "type" || attr.value === "opaque" || attr.value === "callback") &&
          form[2]?.kind === "atom"
        ) {
          const typeName = form[2].value;
          const typeQualified = `${prefix}${typeName}`;
          symbols.push({
            id: nextSymbolId("type", typeQualified),
            path: input.path,
            name: typeName,
            qualifiedName: typeQualified,
            kind: "type",
            span: spanFromTokens(first, last),
            signature: compactPrefix(input.source, first.startOffset, last.endOffset, 320),
            parentId: scopeOwnerId,
            callArity: null,
            partial: false,
          });
          continue;
        }

        if (attr.value === "define" && form[2]?.text === "(") {
          const macroTok = form[3];
          if (macroTok !== undefined && (macroTok.kind === "var" || macroTok.kind === "atom")) {
            const macroName = macroTok.value;
            const macroQualified = `${prefix}${macroName}`;
            let macroArity: number | null = null;
            let bodyStart = 4;
            if (form[4]?.kind === "punct" && form[4].text === "(") {
              const paramClose = findMatching(form, 4, "(", ")");
              if (paramClose > 0) {
                macroArity = countArguments(form, 4, paramClose);
                bodyStart = paramClose + 1;
              }
            }
            const commaIndex = form.findIndex(
              (tok, idx) => idx >= bodyStart && tok.kind === "punct" && tok.text === ",",
            );
            const macroKind = macroArity === null ? "variable" : "function";
            const macroId = nextSymbolId(macroKind, macroQualified);
            symbols.push({
              id: macroId,
              path: input.path,
              name: macroName,
              qualifiedName: macroQualified,
              kind: macroKind,
              span: spanFromTokens(first, last),
              signature: compactPrefix(input.source, first.startOffset, last.endOffset, 320),
              parentId: scopeOwnerId,
              callArity: macroArity === null ? null : { min: macroArity, max: macroArity },
              partial: false,
            });
            if (commaIndex >= 0) {
              const bodyTokens = form.slice(commaIndex + 1, form.length - 1);
              for (const ref of extractBodyReferences(bodyTokens, moduleName)) {
                addReference(macroId, ref);
              }
            }
          }
        }
        continue;
      }

      const fnForm = parseFunctionForm(form);
      if (fnForm === null) {
        flushFunction();
        continue;
      }
      if (moduleName !== null && isErlangDataLookupFn(fnForm.name)) {
        const extracted = extractErlangDataRows(form, moduleName, isDataTableModule);
        if (extracted.rows.length > 0 && (isDataTableModule || extracted.rows.length >= 2)) {
          for (const row of extracted.rows) configRows.push(row);
          for (const field of extracted.fields) dataFields.add(field);
          if (dataTableSymbol === null) {
            dataTableSymbol = {
              id: nextSymbolId("table", moduleName),
              path: input.path,
              name: moduleName,
              qualifiedName: moduleName,
              kind: "table",
              span: moduleSymbol?.span ?? fileSymbol.span,
              signature: `config table ${moduleName}`,
              parentId: scopeOwnerId,
              callArity: null,
              partial: false,
            };
            symbols.push(dataTableSymbol);
          }
        }
      }
      if (activeFn !== null && activeFn.name === fnForm.name && activeFn.arity === fnForm.arity) {
        activeFn.lastToken = fnForm.lastToken;
        for (const token of fnForm.bodyTokens) activeFn.bodyTokens.push(token);
        for (const token of fnForm.headPatternTokens) activeFn.headPatternTokens.push(token);
      } else {
        flushFunction();
        activeFn = {
          name: fnForm.name,
          arity: fnForm.arity,
          firstToken: fnForm.firstToken,
          lastToken: fnForm.lastToken,
          paramEndOffset: fnForm.paramEndOffset,
          bodyTokens: fnForm.bodyTokens.slice(),
          headPatternTokens: fnForm.headPatternTokens.slice(),
        };
      }
    }

    flushFunction();

    if (dataTableSymbol !== null && dataFields.size > 0) {
      dataTableSymbol.signature = `config table ${moduleName} (${dataFields.size} fields, ${configRows.length} rows)`;
      const seenFks = new Set<string>();
      for (const fieldName of dataFields) {
        symbols.push({
          id: nextSymbolId("field", `${moduleName}.${fieldName}`),
          path: input.path,
          name: fieldName,
          qualifiedName: `${moduleName}.${fieldName}`,
          kind: "field",
          span: dataTableSymbol.span,
          signature: `${moduleName}.${fieldName}`,
          parentId: dataTableSymbol.id,
          callArity: null,
          partial: false,
        });
        const fkMatch = /^([a-z][a-z0-9_]{1,40})_ids?$/i.exec(fieldName);
        const stem = fkMatch?.[1];
        if (
          stem !== undefined &&
          !ERLANG_GENERIC_ID_STEMS.has(stem.toLowerCase()) &&
          !seenFks.has(stem)
        ) {
          seenFks.add(stem);
          addReference(dataTableSymbol.id, {
            kind: "references",
            targetName: stem,
            targetQualifier: `config::${stem}`,
            argumentCount: null,
            line: dataTableSymbol.span.startLine,
            column: 1,
          });
        }
      }
    }

    return {
      path: input.path,
      hash: input.hash,
      sourceSize: input.size ?? Buffer.byteLength(input.source, "utf8"),
      sourceMtimeMs: input.mtimeMs ?? 0,
      language: this.id,
      extractorVersion: this.version,
      symbols,
      references,
      diagnostics,
      ...(configRows.length > 0 ? { configRows } : {}),
    };
  }
}
