import { basename } from "node:path";
import { parse, type Range, type SgNode } from "@ast-grep/napi";
import type {
  FileContribution,
  SourceSpan,
  StructuralCallArity,
  StructuralDiagnostic,
  StructuralReference,
  StructuralReferenceKind,
  StructuralSymbol,
  StructuralSymbolKind,
} from "../../domain/structural.js";
import type { LanguageAdapter, LanguageExtractionInput } from "../../ports/language-adapter.js";
import { ensureAstGrepLanguages } from "../ast-grep-runtime.js";
import { compactPrefix } from "../compact-text.js";
import { withReadablePointers, withWholeSections } from "./readable-source.js";

const VERSION = "ast-grep-napi-0.45.1-csharp-0.0.6-v8";
const EXTENSIONS = new Set([".cs"]);

/** A syntax node with the range read once; every range read crosses into native code. */
interface LocatedNode {
  node: SgNode;
  range: Range;
}

interface DeclarationCandidate {
  node: SgNode;
  range: Range;
  signatureNode: SgNode;
  signatureRange: Range;
  name: string;
  kind: StructuralSymbolKind;
  /** The type a field, property, or event is declared with, when it names one. */
  valueType: string | null;
  opensScope: boolean;
  /** A statement that was read as a declaration; see `isMisread`. */
  misread: boolean;
  startOffset: number;
  endOffset: number;
}

interface ScopeRecord {
  startOffset: number;
  endOffset: number;
  names: string[];
  symbol: StructuralSymbol;
}

interface ReferenceCandidate {
  node: SgNode;
  range: Range;
  kind: "invocation" | "construction" | "using" | "base";
  baseIndex?: number;
}

const DECLARATIONS: ReadonlyArray<{
  astKind: string;
  symbolKind: StructuralSymbolKind;
  opensScope: boolean;
  fixedName?: string;
}> = [
  { astKind: "namespace_declaration", symbolKind: "module", opensScope: true },
  { astKind: "file_scoped_namespace_declaration", symbolKind: "module", opensScope: true },
  { astKind: "class_declaration", symbolKind: "class", opensScope: true },
  { astKind: "interface_declaration", symbolKind: "interface", opensScope: true },
  { astKind: "struct_declaration", symbolKind: "struct", opensScope: true },
  { astKind: "record_declaration", symbolKind: "record", opensScope: true },
  { astKind: "enum_declaration", symbolKind: "enum", opensScope: true },
  { astKind: "delegate_declaration", symbolKind: "delegate", opensScope: false },
  { astKind: "method_declaration", symbolKind: "method", opensScope: true },
  { astKind: "local_function_statement", symbolKind: "function", opensScope: true },
  { astKind: "constructor_declaration", symbolKind: "constructor", opensScope: true, fixedName: "constructor" },
  { astKind: "destructor_declaration", symbolKind: "destructor", opensScope: true, fixedName: "destructor" },
  { astKind: "property_declaration", symbolKind: "property", opensScope: true },
  { astKind: "event_declaration", symbolKind: "event", opensScope: true },
  { astKind: "indexer_declaration", symbolKind: "property", opensScope: true, fixedName: "this[]" },
];

const OPERATOR_KIND = "operator_declaration";
const CONVERSION_OPERATOR_KIND = "conversion_operator_declaration";
const FIELD_KINDS = [
  ["field_declaration", "field"],
  ["event_field_declaration", "event"],
] as const;
const INVOCATION_KIND = "invocation_expression";
const CONSTRUCTION_KIND = "object_creation_expression";
const USING_KIND = "using_directive";
const BASE_LIST_KIND = "base_list";
const ERROR_KIND = "ERROR";
const PROPERTY_KIND = "property_declaration";
const EVENT_KIND = "event_declaration";
const DELEGATE_KIND = "delegate_declaration";
const VARIABLE_DECLARATION_KIND = "variable_declaration";
const PARAMETER_KIND = "parameter";
const IMPLICIT_PARAMETER_KIND = "implicit_parameter";
const FOREACH_KIND = "foreach_statement";
const CONSTRAINTS_KIND = "type_parameter_constraints_clause";
// A name declared together with its type inside an expression or a clause.
// The type may be left out, as in `is { } value` and `from value in values`.
const NAMED_TYPE_KINDS = [
  "declaration_pattern",
  "declaration_expression",
  "catch_declaration",
  "recursive_pattern",
  "from_clause",
];
// A name a query declares without a type; it is the first name of the clause.
const QUERY_NAME_KINDS = ["let_clause", "join_clause", "join_into_clause"];
// `var (first, second) = ...`: every name in it is declared without a type.
const TUPLE_PATTERN_KIND = "tuple_pattern";
const IMPLICIT_TYPE_KIND = "implicit_type";

// Every kind the extractor needs, matched in one walk of the tree. Matching
// each kind with its own walk dominated extraction time on large files.
const COLLECTED_KINDS = [
  ...DECLARATIONS.map((declaration) => declaration.astKind),
  OPERATOR_KIND,
  CONVERSION_OPERATOR_KIND,
  ...FIELD_KINDS.map(([astKind]) => astKind),
  INVOCATION_KIND,
  CONSTRUCTION_KIND,
  USING_KIND,
  BASE_LIST_KIND,
  ERROR_KIND,
  VARIABLE_DECLARATION_KIND,
  PARAMETER_KIND,
  IMPLICIT_PARAMETER_KIND,
  FOREACH_KIND,
  CONSTRAINTS_KIND,
  ...NAMED_TYPE_KINDS,
  ...QUERY_NAME_KINDS,
  TUPLE_PATTERN_KIND,
];
const COLLECT_RULE = { rule: { any: COLLECTED_KINDS.map((kind) => ({ kind })) } };

