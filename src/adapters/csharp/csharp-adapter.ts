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

const VERSION = "ast-grep-napi-0.45.1-csharp-0.0.6-v4";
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
  opensScope: boolean;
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
  const name = safeField(node, "name")?.text().trim();
  return name ? name.replace(/^@/, "") : null;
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
      const name = declaration.fixedName ?? nameField(node);
      if (name === null) continue;
      candidates.push({
        node,
        range,
        signatureNode: node,
        signatureRange: range,
        name,
        kind: declaration.symbolKind,
        opensScope: declaration.opensScope,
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
      opensScope: true,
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
      opensScope: true,
      startOffset: range.start.index,
      endOffset: range.end.index,
    });
  }

  for (const [astKind, symbolKind] of FIELD_KINDS) {
    const declarations = nodesOf(byKind, astKind);
    for (let index = 0; index < declarations.length; index += 1) {
      const declaration = declarations[index];
      if (declaration === undefined) continue;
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
        const name = nameField(variable);
        if (name === null) continue;
        candidates.push({
          node: variable,
          range,
          signatureNode: declaration.node,
          signatureRange: declaration.range,
          name,
          kind: symbolKind,
          opensScope: true,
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

function invocationTarget(node: SgNode): { name: string; qualifier: string | null } | null {
  const functionNode = safeField(node, "function");
  if (functionNode === null) return null;
  const kind = functionNode.kind();
  if (kind === "identifier" || kind === "generic_name") {
    const name = simpleNameFromText(functionNode.text());
    return name === null ? null : { name, qualifier: null };
  }
  if (kind === "member_access_expression" || kind === "member_binding_expression") {
    const nameNode = safeField(functionNode, "name");
    const name = simpleNameFromText(nameNode?.text() ?? functionNode.text());
    return name === null
      ? null
      : { name, qualifier: normalizedQualifier(functionNode.text()) };
  }
  return null;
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

function ownerFor(
  candidate: ReferenceCandidate,
  fileSymbol: StructuralSymbol,
  scopes: ScopeRecord[],
  state: { nextScope: number; active: ScopeRecord[] },
): StructuralSymbol {
  const start = candidate.range.start.index;
  const end = candidate.range.end.index;
  while (
    state.nextScope < scopes.length &&
    (scopes[state.nextScope]?.startOffset ?? Number.POSITIVE_INFINITY) <= start
  ) {
    const scope = scopes[state.nextScope];
    if (scope !== undefined) state.active.push(scope);
    state.nextScope += 1;
  }
  state.active = state.active.filter((scope) => scope.endOffset >= end);
  // The innermost open scope: latest start, then earliest end, first one on a tie.
  let owner: ScopeRecord | undefined;
  for (const scope of state.active) {
    if (scope.startOffset > start) continue;
    if (
      owner === undefined ||
      scope.startOffset > owner.startOffset ||
      (scope.startOffset === owner.startOffset && scope.endOffset < owner.endOffset)
    ) {
      owner = scope;
    }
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
): StructuralReference[] {
  const references: StructuralReference[] = [];
  const state = { nextScope: 0, active: [] as ScopeRecord[] };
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
    const owner = ownerFor(candidate, fileSymbol, scopes, state);
    if (candidate.kind === "invocation") {
      const target = invocationTarget(candidate.node);
      if (target === null) continue;
      references.push(referenceRecord(
        path,
        owner.id,
        candidate.range,
        "call",
        target.name,
        target.qualifier,
        argumentCountOf(candidate.node),
        ordinal(owner.id, "call", target.name),
      ));
      continue;
    }
    if (candidate.kind === "construction") {
      const type = safeField(candidate.node, "type")?.text().trim();
      const name = type === undefined ? null : simpleNameFromText(type);
      if (type === undefined || name === null) continue;
      references.push(referenceRecord(
        path,
        owner.id,
        candidate.range,
        "construct",
        name,
        normalizedQualifier(type),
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
    const text = candidate.node.text().trim();
    const name = simpleNameFromText(text);
    if (name === null) continue;
    references.push(referenceRecord(
      path,
      owner.id,
      candidate.range,
      baseReferenceKind(owner, candidate.baseIndex ?? 0),
      name,
      normalizedQualifier(text),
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
    const root = parse("csharp", input.source).root();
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
    const byKind = collectNodes(root);
    const built = buildSymbols(input.path, input.source, fileSymbol, collectDeclarations(byKind));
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
      ),
      diagnostics: parseDiagnostics(input.path, input.source, nodesOf(byKind, ERROR_KIND)),
    };
  }
}
