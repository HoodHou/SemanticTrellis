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
import {
  HOST_ANALYSIS_KINDS,
  HOST_LANGUAGE,
  mentionsHostTypes,
  readHostTypes,
  type HostTypes,
} from "./host-types.js";

const VERSION = "ast-grep-napi-0.45.1-lua-0.0.7-v3";
const EXTENSIONS = new Set([".lua"]);

const FUNCTION_DECLARATION_KIND = "function_declaration";
const FUNCTION_DEFINITION_KIND = "function_definition";
const ASSIGNMENT_KIND = "assignment_statement";
const CALL_KIND = "function_call";
const FUNCTION_KINDS = new Set([FUNCTION_DECLARATION_KIND, FUNCTION_DEFINITION_KIND]);
// Every kind the extractor needs, plus parse issues, matched in one walk.
const COLLECTED_KINDS = [FUNCTION_DECLARATION_KIND, FUNCTION_DEFINITION_KIND, ASSIGNMENT_KIND, CALL_KIND];
const COLLECT_RULE = collectRule(COLLECTED_KINDS, true);
// For a file that names the host's types: also what the analysis of them reads.
const HOST_COLLECT_RULE = collectRule([...COLLECTED_KINDS, ...HOST_ANALYSIS_KINDS], true);
const IGNORED_EMPTY_KINDS = new Set(["chunk", "comment_content"]);

type NodesByKind = ReadonlyMap<string, LocatedNode[]>;

interface DeclarationCandidate {
  located: LocatedNode;
  name: string;
  qualifiedParts: string[] | null;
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

function indexParts(node: SgNode | null): string[] | null {
  if (node === null) return null;
  if (node.kind() === "identifier") return [node.text().trim()];
  if (node.kind() === "dot_index_expression") {
    const table = indexParts(safeField(node, "table"));
    const field = safeField(node, "field")?.text().trim();
    return table !== null && field ? [...table, field] : null;
  }
  if (node.kind() === "method_index_expression") {
    const table = indexParts(safeField(node, "table"));
    const method = safeField(node, "method")?.text().trim();
    return table !== null && method ? [...table, method] : null;
  }
  return null;
}

function parameterArity(node: SgNode): StructuralCallArity | null {
  const parameters = safeField(node, "parameters");
  if (parameters === null) return null;
  const values = parameters.children().filter((child) => child.isNamed());
  const variadic = values.some((child) => child.kind() === "vararg_expression");
  const fixed = values.filter((child) => child.kind() !== "vararg_expression").length;
  return { min: fixed, max: variadic ? null : fixed };
}

function assignedFunctionName(node: SgNode): string[] | null {
  const expressions = node.parent();
  const assignment = expressions?.kind() === "expression_list" ? expressions.parent() : null;
  if (assignment?.kind() !== "assignment_statement") return null;
  const firstExpression = expressions?.children().find((child) => child.isNamed());
  if (firstExpression?.id() !== node.id()) return null;
  return indexParts(safeField(assignment, "name"));
}

function stringValue(node: SgNode): string | null {
  if (node.kind() !== "string") return null;
  const content = node.children().find((child) => child.kind() === "string_content")?.text();
  if (content !== undefined) return content;
  const text = node.text().trim();
  if ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text.startsWith("[[") && text.endsWith("]]")) return text.slice(2, -2);
  return null;
}

function callTarget(
  node: SgNode,
): { name: string; qualifier: string | null; parts: string[] } | null {
  const nameNode = safeField(node, "name");
  const parts = indexParts(nameNode);
  if (parts === null || parts.length === 0) return null;
  const name = parts.at(-1) ?? "";
  return {
    name,
    qualifier: parts.length > 1 ? parts.join(".") : null,
    parts,
  };
}

