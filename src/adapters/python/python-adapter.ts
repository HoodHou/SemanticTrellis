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
import {
  collectRule,
  groupByKind,
  innermostOpenScope,
  locateAll,
  nearestContainers,
  parseIssues,
  type LocatedNode,
  type ScopeCursor,
} from "../ast-grep-nodes.js";
import { ensureAstGrepLanguages } from "../ast-grep-runtime.js";
import { compactPrefix } from "../compact-text.js";

const VERSION = "ast-grep-napi-0.45.1-python-0.0.6-v1";
const EXTENSIONS = new Set([".py", ".pyi"]);

const CLASS_KIND = "class_definition";
const FUNCTION_KIND = "function_definition";
const CALL_KIND = "call";
const IMPORT_KIND = "import_statement";
const IMPORT_FROM_KIND = "import_from_statement";
const DECORATOR_KIND = "decorator";
const DEFINITION_KINDS = new Set([CLASS_KIND, FUNCTION_KIND]);
// Every kind the extractor needs, plus parse issues, matched in one walk.
const COLLECT_RULE = collectRule(
  [CLASS_KIND, FUNCTION_KIND, CALL_KIND, IMPORT_KIND, IMPORT_FROM_KIND, DECORATOR_KIND],
  true,
);
const IGNORED_EMPTY_KINDS = new Set(["module"]);
const UNCOUNTED_ARGUMENT_KINDS = new Set([
  "list_splat",
  "dictionary_splat",
  "list_splat_pattern",
  "dictionary_splat_pattern",
  "generator_expression",
]);

type NodesByKind = ReadonlyMap<string, LocatedNode[]>;

interface DeclarationCandidate {
  located: LocatedNode;
  name: string;
  kind: StructuralSymbolKind;
  opensScope: boolean;
  startOffset: number;
  endOffset: number;
  callArity: StructuralCallArity | null;
}

interface ScopeRecord {
  startOffset: number;
  endOffset: number;
  names: string[];
  symbol: StructuralSymbol;
}

interface ReferenceCandidate {
  range: Range;
  kind: StructuralReferenceKind;
  targetName: string;
  targetQualifier: string | null;
  argumentCount: number | null;
}

function safeField(node: SgNode, name: string): SgNode | null {
  try {
    return node.field(name);
  } catch {
    return null;
  }
}

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function spanOf(range: Range): SourceSpan {
  return {
    startLine: range.start.line + 1,
    startColumn: range.start.column + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.column + 1,
  };
}

// The signature is the declaration text before its body, whitespace-collapsed
// and cut to 320 characters. Only that prefix of the source is read.
function signatureOf(source: string, located: LocatedNode): string {
  const body = safeField(located.node, "body");
  const start = located.range.start.index;
  const end = body === null
    ? located.range.end.index
    : Math.max(start, body.range().start.index);
  return compactPrefix(source, start, end, 320);
}

function decoratorNames(node: SgNode): string[] {
  const parent = node.parent();
  if (parent?.kind() !== "decorated_definition") return [];
  return parent.children()
    .filter((child) => child.kind() === "decorator")
    .map((child) => child.text().trim().replace(/^@/, "").split("(")[0]?.trim() ?? "")
    .filter(Boolean);
}

function parameterArity(
  node: SgNode,
  kind: StructuralSymbolKind,
  decorators: string[],
): StructuralCallArity | null {
  const parameters = safeField(node, "parameters");
  if (parameters === null) return null;
  const values = parameters.children().filter((child) => child.isNamed());
  const variadicKinds = new Set(["list_splat_pattern", "dictionary_splat_pattern"]);
  const fixed = values.filter((child) => !variadicKinds.has(String(child.kind())));
  const optional = fixed.filter(
    (child) => String(child.kind()).includes("default_parameter"),
  ).length;
  const variadic = values.some((child) => variadicKinds.has(String(child.kind())));
  let min = fixed.length - optional;
  let max: number | null = variadic ? null : fixed.length;
  const methodLike = new Set<StructuralSymbolKind>([
    "method",
    "constructor",
    "property",
  ]).has(kind);
  const staticMethod = decorators.some((decorator) => decorator.endsWith("staticmethod"));
  if (methodLike && !staticMethod && fixed.length > 0) {
    min = Math.max(0, min - 1);
    if (max !== null) max = Math.max(0, max - 1);
  }
  return { min, max };
}

