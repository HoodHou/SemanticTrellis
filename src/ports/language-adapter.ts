import type { StructuralConfig } from "../domain/model.js";
import type { FileContribution } from "../domain/structural.js";

export interface LanguageExtractionInput {
  path: string;
  hash: string;
  size?: number | undefined;
  mtimeMs?: number | undefined;
  source: string;
  structural?: StructuralConfig | undefined;
}

export interface LanguageAdapter {
  id: string;
  version: string;
  extensions: ReadonlySet<string>;
  matches?(path: string): boolean;
  extract(input: LanguageExtractionInput): FileContribution;
}
