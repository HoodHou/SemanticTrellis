import type { SgNode } from "@ast-grep/napi";
import { nearestContainers, type LocatedNode } from "../ast-grep-nodes.js";

/**
 * Which host type a Lua value is, as far as one file says.
 *
 * Lua that runs inside a C# host reaches the host's types through one global
 * table: `CS.Game.Host.Api` is the C# type `Game.Host.Api`. Code rarely calls
 * through the full path. It keeps the type in a local, in a field of a module
 * table, or behind a function that returns it, and calls through that. This
 * module follows those three within a file, so that a call on such a value can
 * be qualified with the type and resolved like any other qualified call.
 *
 * It is a reading of the text, not an evaluation of the program. A name counts
 * as a host type only when every value the file gives it is the same type or
 * nothing (`nil` or `false`); anything else makes it unknown.
 *
 * A global variable is not followed. Any file may assign it, and a project
 * often gives one name to a host type and to a Lua table that stands in for
 * it; one file cannot say which a call will meet.
 */

/** The global table through which xLua exposes the types of its C# host. */
const HOST_ROOT = "CS";
/** The language of the host, as a qualifier names it for the resolver. */
export const HOST_LANGUAGE = "cs";
const HOST_MENTION = /\bCS\s*\./;

/** Kinds read only in a file that mentions the host; they are frequent and cost a range read each. */
export const HOST_ANALYSIS_KINDS = [
  "return_statement",
  "for_numeric_clause",
  "for_generic_clause",
  "variable_declaration",
];

const FUNCTION_KINDS = new Set(["function_declaration", "function_definition"]);
const ASSIGNMENT_KIND = "assignment_statement";
const RETURN_KIND = "return_statement";
const DECLARATION_KIND = "variable_declaration";
const LOOP_CLAUSE_KINDS = new Set(["for_numeric_clause", "for_generic_clause"]);

// How often the bindings are computed again from the previous result. A type
// kept in a field behind two functions needs six rounds; more means a file
// that passes values around in a circle, and is left as it then stands.
const MAX_ROUNDS = 10;
const MAX_EXPRESSION_DEPTH = 12;

/** Most files cannot name a host type at all and are not analysed. */
export function mentionsHostTypes(
  source: string,
  globalAliases?: Readonly<Record<string, string>>,
): boolean {
  if (HOST_MENTION.test(source)) return true;
  if (globalAliases === undefined) return false;
  for (const alias of Object.keys(globalAliases)) {
    if (alias.length > 0 && source.includes(alias)) return true;
  }
  return false;
}

const NOTHING = Symbol("nothing");
const UNKNOWN = Symbol("unknown");
/** A dotted path below the host root (the root itself is ""), nothing, or unknown. */
type Value = string | typeof NOTHING | typeof UNKNOWN;

type Expression =
  | { kind: "name"; name: string }
  | { kind: "member"; table: Expression; field: string; path: string | null }
  | { kind: "and"; right: Expression }
  | { kind: "or"; left: Expression; right: Expression }
  | { kind: "call"; callee: Expression; name: string | null }
  | { kind: "nothing" }
  | { kind: "unknown" };

const UNKNOWN_EXPRESSION: Expression = { kind: "unknown" };

function safeField(node: SgNode, name: string): SgNode | null {
  try {
    return node.field(name);
  } catch {
    return null;
  }
}

function pathOf(expression: Expression): string | null {
  if (expression.kind === "name") return expression.name;
  return expression.kind === "member" ? expression.path : null;
}

function member(table: Expression, field: string): Expression {
  const tablePath = pathOf(table);
  return { kind: "member", table, field, path: tablePath === null ? null : `${tablePath}.${field}` };
}

/** The expression for a chain of names such as `Module.cached.Api`. */
function chain(parts: readonly string[]): Expression {
  let expression: Expression = { kind: "name", name: parts[0] ?? "" };
  for (let index = 1; index < parts.length; index += 1) {
    expression = member(expression, parts[index] ?? "");
  }
  return expression;
}

