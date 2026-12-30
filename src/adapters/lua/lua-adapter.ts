import { basename } from "node:path";
import { parse, type Range, type SgNode } from "@ast-grep/napi";
import { CONFIG_NAMESPACES, configTableIn } from "../../domain/config-tables.js";
import type { StructuralConfig } from "../../domain/model.js";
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

const VERSION = "ast-grep-napi-0.45.1-lua-0.0.7-v7";
const EXTENSIONS = new Set([".lua"]);

const DEFAULT_PROTO_SENDERS = new Set([
  "SendProto",
  "SendMsg",
  "SendNetMsg",
  "SendPacket",
  "SendReq",
  "RequestProto",
  "send_proto",
  "send_msg",
]);
const DEFAULT_PROTO_HANDLERS = new Set([
  "RegisterProto",
  "RegisterHandler",
  "AddProtoHandler",
  "BindProto",
  "ListenProto",
  "OnProto",
  "register_proto",
  "register_handler",
]);
const DEFAULT_CONFIG_READERS = new Set([
  "ConfigManager.Get",
  "ConfigMgr.Get",
  "CfgMgr.Get",
  "DataMgr.Get",
  "TableMgr.Get",
  "GetConfig",
  "GetCfg",
]);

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
const INDEX_KIND = "dot_index_expression";
const INDEX_KINDS = new Set([INDEX_KIND, "method_index_expression"]);
// For a file that may read a configuration table: also `Config.ShopItem`, the
// start of what is written to read one.
const NAMESPACES = CONFIG_NAMESPACES.join("|");
const MAY_READ_TABLES = new RegExp(`\\b(?:${NAMESPACES})\\s*\\.`);
const TABLE_READ = { kind: INDEX_KIND, regex: `^(?:${NAMESPACES})\\s*\\.\\s*\\w+$` };
const TABLES_COLLECT_RULE = collectRule(COLLECTED_KINDS, true, [TABLE_READ]);
const HOST_TABLES_COLLECT_RULE = collectRule([...COLLECTED_KINDS, ...HOST_ANALYSIS_KINDS], true, [TABLE_READ]);
const IGNORED_EMPTY_KINDS = new Set(["chunk", "comment_content"]);

type NodesByKind = ReadonlyMap<string, LocatedNode[]>;

