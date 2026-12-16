import type { StructuralSymbol, StructuralTrace } from "../domain/structural.js";
import { readVerifiedSource } from "../infrastructure/source-cache.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import { isCallableKind } from "../structural/queries.js";
import { isStaleSourceError } from "./structural-grep.js";

interface RelatedSource {
  symbol: string;
  lines: [number, number];
  text: string;
}

/** Source clues for a name assembled at runtime. Only the call at site is a resolved edge. */
export interface DispatchEvidence {
  site: { symbol: string; line: number; text: string };
  target: RelatedSource;
  quotedMembers: RelatedSource[];
}

function excerpt(symbol: StructuralSymbol, lines: string[]): RelatedSource {
  const { startLine, endLine } = symbol.span;
  return {
    symbol: symbol.id,
    lines: [startLine, endLine],
    text: lines.slice(startLine - 1, endLine).join("\n"),
  };
}

/**
 * A method such as finish_42 can be chosen by name instead of called.
 * Look for a call such as register(42) in the same owner. It qualifies
 * only when the resolved implementation contains the literal "finish_".
 * Use spare source space and leave the graph and focus unchanged.
 */
export async function dispatchEvidence(
  root: string,
  index: StructuralIndexReader,
  trace: StructuralTrace,
  hashes: ReadonlyMap<string, string>,
  room: number,
): Promise<DispatchEvidence | undefined> {
  if (room < 64 || trace.direction === "outgoing" || !trace.depth) return undefined;
  const focus = trace.focus.find(s => s.kind === "method" && s.parentId && /^[a-zA-Z_]\w*_\d{2,12}$/.test(s.name));
  if (!focus || trace.edges.some(e => e.to === focus.id && (e.kind === "call" || e.kind === "invoke"))) return undefined;
  const hash = hashes.get(focus.path);
  if (!hash) return undefined;
  const at = focus.name.lastIndexOf("_") + 1;
  const prefix = focus.name.slice(0, at);
  const id = focus.name.slice(at);
  const call = new RegExp("\\b([a-zA-Z_]\\w*)\\s*\\(\\s*" + id + "\\s*[,)]");
  const buildsName = new RegExp("([\"'])" + prefix + "\\1\\s*(?:\\.\\.|\\+)");
  try {
    const file = (await readVerifiedSource(root, focus.path, hash)).split(/\r?\n/);
    if (file.length > 12_000) return undefined;
    const matches = new Map<number, string>();
    for (const [i, line] of file.entries()) {
      if (line.length > 240 || /^\s*(?:--|\/\/|#|\/\*|\*)/.test(line)) continue;
      const name = call.exec(line)?.[1];
      if (name) matches.set(i + 1, name);
      if (matches.size > 8) return undefined;
    }
    if (!matches.size) return undefined;
    const sites = [...matches.keys()];
    const picks = index.snapshot(() => {
      if (index.file(focus.path)?.hash !== hash) return [];
      const owners = index.symbolsInFile(focus.path).filter(s =>
        s.parentId === focus.parentId && isCallableKind(s.kind) &&
        sites.some(n => n >= s.span.startLine && n <= s.span.endLine));
      const edges = index.edgesFrom(owners.map(s => s.id)).filter(e =>
        (e.kind === "call" || e.kind === "invoke") && matches.has(e.line));
      if (edges.length > 6) return [];
      const targets = index.symbolsById(edges.map(e => e.to));
      return edges.flatMap(e => {
        const target = targets.get(e.to);
        if (!target || matches.get(e.line) !== target.name || target.span.endLine - target.span.startLine > 40) return [];
        const targetHash = index.file(target.path)?.hash;
        return targetHash ? [{ target, targetHash, edge: e }] : [];
      });
    });
    const shown = new Set(trace.symbols.map(s => s.id));
    for (const { target, targetHash, edge } of picks) {
      if (shown.has(target.id)) continue;
      const lines = (await readVerifiedSource(root, target.path, targetHash)).split(/\r?\n/);
      const body = excerpt(target, lines);
      const text = file[edge.line - 1] ?? "";
      if (body.text.length + text.length > room) continue;
      const code = body.text.split("\n").filter(s => !/^\s*(?:\/\/|--|#|\/\*|\*)/.test(s)).join("\n");
      if (!buildsName.test(code)) continue;
      const literals = new Set([...code.matchAll(/(["'])([a-zA-Z_]\w*)\1/g)].map(m => m[2]));
      room -= text.length + body.text.length;
      const quotedMembers: RelatedSource[] = [];
      const members = index.snapshot(() =>
        index.file(target.path)?.hash === targetHash ? index.symbolsInFile(target.path) : []);
      const stem = prefix.slice(0, -1).toLowerCase();
      for (const s of members) {
        if (!isCallableKind(s.kind) || !target.parentId || s.parentId !== target.parentId || !literals.has(s.name) ||
          !s.name.toLowerCase().includes(stem) || shown.has(s.id) ||
          s.id === target.id || s.span.endLine - s.span.startLine > 20) continue;
        const quoted = excerpt(s, lines);
        if (quoted.text.length > room) continue;
        quotedMembers.push(quoted);
        room -= quoted.text.length;
        if (quotedMembers.length >= 3) break;
      }
      return { site: { symbol: edge.from, line: edge.line, text }, target: body, quotedMembers };
    }
  } catch (error) {
    if (!isStaleSourceError(error)) throw error;
  }
  return undefined;
}