type NodesByKind = ReadonlyMap<string, LocatedNode[]>;

/** Nodes of every collected kind, in document order within each kind. */
function collectNodes(root: SgNode): NodesByKind {
  const byKind = new Map<string, LocatedNode[]>();
  for (const node of root.findAll(COLLECT_RULE)) {
    const kind = String(node.kind());
    const located = { node, range: node.range() };
    const nodes = byKind.get(kind);
    if (nodes === undefined) byKind.set(kind, [located]);
    else nodes.push(located);
  }
  return byKind;
}

function nodesOf(byKind: NodesByKind, kind: string): readonly LocatedNode[] {
  return byKind.get(kind) ?? [];
}

function nodesOfKind(root: SgNode, kind: string): SgNode[] {
  return root.findAll({ rule: { kind } });
}

function safeField(node: SgNode, name: string): SgNode | null {
  try {
    return node.field(name);
  } catch {
    return null;
  }
}

// A name is one of these words only behind an `@`.
const RESERVED_WORDS = new Set((
  "abstract as base bool break byte case catch char checked class const continue decimal default " +
  "delegate do double else enum event explicit extern false finally fixed float for foreach goto if " +
  "implicit in int interface internal is lock long namespace new null object operator out override " +
  "params private protected public readonly ref return sbyte sealed short sizeof stackalloc static " +
  "string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual " +
  "void volatile while"
).split(" "));

/** The name of a declaration as it is written, with the `@` of `@event`. */
function writtenName(node: SgNode): string | null {
  return safeField(node, "name")?.text().trim() || null;
}

function withoutAt(name: string): string {
  return name.replace(/^@/, "");
}

/**
 * Whether what is written as the name of a declaration shows that it is a
 * statement in truth. Where the grammar cannot place a statement it takes one
 * for a declaration, `else if (ready) { … }` for a function `if` that returns
 * an `else`.
 */
function isMisread(written: string | null): boolean {
  return written !== null && RESERVED_WORDS.has(written);
}

interface SyntaxTree {
  root: SgNode;
  byKind: NodesByKind;
}

function parseTree(source: string): SyntaxTree {
  const root = parse("csharp", source).root();
  return { root, byKind: collectNodes(root) };
}

function problemsIn({ byKind }: SyntaxTree): number {
  const misread = ["method_declaration", "local_function_statement", "constructor_declaration"]
    .flatMap((kind) => nodesOf(byKind, kind))
    .filter(({ node }) => isMisread(writtenName(node)));
  return nodesOf(byKind, ERROR_KIND).length + misread.length;
}

/**
 * The tree of a file, with every node at its position in the file. Where parts
 * were not understood, the file is read once more without the `#if` sections
 * that may be the reason, and the better reading counts.
 */
