import type { Range, SgNode } from "@ast-grep/napi";

/**
 * A syntax node with its kind and range read once. Each of those reads crosses
 * into native code, so extractors read them when nodes are collected and reuse
 * the values for sorting, scoping, spans, and positions.
 */
export interface LocatedNode {
  node: SgNode;
  kind: string;
  range: Range;
}

const ERROR_KIND = "ERROR";

/** Nodes of a kind, those with a text, or those of a kind that have it. */
export type NodeMatcher = { kind: string } | { regex: string } | { kind: string; regex: string };

/**
 * A rule matching every listed kind, and every further matcher, in one walk
 * of the tree. With `withIssues` it also matches parse errors and zero-length
 * nodes, which is how a missing syntax element appears in the tree.
 */
export function collectRule(
  kinds: readonly string[],
  withIssues: boolean,
  further: readonly NodeMatcher[] = [],
) {
  const matchers: NodeMatcher[] = [...kinds.map((kind) => ({ kind })), ...further];
  if (withIssues) matchers.push({ kind: ERROR_KIND }, { regex: "^$" });
  return { rule: { any: matchers } };
}

/** Every node the rule matches, in document order. */
export function locateAll(root: SgNode, rule: ReturnType<typeof collectRule>): LocatedNode[] {
  return root.findAll(rule).map((node) => ({
    node,
    kind: String(node.kind()),
    range: node.range(),
  }));
}

export function groupByKind(nodes: readonly LocatedNode[]): Map<string, LocatedNode[]> {
  const byKind = new Map<string, LocatedNode[]>();
  for (const located of nodes) {
    const group = byKind.get(located.kind);
    if (group === undefined) byKind.set(located.kind, [located]);
    else group.push(located);
  }
  return byKind;
}

/**
 * Parse errors and missing elements among nodes collected in document order.
 * A node inside an earlier issue is not reported again, and `ignoredEmptyKinds`
 * names kinds that are legitimately empty.
 */
export function parseIssues(
  nodes: readonly LocatedNode[],
  ignoredEmptyKinds: ReadonlySet<string>,
): LocatedNode[] {
  const issues: LocatedNode[] = [];
  const issueIds = new Set<number>();
  for (const located of nodes) {
    const empty = located.range.start.index === located.range.end.index;
    const missing = empty && !ignoredEmptyKinds.has(located.kind);
    if (located.kind !== ERROR_KIND && !missing) continue;
    if (
      issues.length > 0 &&
      located.node.ancestors().some((ancestor) => issueIds.has(ancestor.id()))
    ) {
      continue;
    }
    issues.push(located);
    issueIds.add(located.node.id());
  }
  return issues;
}

export interface OffsetScope {
  startOffset: number;
  endOffset: number;
}

export interface ScopeCursor<T extends OffsetScope> {
  nextScope: number;
  active: T[];
}

/**
 * The innermost scope containing a range. `scopes` are ordered by start, and
 * ranges must be asked for in start order so the cursor only moves forward.
 * Among open scopes it picks the latest start, then the earliest end, then the
 * first one opened.
 */
export function innermostOpenScope<T extends OffsetScope>(
  scopes: readonly T[],
  cursor: ScopeCursor<T>,
  start: number,
  end: number,
): T | undefined {
  while (
    cursor.nextScope < scopes.length &&
    (scopes[cursor.nextScope]?.startOffset ?? Number.POSITIVE_INFINITY) <= start
  ) {
    const scope = scopes[cursor.nextScope];
    if (scope !== undefined) cursor.active.push(scope);
    cursor.nextScope += 1;
  }
  cursor.active = cursor.active.filter((scope) => scope.endOffset >= end);
  let innermost: T | undefined;
  for (const scope of cursor.active) {
    if (scope.startOffset > start) continue;
    if (
      innermost === undefined ||
      scope.startOffset > innermost.startOffset ||
      (scope.startOffset === innermost.startOffset && scope.endOffset < innermost.endOffset)
    ) {
      innermost = scope;
    }
  }
  return innermost;
}

/**
 * For nodes in document order, the nearest enclosing node among those whose
 * kind is in `containerKinds`, or null. It replaces walking each node's
 * ancestors when the containers were already collected.
 */
export function nearestContainers(
  nodes: readonly LocatedNode[],
  containerKinds: ReadonlySet<string>,
): Map<LocatedNode, LocatedNode | null> {
  const nearest = new Map<LocatedNode, LocatedNode | null>();
  const open: LocatedNode[] = [];
  for (const located of nodes) {
    while (open.length > 0) {
      const top = open[open.length - 1];
      if (
        top !== undefined &&
        top.range.start.index <= located.range.start.index &&
        top.range.end.index >= located.range.end.index
      ) {
        break;
      }
      open.pop();
    }
    nearest.set(located, open[open.length - 1] ?? null);
    if (containerKinds.has(located.kind)) open.push(located);
  }
  return nearest;
}