interface DeclarationCandidate {
  base?: { name: string; range: Range };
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

/**
 * The class that the value of a table says it is, or null when the value
 * says none.
 *
 * A project names the function that makes its classes as it likes, so no
 * function name is known here. Two shapes of a call say a class without one:
 *
 * - The call is given the name of the table it is assigned to, as in
 *   `Shape = class("Shape", Figure)`. The name after it, when there is one,
 *   is the table the class takes its methods from.
 * - The call is given one other table and nothing else, as in
 *   `Shape = extend(Figure)`, and the file gives the new table methods of its
 *   own.
 *
 * The value may stand behind the guard `Shape = Shape or ...`. A `require`
 * is an import and not a class, and a base that is computed names no table.
 */
function classDeclaration(
  value: SgNode | null,
  name: string,
  hasMethods: boolean,
): { base?: { name: string; range: Range } } | null {
  if (value?.kind() === "binary_expression") {
    if (safeField(value, "operator")?.kind() !== "or" || safeField(value, "left")?.text() !== name) return null;
    value = safeField(value, "right");
  }
  if (value?.kind() !== CALL_KIND) return null;
  const callee = callTarget(value);
  if (callee === null || callee.qualifier === null && callee.name === "require") return null;
  const [first, second] = argumentValues(value);
  if (first === undefined) return null;
  const named = stringValue(first) === name;
  // Without its own name, the call says a class only when it is given one
  // table and the file declares methods on what it returns.
  if (!named && (second !== undefined || !hasMethods)) return null;
  const given = named ? second : first;
  if (given === undefined) return {};
  const base = indexParts(given)?.join(".");
  if (base === undefined) return null;
  return base === name ? (named ? {} : null) : { base: { name: base, range: given.range() } };
}

function collectDeclarations(
  nodes: readonly LocatedNode[],
  byKind: NodesByKind,
): DeclarationCandidate[] {
  const candidates: DeclarationCandidate[] = [];
  // The tables that the file gives a method with a receiver: `function T:m()`.
  const withMethods = new Set<string>();
  for (const located of byKind.get(FUNCTION_DECLARATION_KIND) ?? []) {
    const node = located.node;
    const named = safeField(node, "name");
    const parts = indexParts(named);
    if (parts === null || parts.length === 0) continue;
    if (parts.length === 2 && named?.kind() === "method_index_expression") withMethods.add(parts[0] ?? "");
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
    const own = parts[0] ?? "";
    const declaration = parts.length === 1 ? classDeclaration(value, own, withMethods.has(own)) : null;
    candidates.push({
      located,
      name: parts.at(-1) ?? "value",
      qualifiedParts: parts.length > 1 ? parts : null,
      kind: declaration ? "class" : module ? "module" : parts.length > 1 ? "field" : "variable",
      ...declaration,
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
): { symbols: StructuralSymbol[]; scopes: ScopeRecord[]; bases: StructuralReference[] } {
  const bases: StructuralReference[] = [];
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
    if (candidate.base) {
      const { name, range } = candidate.base;
      bases.push({
        id: `${symbol.id}#ref:extends:${name}:0`, path, ownerSymbolId: symbol.id,
        kind: "extends", targetName: name.split(".").at(-1)!, targetQualifier: `lua::${name}`,
        argumentCount: null, line: range.start.line + 1, column: range.start.column + 1,
      });
    }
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
  return { symbols, scopes, bases };
}

function argumentValues(node: SgNode): SgNode[] {
  const argumentsNode = safeField(node, "arguments");
  if (argumentsNode === null) return [];
  if (argumentsNode.kind() === "arguments") {
    return argumentsNode.children().filter((child) => child.isNamed());
  }
  return argumentsNode.isNamed() ? [argumentsNode] : [];
}

function extractProtoAnchor(node: SgNode | undefined): string | null {
  if (node === undefined) return null;
  const str = stringValue(node);
  if (str !== null && str.trim().length > 0) return str.trim();
  const kind = String(node.kind());
  if (kind === "number") return node.text().trim();
  const parts = indexParts(node);
  if (parts !== null && parts.length > 0) return parts.at(-1) ?? null;
  return null;
}

function extractHotfixMethods(secondArg: SgNode | undefined): Array<{ name: string; range: Range }> {
  if (secondArg === undefined) return [];
  const single = stringValue(secondArg);
  if (single !== null && single.trim().length > 0) {
    return [{ name: single.trim(), range: secondArg.range() }];
  }
  if (String(secondArg.kind()) !== "table_constructor") return [];
  const methods: Array<{ name: string; range: Range }> = [];
  for (const field of secondArg.children()) {
    if (String(field.kind()) !== "field") continue;
    const nameNode = safeField(field, "name");
    if (nameNode === null) continue;
    const key = stringValue(nameNode) ?? (String(nameNode.kind()) === "identifier" ? nameNode.text().trim() : null);
    if (key !== null && key.length > 0) {
      methods.push({ name: key, range: nameNode.range() });
    }
  }
  return methods;
}

function extractConfigTableFromCall(
  target: { name: string; qualifier: string | null; parts: string[] },
  values: readonly SgNode[],
  configReaders: ReadonlySet<string>,
): string | null {
  const fullName = target.parts.join(".");
  if (
    configReaders.has(fullName) ||
    (target.qualifier !== null && configReaders.has(target.qualifier)) ||
    configReaders.has(target.name)
  ) {
    const first = values[0] === undefined ? null : stringValue(values[0]);
    if (first !== null && first.trim().length > 0) return first.trim();
  }
  // Common Lua generated config module access: `data_skill.get(...)` / `cfg_item.get(...)` / `Table_Skill.Get(...)`
  const head = target.parts[0];
  return target.parts.length >= 2 && /^(?:data|cfg|config|Table)_([A-Za-z0-9_]+)$/.test(head ?? "")
    ? head ?? null
    : null;
}

/** The configuration tables that a file makes: `ShopItem` for `Config.ShopItem = {}`. */
function madeTables(declarations: readonly DeclarationCandidate[]): Set<string> {
  return new Set(declarations.flatMap(({ kind, qualifiedParts }) => {
    const table = kind === "field" && qualifiedParts?.length === 2 ? configTableIn(qualifiedParts.join(".")) : null;
    return table === null ? [] : [table];
  }));
}

/**
 * The reads of configuration tables that a project keeps in one Lua table:
 * `Config.ShopItem`, and all that is written behind it. The nodes are the
 * first two names of each.
 *
 * What a file assigns to is no read, nor is a function of the namespace,
 * `Config.Get(…)`. A file that makes a table, as an export of a data tool
 * does, names it on many of its own lines; those are left out too. Of what
 * one line writes for one table the longest is kept: a guard,
 * `Config.ShopItem and Config.ShopItem.prices`, reads one thing.
 */
function collectTableReads(
  nodes: readonly LocatedNode[],
  ownTables: ReadonlySet<string>,
): ReferenceCandidate[] {
  const reads = new Map<string, Array<ReferenceCandidate & { targetQualifier: string }>>();
  const covers = (longer: string, shorter: string): boolean =>
    longer === shorter || longer.startsWith(`${shorter}.`);
  for (const { node } of nodes) {
    let whole = node;
    let parent = node.parent();
    while (parent !== null && INDEX_KINDS.has(String(parent.kind()))) {
      whole = parent;
      parent = whole.parent();
    }
    const parts = indexParts(whole) ?? [];
    const table = configTableIn(parts.join("."));
    if (table === null || ownTables.has(table)) continue;
    const user = String(parent?.kind());
    if (user === "variable_list" || user === FUNCTION_DECLARATION_KIND) continue;
    const called = user === CALL_KIND && parent !== null && safeField(parent, "name")?.id() === whole.id();
    if (called && parts.length === 2) continue;
    const range = whole.range();
    const targetQualifier = `config::${parts.join(".")}`;
    const line = `${range.start.line}|${table}`;
    const known = reads.get(line) ?? [];
    if (known.some((read) => covers(read.targetQualifier, targetQualifier))) continue;
    reads.set(line, [
      ...known.filter((read) => !covers(targetQualifier, read.targetQualifier)),
      { range, kind: "reads_config", targetName: table, targetQualifier, argumentCount: null },
    ]);
  }
  return [...reads.values()].flat();
}

function collectReferences(
  byKind: NodesByKind,
  hostTypes: HostTypes | null,
  classNames: ReadonlySet<string>,
  ownTables: ReadonlySet<string>,
  structural?: StructuralConfig,
): ReferenceCandidate[] {
  const protoSenders = new Set([...DEFAULT_PROTO_SENDERS, ...(structural?.protoSenders ?? [])]);
  const protoHandlers = new Set([...DEFAULT_PROTO_HANDLERS, ...(structural?.protoHandlers ?? [])]);
  const configReaders = new Set([...DEFAULT_CONFIG_READERS, ...(structural?.configReaders ?? [])]);
  const references: ReferenceCandidate[] = collectTableReads(byKind.get(INDEX_KIND) ?? [], ownTables);
  const selfTypes = new Map<number, string | null>();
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
    // `xlua.hotfix(CS.Game.BattleUnit, "ApplyDamage", fn)` or table form
    // `xlua.hotfix(CS.Game.BattleUnit, { ApplyDamage = fn, Reset = fn2 })`.
    const fullTargetName = target.parts.join(".");
    if (fullTargetName === "xlua.hotfix" || target.qualifier === "xlua.hotfix" || target.name === "hotfix") {
      const classArg = values[0];
      const classParts = classArg === undefined ? null : indexParts(classArg);
      const resolvedHost = classParts !== null
        ? (hostTypes?.hostValue(located, classParts) ??
          (classParts[0] === "CS" && classParts.length > 1 ? classParts.slice(1).join(".") : null))
        : null;
      if (resolvedHost !== null) {
        for (const method of extractHotfixMethods(values[1])) {
          references.push({
            range: method.range,
            kind: "hotfixes",
            targetName: method.name,
            targetQualifier: `${HOST_LANGUAGE}::${resolvedHost}.${method.name}`,
            argumentCount: null,
          });
        }
      }
    }
    // Protocol send/handle anchors (`sends_proto` / `handles_proto`)
    if (
      protoSenders.has(fullTargetName) ||
      protoSenders.has(target.name) ||
      (target.qualifier !== null && protoSenders.has(target.qualifier))
    ) {
      const protoAnchor = extractProtoAnchor(values[0]);
      if (protoAnchor !== null) {
        references.push({
          range,
          kind: "sends_proto",
          targetName: protoAnchor,
          targetQualifier: `proto::${protoAnchor}`,
          argumentCount: null,
        });
      }
    } else if (
      protoHandlers.has(fullTargetName) ||
      protoHandlers.has(target.name) ||
      (target.qualifier !== null && protoHandlers.has(target.qualifier))
    ) {
      const protoAnchor = extractProtoAnchor(values[0]);
      if (protoAnchor !== null) {
        references.push({
          range,
          kind: "handles_proto",
          targetName: protoAnchor,
          targetQualifier: `proto::${protoAnchor}`,
          argumentCount: null,
        });
      }
    }
    // Configuration table read anchors (`reads_config`)
    const configTable = extractConfigTableFromCall(target, values, configReaders);
    if (configTable !== null) {
      references.push({
        range,
        kind: "reads_config",
        targetName: configTable,
        targetQualifier: `config::${configTable}`,
        argumentCount: null,
      });
    }
    // A call on a value that holds a type of the host is qualified with that
    // type and with the host's language, so it resolves to the C# declaration
    // and never to a Lua table that carries the same name.
    const hostTarget = hostTypes === null ? null : hostTypes.hostTarget(located, target.parts);
    const selfType = hostTarget === null && classNames.size > 0 && target.parts.length === 2 &&
      target.parts[0] === "self" && safeField(node, "name")?.kind() === "method_index_expression"
      ? declaredSelfType(node, classNames, selfTypes) : null;
    references.push({
      range,
      kind: "invoke",
      targetName: target.name,
      targetQualifier: hostTarget === null
        ? selfType === null ? target.qualifier : `lua::${selfType}.${target.name}`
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

/** The function around a node, or null at file level. */
function enclosingFunction(node: SgNode): SgNode | null {
  let fn = node.parent();
  while (fn && !FUNCTION_KINDS.has(String(fn.kind()))) fn = fn.parent();
  return fn;
}

/**
 * The class that `self` is an object of at a node: the table of the method
 * around it, when the file declares that table as a class. A closure keeps
 * the receiver of its method; a function that binds `self` itself has none.
 */
function declaredSelfType(call: SgNode, classes: ReadonlySet<string>, memo: Map<number, string | null>): string | null {
  const fn = enclosingFunction(call);
  if (!fn) return null;
  const key = fn.id();
  if (memo.has(key)) return memo.get(key) ?? null;
  const name = safeField(fn, "name");
  let receiver = name?.kind() === "method_index_expression"
    ? safeField(name, "table")?.text() ?? null
    : declaredSelfType(fn, classes, memo);
  if (receiver && classes.has(receiver)) {
    // A binding in this function may hide self; bindings in other closures do not.
    const rebound = fn.findAll({ rule: { kind: "identifier", regex: "^self$" } }).some((id) => {
      const parent = id.parent();
      if (!parent) return false;
      if (parent.kind() === FUNCTION_DECLARATION_KIND && safeField(parent, "name")?.id() === id.id()) {
        return enclosingFunction(parent)?.id() === key;
      }
      return ["parameters", "variable_list", "for_numeric_clause"].includes(String(parent.kind())) &&
        enclosingFunction(id)?.id() === key;
    });
    if (rebound) receiver = null;
  } else {
    receiver = null;
  }
  memo.set(key, receiver);
  return receiver;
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
    const globalAliases = input.structural?.luaHostAliases;
    const host = mentionsHostTypes(input.source, globalAliases);
    const nodes = locateAll(root, MAY_READ_TABLES.test(input.source)
      ? host ? HOST_TABLES_COLLECT_RULE : TABLES_COLLECT_RULE
      : host ? HOST_COLLECT_RULE : COLLECT_RULE);
    const byKind = groupByKind(nodes);
    const declarations = collectDeclarations(nodes, byKind);
    const built = buildSymbols(input.path, input.source, fileSymbol, declarations);
    const hostTypes = host
      ? readHostTypes(input.source, nodes, functionNames(declarations), globalAliases)
      : null;
    return {
      path: input.path,
      hash: input.hash,
      sourceSize: input.size ?? Buffer.byteLength(input.source, "utf8"),
      sourceMtimeMs: input.mtimeMs ?? 0,
      language: this.id,
      extractorVersion: this.version,
      symbols: built.symbols,
      references: [...built.bases, ...buildReferences(
        input.path,
        fileSymbol,
        built.scopes,
        collectReferences(
          byKind,
          hostTypes,
          new Set(declarations.filter((d) => d.kind === "class").map((d) => d.name)),
          madeTables(declarations),
          input.structural,
        ),
      )],
      diagnostics: parseDiagnostics(input.path, input.source, nodes),
    };
  }
}