function readExpression(node: SgNode | null, depth = 0): Expression {
  if (node === null || depth > MAX_EXPRESSION_DEPTH) return UNKNOWN_EXPRESSION;
  const kind = String(node.kind());
  if (kind === "identifier") return { kind: "name", name: node.text().trim() };
  if (kind === "nil" || kind === "false") return { kind: "nothing" };
  if (kind === "dot_index_expression" || kind === "method_index_expression") {
    const field = safeField(node, kind === "dot_index_expression" ? "field" : "method")?.text().trim();
    if (!field) return UNKNOWN_EXPRESSION;
    return member(readExpression(safeField(node, "table"), depth + 1), field);
  }
  if (kind === "parenthesized_expression") {
    return readExpression(node.children().find((child) => child.isNamed()) ?? null, depth + 1);
  }
  if (kind === "binary_expression") {
    const operator = String(safeField(node, "operator")?.kind() ?? "");
    if (operator === "and") {
      return { kind: "and", right: readExpression(safeField(node, "right"), depth + 1) };
    }
    if (operator === "or") {
      return {
        kind: "or",
        left: readExpression(safeField(node, "left"), depth + 1),
        right: readExpression(safeField(node, "right"), depth + 1),
      };
    }
    return UNKNOWN_EXPRESSION;
  }
  if (kind === "function_call") {
    const callee = readExpression(safeField(node, "name"), depth + 1);
    return { kind: "call", callee, name: pathOf(callee) };
  }
  return UNKNOWN_EXPRESSION;
}

/** A function of the file, or null for code outside every function. */
type Scope = LocatedNode | null;

interface Assignment {
  scope: Scope;
  local: boolean;
  target: Expression;
  /** Null when the statement gives the target no single value, as with too few values. */
  value: Expression | null;
}

interface Environment {
  /** The value of each local, by the function that declares it. */
  locals: Map<Scope, Map<string, Value>>;
  /** The value of each field of a table, by its dotted path. */
  fields: Map<string, Value>;
  /** What each named function returns. */
  returns: Map<string, Value>;
}

function emptyEnvironment(): Environment {
  return { locals: new Map(), fields: new Map(), returns: new Map() };
}

/** What a name holds after one more value is given to it. */
function merged(known: Value | undefined, value: Value): Value {
  if (known === undefined || known === NOTHING) return value;
  if (value === NOTHING || known === value) return known;
  return UNKNOWN;
}

function bind(map: Map<string, Value>, name: string, value: Value): void {
  map.set(name, merged(map.get(name), value));
}

function sameValues(left: ReadonlyMap<string, Value>, right: ReadonlyMap<string, Value>): boolean {
  if (left.size !== right.size) return false;
  for (const [name, value] of left) {
    if (right.get(name) !== value) return false;
  }
  return true;
}

function sameEnvironment(left: Environment, right: Environment): boolean {
  if (!sameValues(left.fields, right.fields) || !sameValues(left.returns, right.returns)) return false;
  if (left.locals.size !== right.locals.size) return false;
  for (const [scope, values] of left.locals) {
    const other = right.locals.get(scope);
    if (other === undefined || !sameValues(values, other)) return false;
  }
  return true;
}

export interface HostTypes {
  /**
   * The qualified name in the host of what a call calls, for a call written
   * as the given chain of names, the last of which is the function called;
   * null when the call is not known to go into the host.
   */
  hostTarget(call: LocatedNode, parts: readonly string[]): string | null;
  /**
   * The qualified host type name that an expression chain names (for example
   * `CS.Game.BattleUnit` or a local/global alias holding it), or null.
   */
  hostValue(call: LocatedNode, parts: readonly string[]): string | null;
}

/**
 * Reads which names of a file hold host types.
 *
 * `nodes` are the collected nodes of the file in document order, with the
 * kinds of `HOST_ANALYSIS_KINDS` among them. `functionNames` gives the dotted
 * name of each function that has one. Optional `globalAliases` map project-wide
 * Lua globals (such as `NetMgr` -> `"Game.NetManager"`) to C# host types.
 */