function callbackName(node: SgNode): string | null {
  const argumentsNode = node.parent();
  const call = argumentsNode?.kind() === "arguments" ? argumentsNode.parent() : null;
  if (call?.kind() !== "function_call") return null;
  const target = callTarget(call);
  if (target === null) return null;
  const argumentsValues = argumentsNode?.children().filter((child) => child.isNamed()) ?? [];
  const argumentIndex = argumentsValues.findIndex((argument) => argument.id() === node.id());
  if (argumentIndex < 0) return null;
  const label = argumentsValues[0] === undefined ? null : stringValue(argumentsValues[0]);
  return label === null
    ? `${target.name} callback ${argumentIndex + 1}`
    : `${target.name} ${JSON.stringify(label)}`;
}

function firstAssignedValue(node: SgNode): SgNode | null {
  return node.children()
    .find((child) => child.kind() === "expression_list")
    ?.children()
    .find((child) => child.isNamed()) ?? null;
}

function collectDeclarations(
  nodes: readonly LocatedNode[],
  byKind: NodesByKind,
): DeclarationCandidate[] {
  const candidates: DeclarationCandidate[] = [];
  for (const located of byKind.get(FUNCTION_DECLARATION_KIND) ?? []) {
    const node = located.node;
    const parts = indexParts(safeField(node, "name"));
    if (parts === null || parts.length === 0) continue;
    candidates.push({
      located,
      name: parts.at(-1) ?? "function",
      qualifiedParts: parts.length > 1 ? parts : null,
      kind: parts.length > 1 ? "method" : "function",
      opensScope: true,
      startOffset: located.range.start.index,
      endOffset: located.range.end.index,
      callArity: parameterArity(node),
    });
  }
  for (const located of byKind.get(FUNCTION_DEFINITION_KIND) ?? []) {
    const node = located.node;
    const assigned = assignedFunctionName(node);
    const callback = assigned === null ? callbackName(node) : null;
    if (assigned === null && callback === null) continue;
    const parts = assigned;
    candidates.push({
      located,
      name: parts?.at(-1) ?? callback ?? "callback",
      qualifiedParts: parts !== null && parts.length > 1 ? parts : null,
      kind: callback !== null ? "callback" : parts !== null && parts.length > 1 ? "method" : "function",
      opensScope: true,
      startOffset: located.range.start.index,
      endOffset: located.range.end.index,
      callArity: parameterArity(node),
    });
  }
  const assignments = byKind.get(ASSIGNMENT_KIND) ?? [];
  // Assignments inside a function body are locals, not module-level symbols.
  const enclosingFunction = assignments.length === 0
    ? new Map<LocatedNode, LocatedNode | null>()
    : nearestContainers(
      nodes.filter((located) => FUNCTION_KINDS.has(located.kind) || located.kind === ASSIGNMENT_KIND),
      FUNCTION_KINDS,
    );
  for (const located of assignments) {
    if ((enclosingFunction.get(located) ?? null) !== null) continue;
    const node = located.node;
    const parts = indexParts(safeField(node, "name"));
    if (parts === null || parts.length === 0) continue;
    const value = firstAssignedValue(node);
    if (value?.kind() === "function_definition") continue;
    const module = value?.kind() === "table_constructor" && parts.length === 1;
    candidates.push({
      located,
      name: parts.at(-1) ?? "value",
      qualifiedParts: parts.length > 1 ? parts : null,
      kind: module ? "module" : parts.length > 1 ? "field" : "variable",
      opensScope: false,
      startOffset: located.range.start.index,
      endOffset: located.range.end.index,
      callArity: null,
    });
  }
  return candidates.sort(
    (left, right) => left.startOffset - right.startOffset || right.endOffset - left.endOffset,
  );
}

