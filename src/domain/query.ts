import type { CuratedGraph, SemanticEdge, SemanticNode } from "./model.js";

export type GraphDirection = "both" | "incoming" | "outgoing";

export interface GraphNeighborhood {
  projectId: string;
  focusNodeId: string | null;
  depth: number;
  direction: GraphDirection;
  nodes: SemanticNode[];
  edges: SemanticEdge[];
}

export interface GraphSearchHit {
  node: SemanticNode;
  score: number;
  matchedFields: string[];
}

export interface CuratedPathNode {
  id: string;
  name: string;
  kind: SemanticNode["kind"];
  locked: boolean;
  summary: string;
  aliases?: string[] | undefined;
  skills?: string[] | undefined;
}

export interface CuratedPathInvariant {
  id: string;
  name: string;
  summary: string;
  locked: boolean;
}

export interface CuratedPathContext {
  nodes: CuratedPathNode[];
  invariants: CuratedPathInvariant[];
  skills: string[];
}

/**
 * Resolves the curated architecture ownership, governing invariants, and bound
 * skills for a set of repository-relative file paths. Returns null when no
 * curated node covers any of the paths so uncurated repositories stay silent.
 */
export function curatedContextForPaths(
  graph: CuratedGraph,
  paths: Iterable<string>,
): CuratedPathContext | null {
  const pathSet = new Set<string>();
  for (const path of paths) {
    const cleaned = path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (cleaned.length > 0) pathSet.add(cleaned);
  }
  if (pathSet.size === 0 || graph.nodes.length === 0) return null;

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const directNodes: SemanticNode[] = [];
  const directIds = new Set<string>();
  for (const node of graph.nodes) {
    if (node.status === "deprecated") continue;
    const matched = node.sources.some((source) => pathSet.has(source.path.replace(/\\/g, "/")));
    if (matched) {
      directNodes.push(node);
      directIds.add(node.id);
    }
  }
  if (directNodes.length === 0) return null;

  const invariantMap = new Map<string, SemanticNode>();
  for (const node of directNodes) {
    if (node.kind === "invariant") invariantMap.set(node.id, node);
  }
  // Collect invariant nodes directly connected to any owning node by an edge.
  for (const edge of graph.edges) {
    if (edge.status === "deprecated") continue;
    if (directIds.has(edge.from)) {
      const target = byId.get(edge.to);
      if (target !== undefined && target.kind === "invariant" && target.status !== "deprecated") {
        invariantMap.set(target.id, target);
      }
    }
    if (directIds.has(edge.to)) {
      const source = byId.get(edge.from);
      if (source !== undefined && source.kind === "invariant" && source.status !== "deprecated") {
        invariantMap.set(source.id, source);
      }
    }
  }

  const skillSet = new Set<string>();
  const collectSkills = (node: SemanticNode): void => {
    for (const skill of node.skills ?? []) {
      const trimmed = skill.trim();
      if (trimmed.length > 0) skillSet.add(trimmed);
    }
  };
  for (const node of directNodes) collectSkills(node);
  for (const inv of invariantMap.values()) collectSkills(inv);

  const nodes: CuratedPathNode[] = directNodes
    .filter((node) => node.kind !== "invariant")
    .sort((left, right) => Number(right.locked) - Number(left.locked) || left.id.localeCompare(right.id))
    .map((node) => ({
      id: node.id,
      name: node.name,
      kind: node.kind,
      locked: node.locked,
      summary: node.summary,
      ...(node.aliases && node.aliases.length > 0 ? { aliases: node.aliases } : {}),
      ...(node.skills && node.skills.length > 0 ? { skills: node.skills } : {}),
    }));

  const invariants: CuratedPathInvariant[] = [...invariantMap.values()]
    .sort((left, right) => Number(right.locked) - Number(left.locked) || left.id.localeCompare(right.id))
    .map((inv) => ({
      id: inv.id,
      name: inv.name,
      summary: inv.summary,
      locked: inv.locked,
    }));

  return {
    nodes,
    invariants,
    skills: [...skillSet].sort(),
  };
}

function edgesFor(
  graph: CuratedGraph,
  nodeId: string,
  direction: GraphDirection,
): SemanticEdge[] {
  return graph.edges.filter((edge) => {
    if (direction === "outgoing") return edge.from === nodeId;
    if (direction === "incoming") return edge.to === nodeId;
    return edge.from === nodeId || edge.to === nodeId;
  });
}

function adjacentNode(edge: SemanticEdge, nodeId: string, direction: GraphDirection): string | null {
  if (direction === "outgoing") return edge.from === nodeId ? edge.to : null;
  if (direction === "incoming") return edge.to === nodeId ? edge.from : null;
  if (edge.from === nodeId) return edge.to;
  if (edge.to === nodeId) return edge.from;
  return null;
}

