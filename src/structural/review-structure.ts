import {
  describeCrossReferences,
  type ReviewFileStructure,
  type ReviewStructure,
} from "../domain/review.js";
import type { StructuralEdge } from "../domain/structural.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";

/**
 * Reads the structural facts that review classification compares for the
 * given paths: each file's symbols and its cross-file edges. Memory is
 * proportional to those files and their edge neighbors.
 */
export function collectReviewStructure(
  reader: StructuralIndexReader,
  paths: Iterable<string>,
): ReviewStructure {
  return reader.snapshot(() => {
    const structure = new Map<string, ReviewFileStructure>();
    for (const path of new Set(paths)) {
      if (reader.file(path) === null) continue;
      const symbols = reader.symbolsInFile(path);
      const ids = symbols.map((symbol) => symbol.id);
      const edges = new Map<string, StructuralEdge>();
      for (const edge of reader.edgesFrom(ids)) edges.set(edge.id, edge);
      for (const edge of reader.edgesTo(ids)) edges.set(edge.id, edge);
      const ends = new Set<string>();
      for (const edge of edges.values()) {
        ends.add(edge.from);
        ends.add(edge.to);
      }
      structure.set(path, {
        symbols,
        crossReferences: describeCrossReferences(
          path,
          // The complete index lists edges in id order; keep that order.
          [...edges.values()].sort((left, right) => left.id.localeCompare(right.id)),
          reader.symbolsById([...ends]),
        ),
      });
    }
    return structure;
  });
}
