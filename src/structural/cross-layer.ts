import { posix } from "node:path";
import type {
  FileContribution,
  StructuralReference,
  StructuralSymbol,
} from "../domain/structural.js";

const CATALOG_KINDS = new Set<StructuralSymbol["kind"]>([
  "heading",
  "sheet",
  "table",
  "module",
  "field",
  "variable",
]);
const STOP_NAMES = new Set([
  "content",
  "data",
  "field",
  "id",
  "item",
  "key",
  "name",
  "record",
  "records",
  "row",
  "rows",
  "schema",
  "sheet",
  "table",
  "type",
  "value",
]);

/** Names that uniquely identify one document path or one document symbol. */
export type CrossLayerCatalog = ReadonlyMap<string, string>;

export interface CatalogDocument {
  path: string;
  symbols: Iterable<Pick<StructuralSymbol, "kind" | "name" | "qualifiedName">>;
}

function addUnique(names: Map<string, Set<string>>, key: string, canonical: string): void {
  const values = names.get(key) ?? new Set<string>();
  values.add(canonical);
  names.set(key, values);
}

/**
 * Builds the catalog from the document contributions, one document at a time.
 * Only unambiguous names are kept.
 */
export function buildCrossLayerCatalog(documents: Iterable<CatalogDocument>): CrossLayerCatalog {
  const names = new Map<string, Set<string>>();
  for (const document of documents) {
    addUnique(names, document.path, document.path);
    for (const symbol of document.symbols) {
      if (!CATALOG_KINDS.has(symbol.kind)) continue;
      if (symbol.name.length < 3 || STOP_NAMES.has(symbol.name.toLowerCase())) continue;
      if (symbol.kind === "field" && symbol.name.length < 4) continue;
      addUnique(names, symbol.name, symbol.qualifiedName);
      if (symbol.qualifiedName !== symbol.name) {
        addUnique(names, symbol.qualifiedName, symbol.qualifiedName);
      }
    }
  }
  const catalog = new Map<string, string>();
  for (const [key, values] of names) {
    if (values.size === 1) {
      const canonical = [...values][0];
      if (canonical !== undefined) catalog.set(key, canonical);
    }
  }
  return catalog;
}

function catalogKey(raw: string, fromPath: string, catalog: CrossLayerCatalog): string | null {
  const normalized = raw.replace(/\\/g, "/").trim();
  if (normalized.length < 3 || normalized.length > 240 || normalized.includes("${")) return null;
  const candidates = [normalized];
  if (normalized.startsWith("./") || normalized.startsWith("../")) {
    const hashIndex = normalized.indexOf("#");
    const pathPart = hashIndex >= 0 ? normalized.slice(0, hashIndex) : normalized;
    const anchor = hashIndex >= 0 ? normalized.slice(hashIndex) : "";
    const joined = posix.normalize(posix.join(posix.dirname(fromPath), pathPart));
    if (!joined.startsWith("../")) candidates.push(`${joined}${anchor}`);
  }
  for (const candidate of candidates) {
    const canonical = catalog.get(candidate);
    if (canonical !== undefined) return canonical;
  }
  return null;
}

function ownerAt(contribution: FileContribution, line: number): string {
  const containing = contribution.symbols.filter((symbol) =>
    symbol.kind !== "file" &&
    symbol.span.startLine <= line &&
    symbol.span.endLine >= line,
  );
  containing.sort((left, right) =>
    (left.span.endLine - left.span.startLine) - (right.span.endLine - right.span.startLine) ||
    left.id.localeCompare(right.id),
  );
  return containing[0]?.id ?? `${contribution.path}#file`;
}

function sameReferences(left: StructuralReference[], right: StructuralReference[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const before = left[index];
    const after = right[index];
    if (
      before === undefined ||
      after === undefined ||
      before.id !== after.id ||
      before.kind !== after.kind ||
      before.targetName !== after.targetName ||
      before.ownerSymbolId !== after.ownerSymbolId ||
      before.line !== after.line
    ) {
      return false;
    }
  }
  return true;
}

interface SourceLiteral {
  raw: string;
  line: number;
  column: number;
}