export function graphNeighborhood(
  graph: CuratedGraph,
  focusNodeId: string | null = null,
  depth = 1,
  direction: GraphDirection = "both",
): GraphNeighborhood {
  const safeDepth = Math.max(0, Math.floor(depth));
  if (focusNodeId === null) {
    return {
      projectId: graph.projectId,
      focusNodeId,
      depth: safeDepth,
      direction,
      nodes: [...graph.nodes].sort((left, right) => left.id.localeCompare(right.id)),
      edges: [...graph.edges].sort((left, right) => left.id.localeCompare(right.id)),
    };
  }
  if (!graph.nodes.some((node) => node.id === focusNodeId)) {
    throw new Error(`No curated node has ID ${focusNodeId}.`);
  }

  const selected = new Set<string>([focusNodeId]);
  let frontier = new Set<string>([focusNodeId]);
  for (let level = 0; level < safeDepth; level += 1) {
    const next = new Set<string>();
    for (const nodeId of frontier) {
      for (const edge of edgesFor(graph, nodeId, direction)) {
        const adjacent = adjacentNode(edge, nodeId, direction);
        if (adjacent !== null && !selected.has(adjacent)) {
          selected.add(adjacent);
          next.add(adjacent);
        }
      }
    }
    if (next.size === 0) break;
    frontier = next;
  }

  return {
    projectId: graph.projectId,
    focusNodeId,
    depth: safeDepth,
    direction,
    nodes: graph.nodes
      .filter((node) => selected.has(node.id))
      .sort((left, right) => left.id.localeCompare(right.id)),
    edges: graph.edges
      .filter((edge) => selected.has(edge.from) && selected.has(edge.to))
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function normalizedWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean);
}

function normalizedSearchTerm(value: string): string {
  if (
    value.length > 4 &&
    value.endsWith("s") &&
    !value.endsWith("ss") &&
    !value.endsWith("us") &&
    !value.endsWith("is")
  ) {
    return value.slice(0, -1);
  }
  return value;
}

function includes(text: string, query: string): boolean {
  return text.toLowerCase().includes(query);
}

export function searchGraph(
  graph: CuratedGraph,
  query: string,
  limit = 10,
): GraphSearchHit[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const terms = [...new Set(normalizedWords(normalized).map(normalizedSearchTerm))];
  const documents = graph.nodes.map((node) => ({
    node,
    id: node.id.toLowerCase(),
    name: node.name.toLowerCase(),
    kind: node.kind.toLowerCase(),
    summary: node.summary.toLowerCase(),
    tags: node.tags.map((tag) => tag.toLowerCase()),
    aliases: (node.aliases ?? []).map((alias) => alias.toLowerCase()),
    sources: node.sources.map((source) => source.path.toLowerCase()),
  }));
  const documentFrequency = new Map(
    terms.map((term) => [
      term,
      documents.filter((document) =>
        document.id.includes(term) ||
        document.name.includes(term) ||
        document.kind.includes(term) ||
        document.summary.includes(term) ||
        document.tags.some((tag) => tag.includes(term)) ||
        document.aliases.some((alias) => alias.includes(term)) ||
        document.sources.some((source) => source.includes(term)),
      ).length,
    ]),
  );
  const idf = new Map(
    terms.map((term) => [
      term,
      Math.log((documents.length + 1) / ((documentFrequency.get(term) ?? 0) + 1)) + 1,
    ]),
  );
  const searchableTerms = terms.filter((term) => (documentFrequency.get(term) ?? 0) > 0);
  const totalQueryWeight = searchableTerms.reduce(
    (total, term) => total + (idf.get(term) ?? 1),
    0,
  );
  const hits: GraphSearchHit[] = [];

  for (const document of documents) {
    let score = 0;
    const fields = new Set<string>();
    const matchedTerms = new Set<string>();
    if (document.id === normalized || document.name === normalized) {
      score += 100;
      fields.add(document.id === normalized ? "id" : "name");
    } else if (document.aliases.some((alias) => alias === normalized)) {
      score += 90;
      fields.add("aliases");
    } else {
      if (document.id.includes(normalized)) {
        score += 35;
        fields.add("id");
      }
      if (document.name.includes(normalized)) {
        score += 45;
        fields.add("name");
      }
      if (document.aliases.some((alias) => alias.includes(normalized))) {
        score += 42;
        fields.add("aliases");
      }
    }

    for (const term of terms) {
      const weight = idf.get(term) ?? 1;
      let matched = false;
      if (document.name.includes(term)) {
        score += 12 * weight;
        fields.add("name");
        matched = true;
      }
      if (document.aliases.some((alias) => includes(alias, term))) {
        score += 14 * weight;
        fields.add("aliases");
        matched = true;
      }
      if (document.id.includes(term)) {
        score += 8 * weight;
        fields.add("id");
        matched = true;
      }
      if (document.tags.some((tag) => includes(tag, term))) {
        score += 9 * weight;
        fields.add("tags");
        matched = true;
      }
      if (includes(document.summary, term)) {
        score += 4 * weight;
        fields.add("summary");
        matched = true;
      }
      if (document.sources.some((source) => includes(source, term))) {
        score += 6 * weight;
        fields.add("sources");
        matched = true;
      }
      if (document.kind.includes(term)) {
        score += 3 * weight;
        fields.add("kind");
        matched = true;
      }
      if (matched) matchedTerms.add(term);
    }
    if (matchedTerms.size > 0 && totalQueryWeight > 0) {
      const matchedWeight = [...matchedTerms].reduce(
        (total, term) => total + (idf.get(term) ?? 1),
        0,
      );
      score += (matchedWeight / totalQueryWeight) * 20;
      if (terms.length > 1 && matchedTerms.size === terms.length) score += 12;
    }

    if (score > 0) {
      hits.push({
        node: document.node,
        score: Number(score.toFixed(3)),
        matchedFields: [...fields].sort(),
      });
    }
  }

  return hits
    .sort((left, right) => right.score - left.score || left.node.id.localeCompare(right.node.id))
    .slice(0, Math.max(1, Math.floor(limit)));
}