function readTree(source: string): SyntaxTree {
  const readable = withReadablePointers(source);
  const tree = parseTree(readable);
  if (!/^[ \t]*#[ \t]*if\b/m.test(readable)) return tree;
  const problems = problemsIn(tree);
  if (problems === 0) return tree;
  const whole = withWholeSections(readable);
  if (whole === readable) return tree;
  const second = parseTree(whole);
  return problemsIn(second) < problems ? second : tree;
}

const SIGNATURE_LIMIT = 320;

// The signature is the declaration text up to and including its first "{" or
// "=>", whitespace-collapsed and cut to 320 characters. Only that prefix of the
// source is read; a class body can be thousands of lines.
function signatureOf(source: string, range: Range): string {
  const prefix = compactPrefix(source, range.start.index, range.end.index, SIGNATURE_LIMIT + 2);
  const bodyStart = prefix.search(/=>|\{/);
  if (bodyStart < 0 || bodyStart >= SIGNATURE_LIMIT) return prefix.slice(0, SIGNATURE_LIMIT);
  return prefix
    .slice(0, bodyStart + (prefix.startsWith("=>", bodyStart) ? 2 : 1))
    .slice(0, SIGNATURE_LIMIT);
}

function spanOf(range: Range): SourceSpan {
  return {
    startLine: range.start.line + 1,
    startColumn: range.start.column + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.column + 1,
  };
}

function listItemCount(children: readonly SgNode[]): number {
  if (!children.some((child) => child.isNamed())) return 0;
  return children.filter((child) => child.kind() === ",").length + 1;
}

function callArityOf(node: SgNode): StructuralCallArity | null {
  const parameters = safeField(node, "parameters");
  if (parameters === null) return null;
  const children = parameters.children();
  const total = listItemCount(children);
  const optional = children.filter(
    (child) => child.kind() === "parameter" &&
      child.children().some((part) => part.kind() === "="),
  ).length;
  const variadic = children.some((child) => child.kind() === "params");
  return {
    min: Math.max(0, total - optional - (variadic ? 1 : 0)),
    max: variadic ? null : total,
  };
}

function argumentCountOf(node: SgNode): number | null {
  const argumentsNode = safeField(node, "arguments");
  return argumentsNode === null ? null : listItemCount(argumentsNode.children());
}

function isPartialDeclaration(node: SgNode): boolean {
  return node.children().some(
    (child) => child.kind() === "modifier" && child.text().trim() === "partial",
  );
}

function nameField(node: SgNode): string | null {
  const written = writtenName(node);
  return written === null ? null : withoutAt(written);
}

function operatorName(node: SgNode): string {
  const operator = safeField(node, "operator")?.text().trim() ?? "unknown";
  return `operator ${operator}`;
}

function conversionOperatorName(node: SgNode): string {
  const mode = /\bimplicit\b/.test(node.text()) ? "implicit" : "explicit";
  const target = safeField(node, "type")?.text().trim() ?? "unknown";
  return `${mode} operator ${target}`;
}

function collectDeclarations(byKind: NodesByKind): DeclarationCandidate[] {
  const candidates: DeclarationCandidate[] = [];
  for (const declaration of DECLARATIONS) {
    for (const { node, range } of nodesOf(byKind, declaration.astKind)) {
      const written = writtenName(node);
      const name = declaration.fixedName ?? (written === null ? null : withoutAt(written));
      if (name === null) continue;
      candidates.push({
        node,
        range,
        signatureNode: node,
        signatureRange: range,
        name,
        kind: declaration.symbolKind,
        valueType: declaration.astKind === PROPERTY_KIND || declaration.astKind === EVENT_KIND
          ? declaredTypeName(safeField(node, "type"))
          : null,
        opensScope: declaration.opensScope,
        misread: isMisread(written),
        startOffset: range.start.index,
        endOffset: range.end.index,
      });
    }
  }

  for (const { node, range } of nodesOf(byKind, OPERATOR_KIND)) {
    candidates.push({
      node,
      range,
      signatureNode: node,
      signatureRange: range,
      name: operatorName(node),
      kind: "operator",
      valueType: null,
      opensScope: true,
      misread: false,
      startOffset: range.start.index,
      endOffset: range.end.index,
    });
  }
  for (const { node, range } of nodesOf(byKind, CONVERSION_OPERATOR_KIND)) {
    candidates.push({
      node,
      range,
      signatureNode: node,
      signatureRange: range,
      name: conversionOperatorName(node),
      kind: "operator",
      valueType: null,
      opensScope: true,
      misread: false,
      startOffset: range.start.index,
      endOffset: range.end.index,
    });
  }

  for (const [astKind, symbolKind] of FIELD_KINDS) {
    const declarations = nodesOf(byKind, astKind);
    for (let index = 0; index < declarations.length; index += 1) {
      const declaration = declarations[index];
      if (declaration === undefined) continue;
      const variables = declaration.node.children().find(
        (child) => child.kind() === VARIABLE_DECLARATION_KIND,
      );
      const valueType = declaredTypeName(variables === undefined ? null : safeField(variables, "type"));
      for (const variable of nodesOfKind(declaration.node, "variable_declarator")) {
        const range = variable.range();
        // A declarator belongs to its nearest enclosing declaration of this
        // kind. Declarations are in document order, so a nearer one would be a
        // later entry that starts before the declarator and still contains it.
        let nested = false;
        for (let next = index + 1; next < declarations.length; next += 1) {
          const inner = declarations[next];
          if (inner === undefined || inner.range.start.index > range.start.index) break;
          if (inner.range.end.index >= range.end.index) {
            nested = true;
            break;
          }
        }
        if (nested) continue;
        const written = writtenName(variable);
        if (written === null) continue;
        candidates.push({
          node: variable,
          range,
          signatureNode: declaration.node,
          signatureRange: declaration.range,
          name: withoutAt(written),
          kind: symbolKind,
          valueType,
          opensScope: true,
          misread: isMisread(written),
          startOffset: range.start.index,
          endOffset: range.end.index,
        });
      }
    }
  }

  return candidates.sort(
    (left, right) => left.startOffset - right.startOffset || right.endOffset - left.endOffset,
  );
}

function buildSymbols(
  path: string,
  source: string,
  fileSymbol: StructuralSymbol,
  candidates: DeclarationCandidate[],
): { symbols: StructuralSymbol[]; scopes: ScopeRecord[] } {
  const symbols: StructuralSymbol[] = [fileSymbol];
  const scopes: ScopeRecord[] = [];
  const active: ScopeRecord[] = [];
  const duplicateCounts = new Map<string, number>();

  for (const candidate of candidates) {
    while (
      active.length > 0 &&
      !(
        (active.at(-1)?.startOffset ?? 0) <= candidate.startOffset &&
        (active.at(-1)?.endOffset ?? 0) >= candidate.endOffset
      )
    ) {
      active.pop();
    }
    const parent = active.at(-1);
    if (candidate.misread) {
      // What the statement holds belongs to the declaration around it. It is a
      // scope of its own for the names it declares.
      if (parent !== undefined) {
        const { startOffset, endOffset } = candidate;
        const scope = { startOffset, endOffset, names: parent.names, symbol: parent.symbol };
        scopes.push(scope);
        active.push(scope);
      }
      continue;
    }
    const names = [...(parent?.names ?? []), candidate.name];
    const qualifiedName = names.join(".");
    const duplicateKey = `${candidate.kind}:${qualifiedName}`;
    const ordinal = (duplicateCounts.get(duplicateKey) ?? 0) + 1;
    duplicateCounts.set(duplicateKey, ordinal);
    const suffix = ordinal === 1 ? "" : `~${ordinal}`;
    const symbol: StructuralSymbol = {
      id: `${path}#${candidate.kind}:${qualifiedName}${suffix}`,
      path,
      name: candidate.name,
      qualifiedName,
      kind: candidate.kind,
      span: spanOf(candidate.range),
      signature: signatureOf(source, candidate.signatureRange),
      parentId: parent?.symbol.id ?? fileSymbol.id,
      callArity: callArityOf(candidate.signatureNode),
      partial: isPartialDeclaration(candidate.signatureNode),
      ...(candidate.valueType === null ? {} : { valueType: candidate.valueType }),
    };
    symbols.push(symbol);
    if (candidate.opensScope) {
      const scope = {
        startOffset: candidate.startOffset,
        endOffset: candidate.endOffset,
        names,
        symbol,
      };
      scopes.push(scope);
      active.push(scope);
    }
  }
  return { symbols, scopes };
}

function stripGenericArguments(value: string): string {
  let current = value;
  let previous = "";
  while (current !== previous) {
    previous = current;
    current = current.replace(/<[^<>]*>/g, "");
  }
  return current;
}

function normalizedQualifier(value: string): string {
  return stripGenericArguments(value)
    .replace(/\?\./g, ".")
    .replace(/::/g, ".")
    .replace(/\s+/g, "")
    .replace(/^global\./, "")
    .replace(/^@/, "");
}

function simpleNameFromText(value: string): string | null {
  const normalized = normalizedQualifier(value)
    .replace(/\[.*\]$/, "")
    .replace(/\?$/, "");
  const match = normalized.match(/@?([\p{L}_][\p{L}\p{N}_]*)$/u);
  return match?.[1] ?? null;
}

/** The value a call is made on, when it is a name whose declaration can be looked up. */
interface Receiver {
  name: string;
  /** Written as `this.name`: a member of the enclosing type, never a local. */
  member: boolean;
  /** The members between the name and the method: `first` and `second` in `name.first.second.Run()`. */
  links: string[];
}

interface InvocationTarget {
  name: string;
  qualifier: string | null;
  receiver: Receiver | null;
}

function plainName(node: SgNode | null | undefined): string | null {
  return node?.kind() === "identifier" ? node.text().replace(/^@/, "") : null;
}

/**
 * Reads a receiver that is a name, or a name followed by members: `name`,
 * `this.name`, `name.first.second`, `name?.first`. A call, an index, or a cast
 * anywhere in it leaves the receiver unknown.
 */
function receiverOf(expression: SgNode | null): Receiver | null {
  const links: string[] = [];
  let current = expression;
  while (current !== null) {
    const kind = current.kind();
    if (kind === "identifier") {
      return { name: current.text().replace(/^@/, ""), member: false, links: links.reverse() };
    }
    let name: string | null;
    let inner: SgNode | null;
    if (kind === "member_access_expression") {
      name = plainName(safeField(current, "name"));
      inner = safeField(current, "expression");
    } else if (kind === "conditional_access_expression") {
      // `value?.member`: the member is the binding after the condition.
      const binding = current.children().find(
        (child) => child.kind() === "member_binding_expression",
      );
      name = binding === undefined ? null : plainName(safeField(binding, "name"));
      inner = safeField(current, "condition");
    } else {
      return null;
    }
    if (name === null || inner === null) return null;
    if (inner.kind() === "this") return { name, member: true, links: links.reverse() };
    links.push(name);
    current = inner;
  }
  return null;
}

function invocationTarget(node: SgNode): InvocationTarget | null {
  const functionNode = safeField(node, "function");
  if (functionNode === null) return null;
  const kind = functionNode.kind();
  if (kind === "identifier" || kind === "generic_name") {
    // `if (…)` where the grammar expected an expression.
    if (RESERVED_WORDS.has(functionNode.text())) return null;
    const name = simpleNameFromText(functionNode.text());
    return name === null ? null : { name, qualifier: null, receiver: null };
  }
  if (kind === "member_access_expression" || kind === "member_binding_expression") {
    const nameNode = safeField(functionNode, "name");
    const name = simpleNameFromText(nameNode?.text() ?? functionNode.text());
    if (name === null) return null;
    return {
      name,
      qualifier: normalizedQualifier(functionNode.text()),
      receiver: kind === "member_access_expression"
        ? receiverOf(safeField(functionNode, "expression"))
        : null,
    };
  }
  if (kind === "conditional_access_expression") {
    // `value?.Method()`: the method is the binding after the condition.
    const condition = safeField(functionNode, "condition");
    const binding = functionNode.children().find(
      (child) => child.kind() === "member_binding_expression",
    );
    const nameNode = binding === undefined ? null : safeField(binding, "name");
    const name = nameNode === null ? null : simpleNameFromText(nameNode.text());
    if (name === null) return null;
    return {
      name,
      qualifier: normalizedQualifier(functionNode.text()),
      receiver: receiverOf(condition),
    };
  }
  return null;
}

/**
 * The declared type of each name, by the scope that declares it. Null stands
 * for a name whose type cannot be told from its declaration; a lookup stops
 * there instead of taking an outer declaration of the same name.
 */
type DeclaredTypes = Map<string, string | null>;

/** The scope for names declared outside every declaration, as in top-level statements. */
const FILE_SCOPE = "file";

const TYPE_NAME = /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*$/u;

/**
 * The name a call on a value of this type is qualified with, or null when the
 * type names no declaration of the repository: `var`, a predefined type, an
 * array, or a tuple.
 */
function declaredTypeName(type: SgNode | null): string | null {
  if (type === null) return null;
  const kind = String(type.kind());
  if (kind === "nullable_type" || kind === "pointer_type" || kind === "ref_type" || kind === "scoped_type") {
    return declaredTypeName(safeField(type, "type"));
  }
  if (
    kind === "implicit_type" ||
    kind === "predefined_type" ||
    kind === "array_type" ||
    kind === "tuple_type" ||
    kind === "function_pointer_type"
  ) {
    return null;
  }
  const name = normalizedQualifier(type.text());
  return TYPE_NAME.test(name) ? name : null;
}

/** What the names of a file that stand for a type mean: `Items` in `using Items = Game.Tables.Items;`. */
type Aliases = ReadonlyMap<string, string>;

function collectAliases(byKind: NodesByKind): Aliases {
  const aliases = new Map<string, string>();
  for (const { node } of nodesOf(byKind, USING_KIND)) {
    const name = nameField(node);
    const type = normalizedQualifier(usingTarget(node) ?? "");
    if (name !== null && TYPE_NAME.test(type)) aliases.set(name, type);
  }
  return aliases;
}

/** The name of a type, or of a member behind it, with the type itself for an alias of it. */
function withoutAlias<T extends string | null>(name: T, aliases: Aliases): T | string {
  if (name === null || aliases.size === 0) return name;
  const [head = "", ...members] = name.split(".");
  const type = aliases.get(head);
  return type === undefined ? name : [type, ...members].join(".");
}

/** The type that `var name = ...` takes from a construction or a cast, or null. */
function initializerTypeName(declarator: SgNode): string | null {
  const value = declarator.children().filter((child) => child.isNamed()).at(-1);
  if (value === undefined) return null;
  const kind = value.kind();
  if (kind === "object_creation_expression" || kind === "cast_expression") {
    return declaredTypeName(safeField(value, "type"));
  }
  if (kind === "as_expression") return declaredTypeName(safeField(value, "right"));
  return null;
}

/** The scopes that contain a range, kept current while ranges are visited in document order. */
interface ScopeSweep {
  nextScope: number;
  active: ScopeRecord[];
}

function scopesAround(
  scopes: readonly ScopeRecord[],
  state: ScopeSweep,
  start: number,
  end: number,
): readonly ScopeRecord[] {
  while (
    state.nextScope < scopes.length &&
    (scopes[state.nextScope]?.startOffset ?? Number.POSITIVE_INFINITY) <= start
  ) {
    const scope = scopes[state.nextScope];
    if (scope !== undefined) state.active.push(scope);
    state.nextScope += 1;
  }
  state.active = state.active.filter((scope) => scope.endOffset >= end);
  return state.active;
}

/** Whether `left` is nested more deeply than `right`: a later start, then an earlier end. */
function innerThan(left: ScopeRecord, right: ScopeRecord): boolean {
  return left.startOffset > right.startOffset ||
    (left.startOffset === right.startOffset && left.endOffset < right.endOffset);
}

const TYPE_SCOPE_KINDS = new Set<StructuralSymbolKind>(["class", "struct", "record", "interface"]);
// A parameter directly inside one of these belongs to a delegate or to nothing
// that has a body; its name is not in scope anywhere.
const NO_PARAMETER_SCOPE_KINDS = new Set<StructuralSymbolKind>(["module", "enum", "interface"]);

interface TypedName {
  start: number;
  end: number;
  name: string;
  type: string | null;
  /** Declare in the scope around the declaration's own scope, as for a property. */
  outer: boolean;
  parameter: boolean;
}

/**
 * The one type each generic parameter is constrained to: `where T : IShape`
 * lets a call on a `T` be qualified with `IShape`. A parameter constrained to
 * several types is left out; which of them declares the method is not known.
 */
function collectConstraints(byKind: NodesByKind): TypedName[] {
  const constraints: TypedName[] = [];
  for (const clause of nodesOf(byKind, CONSTRAINTS_KIND)) {
    const named = clause.node.children().filter((child) => child.isNamed());
    const parameter = named[0];
    if (parameter === undefined || parameter.kind() !== "identifier") continue;
    const types = named
      .filter((child) => child.kind() === "type_parameter_constraint")
      .map((child) => safeField(child, "type"))
      .filter((type): type is SgNode => type !== null);
    if (types.length !== 1) continue;
    constraints.push({
      start: clause.range.start.index,
      end: clause.range.end.index,
      name: parameter.text().replace(/^@/, ""),
      type: declaredTypeName(types[0] ?? null),
      outer: false,
      parameter: false,
    });
  }
  return constraints;
}

/**
 * Whether a tuple pattern stands after `var`, as in `var (first, second) = ...`
 * and `foreach (var (key, value) in ...)`. The grammar reads an assignment to
 * the result of a call, `Find(first, second) = value`, as a pattern too; that
 * one declares nothing.
 */
function declaresWithVar(pattern: SgNode): boolean {
  let holder = pattern.parent();
  while (holder !== null && holder.kind() === TUPLE_PATTERN_KIND) holder = holder.parent();
  if (holder?.kind() === "variable_declarator") holder = holder.parent();
  return holder !== null && safeField(holder, "type")?.kind() === IMPLICIT_TYPE_KIND;
}

/**
 * Reads the type each name is declared with: fields, properties, parameters,
 * locals, loop variables, and names declared in patterns, `out` arguments, and
 * `catch` clauses. Only what one file says is used; a type declared in another
 * file is found later, by name, when the reference is resolved.
 */
function collectTypedNames(byKind: NodesByKind): TypedName[] {
  const names: TypedName[] = [];
  const add = (range: Range, name: string | null, type: string | null, outer = false, parameter = false): void => {
    if (name === null || name === "_") return;
    names.push({ start: range.start.index, end: range.end.index, name, type, outer, parameter });
  };
  const declarators = (declaration: SgNode): SgNode[] =>
    declaration.children().filter((child) => child.kind() === "variable_declarator");

  // A field is declared in the type around it, not in its own scope.
  const fieldDeclarations = new Set<number>();
  for (const [astKind] of FIELD_KINDS) {
    for (const field of nodesOf(byKind, astKind)) {
      const declaration = field.node.children().find(
        (child) => child.kind() === VARIABLE_DECLARATION_KIND,
      );
      if (declaration === undefined) continue;
      fieldDeclarations.add(declaration.range().start.index);
      const type = declaredTypeName(safeField(declaration, "type"));
      for (const declarator of declarators(declaration)) add(field.range, nameField(declarator), type);
    }
  }
  for (const property of nodesOf(byKind, PROPERTY_KIND)) {
    add(property.range, nameField(property.node), declaredTypeName(safeField(property.node, "type")), true);
  }
  for (const declaration of nodesOf(byKind, VARIABLE_DECLARATION_KIND)) {
    if (fieldDeclarations.has(declaration.range.start.index)) continue;
    const typeNode = safeField(declaration.node, "type");
    const type = declaredTypeName(typeNode);
    const implicit = typeNode?.kind() === "implicit_type";
    for (const declarator of declarators(declaration.node)) {
      add(declaration.range, nameField(declarator), type ?? (implicit ? initializerTypeName(declarator) : null));
    }
  }
  const delegates = nodesOf(byKind, DELEGATE_KIND);
  let delegate = 0;
  for (const parameter of nodesOf(byKind, PARAMETER_KIND)) {
    const start = parameter.range.start.index;
    while (delegate < delegates.length && (delegates[delegate]?.range.end.index ?? 0) < start) delegate += 1;
    if ((delegates[delegate]?.range.start.index ?? Number.POSITIVE_INFINITY) <= start) continue;
    add(parameter.range, nameField(parameter.node), declaredTypeName(safeField(parameter.node, "type")), false, true);
  }
  // `value => ...`: a name without a type, which hides any other of that name.
  for (const parameter of nodesOf(byKind, IMPLICIT_PARAMETER_KIND)) {
    add(parameter.range, parameter.node.text().trim().replace(/^@/, ""), null);
  }
  for (const loop of nodesOf(byKind, FOREACH_KIND)) {
    const variable = safeField(loop.node, "left");
    if (variable?.kind() !== "identifier") continue;
    add(loop.range, variable.text().replace(/^@/, ""), declaredTypeName(safeField(loop.node, "type")));
  }
  for (const kind of NAMED_TYPE_KINDS) {
    for (const declaration of nodesOf(byKind, kind)) {
      const variable = safeField(declaration.node, "name");
      if (variable?.kind() !== "identifier") continue;
      add(declaration.range, variable.text().replace(/^@/, ""), declaredTypeName(safeField(declaration.node, "type")));
    }
  }
  for (const kind of QUERY_NAME_KINDS) {
    for (const clause of nodesOf(byKind, kind)) {
      add(clause.range, plainName(clause.node.children().find((child) => child.isNamed())), null);
    }
  }
  for (const pattern of nodesOf(byKind, TUPLE_PATTERN_KIND)) {
    if (!declaresWithVar(pattern.node)) continue;
    for (const child of pattern.node.children()) add(pattern.range, plainName(child), null);
  }
  return names.sort((left, right) => left.start - right.start || right.end - left.end);
}

function declaredTypesByScope(
  scopes: readonly ScopeRecord[],
  names: readonly TypedName[],
): Map<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes> {
  const byScope = new Map<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>();
  const state: ScopeSweep = { nextScope: 0, active: [] };
  for (const declared of names) {
    let scope: ScopeRecord | undefined;
    for (const candidate of scopesAround(scopes, state, declared.start, declared.end)) {
      if (
        declared.outer &&
        candidate.startOffset === declared.start &&
        candidate.endOffset === declared.end
      ) {
        continue;
      }
      if (scope === undefined || innerThan(candidate, scope)) scope = candidate;
    }
    if (declared.parameter && (scope === undefined || NO_PARAMETER_SCOPE_KINDS.has(scope.symbol.kind))) {
      continue;
    }
    const key = scope ?? FILE_SCOPE;
    let types = byScope.get(key);
    if (types === undefined) {
      types = new Map();
      byScope.set(key, types);
    }
    // One scope may declare a name twice, in two blocks that do not overlap.
    // Which one a use means is not followed, so the type counts only when
    // every declaration of the name agrees on it.
    const known = types.get(declared.name);
    types.set(declared.name, known === undefined || known === declared.type ? declared.type : null);
  }
  return byScope;
}

/**
 * The declared type of the value a call is made on, looked up from the
 * innermost scope around the call outward. Null when this file declares the
 * name and its type cannot be told; undefined when this file does not declare
 * the name, which may then be a member declared in another file, or a type.
 */
function receiverType(
  receiver: Receiver,
  around: readonly ScopeRecord[],
  byScope: ReadonlyMap<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>,
  constraints: ReadonlyMap<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>,
): string | null | undefined {
  const chain = [...around].sort((left, right) => (innerThan(left, right) ? -1 : 1));
  let declared: string | null | undefined;
  for (const scope of chain) {
    if (receiver.member && !TYPE_SCOPE_KINDS.has(scope.symbol.kind)) continue;
    const types = byScope.get(scope);
    if (types?.has(receiver.name)) {
      declared = types.get(receiver.name) ?? null;
      break;
    }
  }
  if (declared === undefined && !receiver.member) declared = byScope.get(FILE_SCOPE)?.get(receiver.name);
  if (declared === undefined || declared === null) return declared;
  // A value of a generic parameter is called through the parameter's constraint.
  for (const scope of chain) {
    const constrained = constraints.get(scope)?.get(declared);
    if (constrained !== undefined) return constrained ?? declared;
  }
  return declared;
}

/** Stands for a receiver that this file declares without a type that can be told. */
const UNTYPED_RECEIVER = "?";

/**
 * The qualifier of a call. A receiver whose declaration names its type is
 * written as that type, so the call resolves like one written on the type
 * itself, and the members after it are kept for the resolver to follow. So is
 * a type that is called by an alias of the file. A
 * receiver that is declared here without such a type is written as `?` where
 * the call would otherwise read as a path of names: it is neither a type nor
 * a member declared in another file. Any other call stays as written.
 */
function callQualifier(
  target: InvocationTarget,
  around: readonly ScopeRecord[],
  declaredTypes: ReadonlyMap<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>,
  constraints: ReadonlyMap<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>,
  aliases: Aliases,
): string | null {
  const receiver = target.receiver;
  if (receiver === null) return target.qualifier;
  const type = receiverType(receiver, around, declaredTypes, constraints);
  if (type === undefined) return withoutAlias(target.qualifier, aliases);
  // `this.member` stays as written when members follow it or its type is not
  // known: the resolver starts from the enclosing type, and where it cannot
  // follow, the call is matched as it was before.
  if (receiver.member && (type === null || receiver.links.length > 0)) return target.qualifier;
  const path = [...receiver.links, target.name];
  // `pointer->Run()` reads as no path; it is matched as it was before.
  if (type === null && target.qualifier !== [receiver.name, ...path].join(".")) return target.qualifier;
  return [type ?? UNTYPED_RECEIVER, ...path].join(".");
}

function collectReferences(byKind: NodesByKind): ReferenceCandidate[] {
  const references: ReferenceCandidate[] = [];
  for (const { node, range } of nodesOf(byKind, INVOCATION_KIND)) {
    references.push({ node, range, kind: "invocation" });
  }
  for (const { node, range } of nodesOf(byKind, CONSTRUCTION_KIND)) {
    references.push({ node, range, kind: "construction" });
  }
  for (const { node, range } of nodesOf(byKind, USING_KIND)) {
    references.push({ node, range, kind: "using" });
  }
  for (const list of nodesOf(byKind, BASE_LIST_KIND)) {
    const types = list.node.children().filter((child) => child.isNamed());
    for (let index = 0; index < types.length; index += 1) {
      const node = types[index];
      if (node !== undefined) {
        references.push({ node, range: node.range(), kind: "base", baseIndex: index });
      }
    }
  }
  return references.sort((left, right) => left.range.start.index - right.range.start.index);
}

/** The innermost of the scopes around a reference; the first one on a tie. */
function ownerFor(around: readonly ScopeRecord[], fileSymbol: StructuralSymbol): StructuralSymbol {
  let owner: ScopeRecord | undefined;
  for (const scope of around) {
    if (owner === undefined || innerThan(scope, owner)) owner = scope;
  }
  return owner?.symbol ?? fileSymbol;
}

function referenceRecord(
  path: string,
  ownerSymbolId: string,
  range: Range,
  kind: StructuralReferenceKind,
  targetName: string,
  targetQualifier: string | null,
  argumentCount: number | null,
  ordinal: number,
): StructuralReference {
  const position = range.start;
  const line = position.line + 1;
  const column = position.column + 1;
  return {
    id: `${ownerSymbolId}#ref:${kind}:${targetName}:${ordinal}`,
    path,
    ownerSymbolId,
    kind,
    targetName,
    targetQualifier,
    argumentCount,
    line,
    column,
  };
}

function usingTarget(node: SgNode): string | null {
  const alias = safeField(node, "name");
  const children = node.children().filter((child) => child.isNamed());
  const candidates = alias === null
    ? children
    : children.filter((child) => child.id() !== alias.id());
  return candidates.at(-1)?.text().trim() ?? null;
}

function baseReferenceKind(owner: StructuralSymbol, index: number): StructuralReferenceKind {
  if (owner.kind === "interface") return "extends";
  if (owner.kind === "struct") return "implements";
  return index === 0 ? "extends" : "implements";
}

function buildReferences(
  path: string,
  fileSymbol: StructuralSymbol,
  scopes: ScopeRecord[],
  candidates: ReferenceCandidate[],
  declaredTypes: ReadonlyMap<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>,
  constraints: ReadonlyMap<ScopeRecord | typeof FILE_SCOPE, DeclaredTypes>,
  aliases: Aliases,
): StructuralReference[] {
  const references: StructuralReference[] = [];
  const state: ScopeSweep = { nextScope: 0, active: [] };
  const referenceCounts = new Map<string, number>();
  const ordinal = (
    ownerSymbolId: string,
    kind: StructuralReferenceKind,
    targetName: string,
  ): number => {
    const key = `${ownerSymbolId}|${kind}|${targetName}`;
    const value = referenceCounts.get(key) ?? 0;
    referenceCounts.set(key, value + 1);
    return value;
  };
  for (const candidate of candidates) {
    const around = scopesAround(
      scopes,
      state,
      candidate.range.start.index,
      candidate.range.end.index,
    );
    const owner = ownerFor(around, fileSymbol);
    if (candidate.kind === "invocation") {
      const target = invocationTarget(candidate.node);
      if (target === null) continue;
      references.push(referenceRecord(
        path,
        owner.id,
        candidate.range,
        "call",
        target.name,
        callQualifier(target, around, declaredTypes, constraints, aliases),
        argumentCountOf(candidate.node),
        ordinal(owner.id, "call", target.name),
      ));
      continue;
    }
    if (candidate.kind === "construction") {
      const type = withoutAlias(normalizedQualifier(safeField(candidate.node, "type")?.text() ?? ""), aliases);
      const name = simpleNameFromText(type);
      if (name === null) continue;
      references.push(referenceRecord(
        path,
        owner.id,
        candidate.range,
        "construct",
        name,
        type,
        argumentCountOf(candidate.node),
        ordinal(owner.id, "construct", name),
      ));
      continue;
    }
    if (candidate.kind === "using") {
      const target = usingTarget(candidate.node);
      if (target === null) continue;
      const normalized = normalizedQualifier(target);
      references.push(referenceRecord(
        path,
        fileSymbol.id,
        candidate.range,
        "import",
        simpleNameFromText(normalized) ?? normalized,
        normalized,
        null,
        ordinal(fileSymbol.id, "import", simpleNameFromText(normalized) ?? normalized),
      ));
      continue;
    }
    const base = withoutAlias(normalizedQualifier(candidate.node.text()), aliases);
    const name = simpleNameFromText(base);
    if (name === null) continue;
    references.push(referenceRecord(
      path,
      owner.id,
      candidate.range,
      baseReferenceKind(owner, candidate.baseIndex ?? 0),
      name,
      base,
      null,
      ordinal(
        owner.id,
        baseReferenceKind(owner, candidate.baseIndex ?? 0),
        name,
      ),
    ));
  }
  return references;
}

function parseDiagnostics(
  path: string,
  source: string,
  errors: readonly LocatedNode[],
): StructuralDiagnostic[] {
  return errors.map(({ range }) => {
    const position = range.start;
    const near = compactPrefix(source, range.start.index, range.end.index, 160);
    return {
      path,
      code: "csharp-parse-error",
      message: `Unparsed C# syntax near ${JSON.stringify(near)}.`,
      line: position.line + 1,
      column: position.column + 1,
    };
  });
}

export class CSharpLanguageAdapter implements LanguageAdapter {
  readonly id = "csharp";
  readonly version = VERSION;
  readonly extensions = EXTENSIONS;

  extract(input: LanguageExtractionInput): FileContribution {
    ensureAstGrepLanguages();
    const { root, byKind } = readTree(input.source);
    const rootRange = root.range();
    const fileSymbol: StructuralSymbol = {
      id: `${input.path}#file`,
      path: input.path,
      name: basename(input.path),
      qualifiedName: input.path,
      kind: "file",
      span: {
        startLine: 1,
        startColumn: 1,
        endLine: rootRange.end.line + 1,
        endColumn: rootRange.end.column + 1,
      },
      signature: input.path,
      parentId: null,
      callArity: null,
      partial: false,
    };
    const aliases = collectAliases(byKind);
    const declarations = collectDeclarations(byKind);
    for (const declaration of declarations) declaration.valueType = withoutAlias(declaration.valueType, aliases);
    const typesOf = (names: TypedName[]): TypedName[] =>
      names.map((named) => ({ ...named, type: withoutAlias(named.type, aliases) }));
    const built = buildSymbols(input.path, input.source, fileSymbol, declarations);
    return {
      path: input.path,
      hash: input.hash,
      sourceSize: input.size ?? Buffer.byteLength(input.source, "utf8"),
      sourceMtimeMs: input.mtimeMs ?? 0,
      language: this.id,
      extractorVersion: this.version,
      symbols: built.symbols,
      references: buildReferences(
        input.path,
        fileSymbol,
        built.scopes,
        collectReferences(byKind),
        declaredTypesByScope(built.scopes, typesOf(collectTypedNames(byKind))),
        declaredTypesByScope(built.scopes, typesOf(collectConstraints(byKind))),
        aliases,
      ),
      diagnostics: parseDiagnostics(input.path, input.source, nodesOf(byKind, ERROR_KIND)),
    };
  }
}
