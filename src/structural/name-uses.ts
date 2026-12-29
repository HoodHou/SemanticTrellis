import type { StructuralReference } from "../domain/structural.js";
import type { StructuralIndexReader } from "../ports/structural-index.js";
import { referenceNamesFile } from "./resolver.js";
import { isSourceWord } from "./source-evidence.js";

/** Files that are read for what names one file. */
const FILES_READ = 200;

/** Some of what names a file; more of it when `partial` is set. */
export interface NamedBy<T> {
  found: T[];
  partial: boolean;
}

/** The part of a name that the word index can be asked for. */
function wordOf(name: string): string | null {
  return name.split(/[^A-Za-z0-9_]+/)
    .filter((part) => part.length > 0 && isSourceWord(part))
    .sort((left, right) => right.length - left.length)[0] ?? null;
}

/**
 * The references that name a file and lead nowhere: to a file that is gone,
 * to a declaration that was removed from it, or to one that is reached in a
 * way the index cannot follow, such as an inherited method.
 *
 * The word index tells which files hold a name, and the references of those
 * say whether they mean this file. The files are looked up by `names`;
 * `declared` are the names that code writes for what the file declares.
 */
export function openReferencesNaming(
  reader: StructuralIndexReader,
  path: string,
  names: readonly string[],
  declared: readonly string[],
  leaveOut: ReadonlySet<string>,
): NamedBy<StructuralReference> {
  const words = [...new Set(names.map(wordOf))].filter((word) => word !== null);
  if (words.length === 0) return { found: [], partial: false };
  const holding = reader.sourceTermFilePage(words, null, FILES_READ);
  return {
    found: reader
      .openReferences(holding.map((file) => file.path).filter((other) => !leaveOut.has(other)))
      .filter((reference) => referenceNamesFile(reference, path, declared)),
    partial: holding.length === FILES_READ,
  };
}

/** The files whose text holds one of the names as a word. A name that is no word is not looked for. */
export function filesHoldingNames(
  reader: StructuralIndexReader,
  names: readonly string[],
  leaveOut: ReadonlySet<string>,
): NamedBy<string> {
  const words = names.filter(isSourceWord);
  if (words.length === 0) return { found: [], partial: false };
  const holding = reader.sourceTermFilePage(words, null, FILES_READ);
  return {
    found: holding.map((file) => file.path).filter((other) => !leaveOut.has(other)),
    partial: holding.length === FILES_READ,
  };
}