/** The dotted name of each function that has one; a callback has none. */
function functionNames(candidates: readonly DeclarationCandidate[]): Map<LocatedNode, string> {
  const names = new Map<LocatedNode, string>();
  for (const candidate of candidates) {
    if (!FUNCTION_KINDS.has(candidate.located.kind) || candidate.kind === "callback") continue;
    names.set(candidate.located, candidate.qualifiedParts?.join(".") ?? candidate.name);
  }
  return names;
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
  const byQualifiedName = new Map<string, StructuralSymbol>();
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
    const lexicalParent = active.at(-1);
    const names = candidate.qualifiedParts ?? [
      ...(lexicalParent?.names ?? []),
      candidate.name,
    ];
    const qualifiedName = names.join(".");
    const explicitParent = candidate.qualifiedParts === null
      ? null
      : byQualifiedName.get(names.slice(0, -1).join(".")) ?? null;
    const parent = explicitParent ?? lexicalParent?.symbol ?? null;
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
      parentId: parent?.id ?? fileSymbol.id,
      callArity: candidate.callArity,
      partial: false,
    };
    symbols.push(symbol);
    if (!byQualifiedName.has(qualifiedName)) byQualifiedName.set(qualifiedName, symbol);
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

function argumentValues(node: SgNode): SgNode[] {
  const argumentsNode = safeField(node, "arguments");
  if (argumentsNode === null) return [];
  if (argumentsNode.kind() === "arguments") {
    return argumentsNode.children().filter((child) => child.isNamed());
  }
  return argumentsNode.isNamed() ? [argumentsNode] : [];
}

function collectReferences(
  byKind: NodesByKind,
  hostTypes: HostTypes | null,
): ReferenceCandidate[] {
  const references: ReferenceCandidate[] = [];
  for (const located of byKind.get(CALL_KIND) ?? []) {
    const { node, range } = located;
    const target = callTarget(node);
    if (target === null) continue;
    const values = argumentValues(node);
    if (target.name === "require") {
      const moduleName = values[0] === undefined ? null : stringValue(values[0]);
      if (moduleName !== null) {
        references.push({
          range,
          kind: "import",
          targetName: moduleName,
          targetQualifier: moduleName,
          argumentCount: null,
        });
        continue;
      }
    }
    // A call on a value that holds a type of the host is qualified with that
    // type and with the host's language, so it resolves to the C# declaration
    // and never to a Lua table that carries the same name.
    const hostTarget = hostTypes === null ? null : hostTypes.hostTarget(located, target.parts);
    references.push({
      range,
      kind: "invoke",
      targetName: target.name,
      targetQualifier: hostTarget === null
        ? target.qualifier
        : `${HOST_LANGUAGE}::${hostTarget}`,
      // The binding layer returns `out` parameters instead of taking them, so
      // the arguments of a call into the host do not count its parameters.
      argumentCount: hostTarget !== null || values.some((value) => value.kind() === "vararg_expression")
        ? null
        : values.length,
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
      code: "lua-parse-error",
      message: missing
        ? `Missing Lua syntax element ${JSON.stringify(kind)}.`
        : `Unparsed Lua syntax near ${JSON.stringify(
          compactPrefix(source, range.start.index, range.end.index, 160),
        )}.`,
      line: position.line + 1,
      column: position.column + 1,
    };
  });
}

export class LuaLanguageAdapter implements LanguageAdapter {
  readonly id = "lua";
  readonly version = VERSION;
  readonly extensions = EXTENSIONS;

  extract(input: LanguageExtractionInput): FileContribution {
    ensureAstGrepLanguages();
    const root = parse("lua", input.source).root();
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
    const host = mentionsHostTypes(input.source);
    const nodes = locateAll(root, host ? HOST_COLLECT_RULE : COLLECT_RULE);
    const byKind = groupByKind(nodes);
    const declarations = collectDeclarations(nodes, byKind);
    const built = buildSymbols(input.path, input.source, fileSymbol, declarations);
    const hostTypes = host
      ? readHostTypes(input.source, nodes, functionNames(declarations))
      : null;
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
        collectReferences(byKind, hostTypes),
      ),
      diagnostics: parseDiagnostics(input.path, input.source, nodes),
    };
  }
}