/** Every quoted literal of up to 240 characters, line by line. */
function* sourceLiterals(source: string): Generator<SourceLiteral> {
  // Keep escape and ordinary-character alternatives disjoint to avoid exponential backtracking.
  const literal = /(["'`])((?:\\.|(?!\1)[^\\]){1,240})\1/g;
  const lines = source.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    for (const match of line.matchAll(literal)) {
      yield {
        raw: (match[2] ?? "").replace(/\\(["'`\\])/g, "$1"),
        line: lineIndex + 1,
        column: (match.index ?? 0) + 1,
      };
    }
  }
}

function literalReferences(
  contribution: FileContribution,
  source: string,
  catalog: CrossLayerCatalog,
): StructuralReference[] {
  const additions: StructuralReference[] = [];
  // Without catalog entries no literal can match, so the scan is skipped.
  if (catalog.size === 0) return additions;
  const seen = new Set<string>();
  for (const literal of sourceLiterals(source)) {
    const target = catalogKey(literal.raw, contribution.path, catalog);
    if (target === null) continue;
    const owner = ownerAt(contribution, literal.line);
    const identity = `${owner}|${target}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    additions.push({
      id: `${owner}#ref:references:${target}:${additions.length}`,
      path: contribution.path,
      ownerSymbolId: owner,
      kind: "references",
      targetName: target,
      targetQualifier: null,
      argumentCount: null,
      line: literal.line,
      column: literal.column,
    });
  }
  return additions;
}

// Above this many changed names a substring check per name costs more than
// scanning the file's literals once.
const MAX_FILTER_NAMES = 64;

/**
 * Tells which code files a change of the catalog can affect, so the others
 * keep their literal references without being loaded from the index.
 */
export interface CatalogChange {
  /** Catalog names that were added, removed, or now identify something else. */
  changedNames: number;
  /** False when no literal in the source can resolve to a changed name. */
  mayAffect(source: string): boolean;
  /** Whether any literal in the source resolves differently after the change. */
  affects(source: string, fromPath: string): boolean;
}

export function compareCatalogs(before: CrossLayerCatalog, after: CrossLayerCatalog): CatalogChange {
  const changed: string[] = [];
  for (const [name, canonical] of before) {
    if (after.get(name) !== canonical) changed.push(name);
  }
  for (const name of after.keys()) {
    if (!before.has(name)) changed.push(name);
  }
  // A literal names a catalog entry by its text, or by a relative path whose
  // last segment is in the text. The part after the last slash must therefore
  // occur in the source verbatim, unless it holds a character that literals
  // escape or the source builds the name from a relative path.
  let tails: string[] | null = changed.length > MAX_FILTER_NAMES ? null : [];
  for (const name of changed) {
    if (tails === null) break;
    const tail = name.slice(name.lastIndexOf("/") + 1);
    if (tail.length === 0 || /["'`\\]/.test(tail)) tails = null;
    else tails.push(tail);
  }
  const names = tails === null ? null : [...new Set(tails)];
  return {
    changedNames: changed.length,
    mayAffect(source: string): boolean {
      if (changed.length === 0) return false;
      if (names === null) return true;
      if (source.includes("./") || source.includes(".\\")) return true;
      return names.some((name) => source.includes(name));
    },
    affects(source: string, fromPath: string): boolean {
      if (changed.length === 0) return false;
      for (const literal of sourceLiterals(source)) {
        if (
          catalogKey(literal.raw, fromPath, before) !== catalogKey(literal.raw, fromPath, after)
        ) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Replaces the literal references of one code contribution with the ones its
 * source yields against the catalog. Returns the same contribution when its
 * references do not change.
 */
export function withCrossLayerReferences(
  contribution: FileContribution,
  source: string,
  catalog: CrossLayerCatalog,
): FileContribution {
  const kept = contribution.references.filter(
    (reference) => reference.kind !== "references" || reference.targetQualifier !== null,
  );
  const references = [...kept, ...literalReferences(contribution, source, catalog)];
  if (sameReferences(contribution.references, references)) return contribution;
  return { ...contribution, references };
}