export function readHostTypes(
  source: string,
  nodes: readonly LocatedNode[],
  functionNames: ReadonlyMap<LocatedNode, string>,
  globalAliases?: Readonly<Record<string, string>>,
): HostTypes {
  const enclosing = nearestContainers(
    nodes.filter((located) =>
      FUNCTION_KINDS.has(located.kind) ||
      located.kind === ASSIGNMENT_KIND ||
      located.kind === RETURN_KIND ||
      located.kind === DECLARATION_KIND ||
      located.kind === "function_call" ||
      LOOP_CLAUSE_KINDS.has(located.kind)),
    FUNCTION_KINDS,
  );
  const scopeOf = (located: LocatedNode): Scope => enclosing.get(located) ?? null;

  // The table a method belongs to, which is what `self` is inside it.
  const selfTables = new Map<Scope, string | null>();
  const selfTable = (scope: Scope): string | null => {
    if (scope === null) return null;
    let table = selfTables.get(scope);
    if (table === undefined) {
      const name = functionNames.get(scope);
      const dot = name === undefined ? -1 : name.lastIndexOf(".");
      table = dot > 0 ? (name ?? "").slice(0, dot) : selfTable(scopeOf(scope));
      selfTables.set(scope, table);
    }
    return table;
  };
  /** A dotted path with `self` replaced by the table of the enclosing method. */
  const tablePath = (path: string, scope: Scope): string | null => {
    if (path !== "self" && !path.startsWith("self.")) return path;
    const table = selfTable(scope);
    return table === null ? null : `${table}${path.slice("self".length)}`;
  };

  // Names that a function declares itself: locals, parameters, loop variables.
  const declared = new Map<Scope, Set<string>>();
  const declare = (scope: Scope, name: string): void => {
    let names = declared.get(scope);
    if (names === undefined) {
      names = new Set();
      declared.set(scope, names);
    }
    names.add(name);
  };
  // Parameters and loop variables hold what a caller or a table gives them.
  const opaque: Array<{ scope: Scope; name: string }> = [];
  const assignments: Assignment[] = [];
  const returns: Array<{ function: LocatedNode; value: Expression | null }> = [];

  for (const located of nodes) {
    if (FUNCTION_KINDS.has(located.kind)) {
      for (const parameter of safeField(located.node, "parameters")?.children() ?? []) {
        if (parameter.kind() !== "identifier") continue;
        const name = parameter.text().trim();
        declare(located, name);
        opaque.push({ scope: located, name });
      }
      // `local function name` declares a local that is a function, not a type.
      const name = functionNames.get(located);
      if (name !== undefined && !name.includes(".")) {
        const scope = scopeOf(located);
        if (source.slice(Math.max(0, located.range.start.index), located.range.start.index + 5) === "local") {
          declare(scope, name);
          opaque.push({ scope, name });
        }
      }
      continue;
    }
    if (LOOP_CLAUSE_KINDS.has(located.kind)) {
      const scope = scopeOf(located);
      const first = located.node.children().find((child) => child.isNamed());
      const names = first?.kind() === "variable_list"
        ? first.children().filter((child) => child.kind() === "identifier")
        : first?.kind() === "identifier" ? [first] : [];
      for (const variable of names) {
        const name = variable.text().trim();
        declare(scope, name);
        opaque.push({ scope, name });
      }
      continue;
    }
    if (located.kind === RETURN_KIND) {
      const scope = scopeOf(located);
      if (scope === null) continue;
      const values = located.node.children()
        .find((child) => child.kind() === "expression_list")
        ?.children()
        .filter((child) => child.isNamed()) ?? [];
      returns.push({
        function: scope,
        // A bare `return` gives nothing; several values are followed for the first only.
        value: values.length === 0 ? { kind: "nothing" } : readExpression(values[0] ?? null),
      });
      continue;
    }
    if (located.kind === DECLARATION_KIND) {
      // `local name` without a value: the name is declared with nothing in it.
      // With a value the declaration holds an assignment, which is read below.
      const names = located.node.children().find((child) => child.kind() === "variable_list");
      if (names === undefined) continue;
      const scope = scopeOf(located);
      for (const variable of names.children()) {
        if (variable.kind() !== "identifier") continue;
        const name = variable.text().trim();
        declare(scope, name);
        assignments.push({ scope, local: true, target: { kind: "name", name }, value: { kind: "nothing" } });
      }
      continue;
    }
    if (located.kind !== ASSIGNMENT_KIND) continue;
    const scope = scopeOf(located);
    const lists = located.node.children();
    const targets = lists.find((child) => child.kind() === "variable_list")
      ?.children().filter((child) => child.isNamed() && child.kind() !== "attribute") ?? [];
    const values = lists.find((child) => child.kind() === "expression_list")
      ?.children().filter((child) => child.isNamed()) ?? [];
    // `local name = ...` is the assignment inside a declaration that starts with `local`.
    const local = /\blocal\s+$/.test(
      source.slice(Math.max(0, located.range.start.index - 16), located.range.start.index),
    );
    targets.forEach((targetNode, index) => {
      const target = readExpression(targetNode);
      if (target.kind === "name" && local) declare(scope, target.name);
      const valueNode = values[index];
      assignments.push({
        scope,
        local,
        target,
        // A target without a value of its own gets what a call returned
        // beyond its first result, or nothing; neither is followed.
        value: valueNode === undefined ? null : readExpression(valueNode),
      });
    });
  }

  const evaluate = (expression: Expression, scope: Scope, environment: Environment): Value => {
    switch (expression.kind) {
      case "nothing":
        return NOTHING;
      case "unknown":
        return UNKNOWN;
      case "name": {
        for (let current = scope; ; current = scopeOf(current)) {
          const value = environment.locals.get(current)?.get(expression.name);
          if (value !== undefined) return value;
          if (declared.get(current)?.has(expression.name)) return UNKNOWN;
          if (current === null) break;
        }
        // Configured global host aliases (for example `NetMgr -> Game.NetManager`).
        if (expression.name === HOST_ROOT) return "";
        const aliased = globalAliases?.[expression.name];
        return typeof aliased === "string" && aliased.trim().length > 0
          ? aliased.trim().replace(/^CS\./, "")
          : UNKNOWN;
      }
      case "member": {
        const table = evaluate(expression.table, scope, environment);
        if (typeof table === "string") {
          return table === "" ? expression.field : `${table}.${expression.field}`;
        }
        const path = expression.path === null ? null : tablePath(expression.path, scope);
        return path === null ? UNKNOWN : environment.fields.get(path) ?? UNKNOWN;
      }
      case "and":
        // `guard and value` is the value, or something false when the guard fails.
        return evaluate(expression.right, scope, environment);
      case "or":
        return merged(
          evaluate(expression.left, scope, environment),
          evaluate(expression.right, scope, environment),
        );
      case "call": {
        const callee = evaluate(expression.callee, scope, environment);
        // Calling a host type constructs a value of it. Calling a host method
        // gives a path that names no type, so nothing resolves through it.
        if (typeof callee === "string" && callee !== "") return callee;
        const name = expression.name === null ? null : tablePath(expression.name, scope);
        return name === null ? UNKNOWN : environment.returns.get(name) ?? UNKNOWN;
      }
    }
  };

  const round = (previous: Environment): Environment => {
    const next = emptyEnvironment();
    const localsOf = (scope: Scope): Map<string, Value> => {
      let values = next.locals.get(scope);
      if (values === undefined) {
        values = new Map();
        next.locals.set(scope, values);
      }
      return values;
    };
    for (const { scope, name } of opaque) localsOf(scope).set(name, UNKNOWN);
    for (const assignment of assignments) {
      const value = assignment.value === null
        ? UNKNOWN
        : evaluate(assignment.value, assignment.scope, previous);
      const target = assignment.target;
      if (target.kind === "name") {
        if (assignment.local) {
          bind(localsOf(assignment.scope), target.name, value);
          continue;
        }
        // An assignment without `local` writes the local of an enclosing
        // function when there is one, and a global otherwise.
        for (let current = assignment.scope; ; current = scopeOf(current)) {
          if (declared.get(current)?.has(target.name)) {
            bind(localsOf(current), target.name, value);
            break;
          }
          if (current === null) break;
        }
        continue;
      }
      if (target.kind !== "member" || target.path === null) continue;
      const path = tablePath(target.path, assignment.scope);
      if (path !== null) bind(next.fields, path, value);
    }
    for (const returned of returns) {
      const name = functionNames.get(returned.function);
      if (name === undefined) continue;
      bind(
        next.returns,
        name,
        returned.value === null ? UNKNOWN : evaluate(returned.value, returned.function, previous),
      );
    }
    return next;
  };

  let environment = emptyEnvironment();
  for (let count = 0; count < MAX_ROUNDS; count += 1) {
    const next = round(environment);
    const settled = sameEnvironment(environment, next);
    environment = next;
    if (settled) break;
  }

  return {
    hostTarget(call, parts) {
      if (parts.length < 2) return null;
      const value = evaluate(chain(parts.slice(0, -1)), scopeOf(call), environment);
      if (typeof value !== "string") return null;
      const name = parts.at(-1) ?? "";
      // A type directly under the root is in no namespace.
      return value === "" ? name : `${value}.${name}`;
    },
    hostValue(call, parts) {
      if (parts.length === 0) return null;
      const value = evaluate(chain(parts), scopeOf(call), environment);
      return typeof value === "string" && value.length > 0 ? value : null;
    },
  };
}