function functionKind(
  enclosing: LocatedNode | null,
  name: string,
  decorators: string[],
): StructuralSymbolKind {
  if (enclosing?.kind !== CLASS_KIND) return "function";
  if (name === "__init__" || name === "__new__") return "constructor";
  if (decorators.some((decorator) =>
    decorator.endsWith("property") ||
    decorator.endsWith("cached_property") ||
    decorator.endsWith(".setter") ||
    decorator.endsWith(".deleter"),
  )) {
    return "property";
  }
  return "method";
}

function collectDeclarations(
  nodes: readonly LocatedNode[],
  byKind: NodesByKind,
): DeclarationCandidate[] {
  const candidates: DeclarationCandidate[] = [];
  for (const located of byKind.get(CLASS_KIND) ?? []) {
    const name = safeField(located.node, "name")?.text().trim();
    if (!name) continue;
    candidates.push({
      located,
      name,
      kind: "class",
      opensScope: true,
      startOffset: located.range.start.index,
      endOffset: located.range.end.index,
      callArity: null,
    });
  }
  const functions = byKind.get(FUNCTION_KIND) ?? [];
  // The nearest enclosing class or function decides whether a function is a method.
  const enclosing = functions.length === 0
    ? new Map<LocatedNode, LocatedNode | null>()
    : nearestContainers(nodes.filter((located) => DEFINITION_KINDS.has(located.kind)), DEFINITION_KINDS);
  for (const located of functions) {
    const node = located.node;
    const name = safeField(node, "name")?.text().trim();
    if (!name) continue;
    const decorators = decoratorNames(node);
    const kind = functionKind(enclosing.get(located) ?? null, name, decorators);
    candidates.push({
      located,
      name,
      kind,
      opensScope: true,
      startOffset: located.range.start.index,
      endOffset: located.range.end.index,
      callArity: parameterArity(node, kind, decorators),
    });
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
      span: spanOf(candidate.located.range),
      signature: signatureOf(source, candidate.located),
      parentId: parent?.symbol.id ?? fileSymbol.id,
      callArity: candidate.callArity,
      partial: false,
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

function simpleName(value: string): string | null {
  return value.replace(/\s+/g, "").match(/([\p{L}_][\p{L}\p{N}_]*)$/u)?.[1] ?? null;
}

function invocationTarget(node: SgNode): { name: string; qualifier: string | null } | null {
  const functionNode = safeField(node, "function");
  if (functionNode === null) return null;
  if (functionNode.kind() === "identifier") {
    return { name: functionNode.text(), qualifier: null };
  }
  if (functionNode.kind() === "attribute") {
    const attribute = safeField(functionNode, "attribute")?.text().trim();
    return attribute ? { name: attribute, qualifier: compact(functionNode.text()) } : null;
  }
  const text = compact(functionNode.text());
  const name = simpleName(text);
  return name === null ? null : { name, qualifier: text };
}

function invocationArgumentCount(node: SgNode): number | null {
  const argumentsNode = safeField(node, "arguments");
  if (argumentsNode === null) return null;
  const values = argumentsNode.children().filter((child) => child.isNamed());
  if (values.some((child) => UNCOUNTED_ARGUMENT_KINDS.has(String(child.kind())))) return null;
  return values.length;
}

function importedName(node: SgNode): string | null {
  if (node.kind() === "aliased_import") return safeField(node, "name")?.text().trim() ?? null;
  if (node.kind() === "dotted_name" || node.kind() === "identifier") return node.text().trim();
  return null;
}

function collectReferences(byKind: NodesByKind): ReferenceCandidate[] {
  const references: ReferenceCandidate[] = [];
  for (const { node, range } of byKind.get(CALL_KIND) ?? []) {
    const target = invocationTarget(node);
    if (target === null) continue;
    references.push({
      range,
      kind: "invoke",
      targetName: target.name,
      targetQualifier: target.qualifier,
      argumentCount: invocationArgumentCount(node),
    });
  }
  for (const { node } of byKind.get(CLASS_KIND) ?? []) {
    const superclasses = safeField(node, "superclasses");
    if (superclasses === null) continue;
    for (const base of superclasses.children().filter((child) =>
      child.isNamed() && child.kind() !== "keyword_argument",
    )) {
      const text = compact(base.text());
      const name = simpleName(text);
      if (name === null) continue;
      references.push({
        range: base.range(),
        kind: "extends",
        targetName: name,
        targetQualifier: text,
        argumentCount: null,
      });
    }
  }
  for (const { node } of byKind.get(IMPORT_KIND) ?? []) {
    for (const imported of node.children().filter((child) => child.isNamed())) {
      const target = importedName(imported);
      if (target === null) continue;
      references.push({
        range: imported.range(),
        kind: "import",
        targetName: target,
        targetQualifier: target,
        argumentCount: null,
      });
    }
  }
  for (const { node, range } of byKind.get(IMPORT_FROM_KIND) ?? []) {
    const moduleName = safeField(node, "module_name")?.text().trim();
    if (!moduleName) continue;
    const imported = node.children()
      .filter((child) => child.isNamed())
      .map(importedName)
      .filter((name): name is string => name !== null && name !== moduleName);
    const targets = /^\.+$/.test(moduleName)
      ? imported.map((name) => `${moduleName}${name}`)
      : [moduleName];
    for (const target of targets) {
      references.push({
        range,
        kind: "import",
        targetName: target,
        targetQualifier: target,
        argumentCount: null,
      });
    }
  }
  for (const { node, range } of byKind.get(DECORATOR_KIND) ?? []) {
    if (node.children().some((child) => child.kind() === "call")) continue;
    const text = node.text().trim().replace(/^@/, "");
    const name = simpleName(text);
    if (name === null) continue;
    references.push({
      range,
      kind: "invoke",
      targetName: name,
      targetQualifier: text === name ? null : text,
      argumentCount: 1,
    });
  }
  return references.sort((left, right) => left.range.start.index - right.range.start.index);
}

function ownerFor(
  candidate: ReferenceCandidate,
  fileSymbol: StructuralSymbol,
  scopes: ScopeRecord[],
  state: ScopeCursor<ScopeRecord>,
): StructuralSymbol {
  return innermostOpenScope(
    scopes,
    state,
    candidate.range.start.index,
    candidate.range.end.index,
  )?.symbol ?? fileSymbol;
}

function buildReferences(
  path: string,
  fileSymbol: StructuralSymbol,
  scopes: ScopeRecord[],
  candidates: ReferenceCandidate[],
): StructuralReference[] {
  const references: StructuralReference[] = [];
  const state: ScopeCursor<ScopeRecord> = { nextScope: 0, active: [] };
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    const owner = candidate.kind === "import"
      ? fileSymbol
      : ownerFor(candidate, fileSymbol, scopes, state);
    const key = `${owner.id}|${candidate.kind}|${candidate.targetName}`;
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    const position = candidate.range.start;
    references.push({
      id: `${owner.id}#ref:${candidate.kind}:${candidate.targetName}:${ordinal}`,
      path,
      ownerSymbolId: owner.id,
      kind: candidate.kind,
      targetName: candidate.targetName,
      targetQualifier: candidate.targetQualifier,
      argumentCount: candidate.argumentCount,
      line: position.line + 1,
      column: position.column + 1,
    });
  }
  return references;
}

function parseDiagnostics(
  path: string,
  source: string,
  nodes: readonly LocatedNode[],
): StructuralDiagnostic[] {
  return parseIssues(nodes, IGNORED_EMPTY_KINDS).map(({ kind, range }) => {
    const position = range.start;
    const missing = range.start.index === range.end.index;
    return {
      path,
      code: "python-parse-error",
      message: missing
        ? `Missing Python syntax element ${JSON.stringify(kind)}.`
        : `Unparsed Python syntax near ${JSON.stringify(
          compactPrefix(source, range.start.index, range.end.index, 160),
        )}.`,
      line: position.line + 1,
      column: position.column + 1,
    };
  });
}

export class PythonLanguageAdapter implements LanguageAdapter {
  readonly id = "python";
  readonly version = VERSION;
  readonly extensions = EXTENSIONS;

  extract(input: LanguageExtractionInput): FileContribution {
    ensureAstGrepLanguages();
    const root = parse("python", input.source).root();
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
    const nodes = locateAll(root, COLLECT_RULE);
    const byKind = groupByKind(nodes);
    const built = buildSymbols(
      input.path,
      input.source,
      fileSymbol,
      collectDeclarations(nodes, byKind),
    );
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
      diagnostics: parseDiagnostics(input.path, input.source, nodes),
    };
  }
}
