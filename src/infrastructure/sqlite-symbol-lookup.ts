import { basename } from "node:path";
import type { StructuralSymbol } from "../domain/structural.js";
import type {
  PrimableSymbolLookup,
  ResolutionLookupKeys,
} from "../ports/structural-index.js";
import type { SqliteStructuralStore } from "./sqlite-structural-store.js";

// The memo is cleared when it holds more than this many symbols or keys, so
// resolving a large repository does not accumulate every candidate.
const LOOKUP_MEMO_ROWS = 50_000;
const LOOKUP_MEMO_KEYS = 100_000;

/**
 * Resolver lookups answered from the database. Candidates for one file are
 * loaded with a few batched statements and kept in a bounded memo.
 */
export class SqliteSymbolLookup implements PrimableSymbolLookup {
  private fileSymbols = new Map<string, StructuralSymbol>();
  private readonly otherSymbols = new Map<string, StructuralSymbol | undefined>();
  private readonly names = new Map<string, StructuralSymbol[]>();
  private readonly qualifiedNames = new Map<string, StructuralSymbol[]>();
  private readonly suffixes = new Map<string, StructuralSymbol[]>();
  private readonly fileSymbolMemo = new Map<string, StructuralSymbol | undefined>();
  private readonly headingMemo = new Map<string, StructuralSymbol[]>();
  private readonly fileMemo = new Map<string, boolean>();
  private readonly luaBases = new Map<string, string | null>();
  private memoRows = 0;

  constructor(private readonly store: SqliteStructuralStore) {}

  private trim(): void {
    const keys = this.names.size + this.qualifiedNames.size + this.suffixes.size +
      this.otherSymbols.size + this.fileSymbolMemo.size + this.headingMemo.size +
      this.fileMemo.size + this.luaBases.size;
    if (this.memoRows <= LOOKUP_MEMO_ROWS && keys <= LOOKUP_MEMO_KEYS) return;
    this.names.clear();
    this.qualifiedNames.clear();
    this.suffixes.clear();
    this.otherSymbols.clear();
    this.fileSymbolMemo.clear();
    this.headingMemo.clear();
    this.fileMemo.clear();
    this.luaBases.clear();
    this.memoRows = 0;
  }

  useFileSymbols(symbols: readonly StructuralSymbol[]): void {
    this.trim();
    this.fileSymbols = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  }

  private fill(
    memo: Map<string, StructuralSymbol[]>,
    keys: Iterable<string>,
    load: (missing: string[]) => Map<string, StructuralSymbol[]>,
  ): void {
    const missing: string[] = [];
    for (const key of keys) {
      if (!memo.has(key)) missing.push(key);
    }
    if (missing.length === 0) return;
    const loaded = load(missing);
    for (const key of missing) {
      const values = loaded.get(key) ?? [];
      memo.set(key, values);
      this.memoRows += values.length;
    }
  }

  prime(keys: ResolutionLookupKeys): void {
    this.fill(this.names, keys.names, (missing) => this.store.lookupByKeys(missing, "name"));
    this.fill(
      this.qualifiedNames,
      keys.qualifiedNames,
      (missing) => this.store.lookupByKeys(missing, "qualified_name"),
    );
    this.fill(
      this.suffixes,
      [...keys.qualifiedSuffixes].filter((suffix) => suffix.includes(".")),
      (missing) => this.store.lookupBySuffixes(missing),
    );
  }

  symbolById(id: string): StructuralSymbol | undefined {
    const local = this.fileSymbols.get(id);
    if (local !== undefined) return local;
    if (!this.otherSymbols.has(id)) {
      this.otherSymbols.set(id, this.store.symbolsById([id]).get(id));
    }
    return this.otherSymbols.get(id);
  }

  luaBaseName(symbol: StructuralSymbol): string | null {
    if (!this.luaBases.has(symbol.id)) {
      this.luaBases.set(symbol.id, this.store.luaBaseName(symbol.path, symbol.id));
    }
    return this.luaBases.get(symbol.id) ?? null;
  }

  symbolsByName(name: string): readonly StructuralSymbol[] {
    this.fill(this.names, [name], (missing) => this.store.lookupByKeys(missing, "name"));
    return this.names.get(name) ?? [];
  }

  symbolsByQualifiedName(qualifiedName: string): readonly StructuralSymbol[] {
    this.fill(
      this.qualifiedNames,
      [qualifiedName],
      (missing) => this.store.lookupByKeys(missing, "qualified_name"),
    );
    return this.qualifiedNames.get(qualifiedName) ?? [];
  }

  symbolsByQualifiedSuffix(suffix: string): readonly StructuralSymbol[] {
    if (!suffix.includes(".")) return [];
    this.fill(this.suffixes, [suffix], (missing) => this.store.lookupBySuffixes(missing));
    return this.suffixes.get(suffix) ?? [];
  }

  hasFile(path: string): boolean {
    let known = this.fileMemo.get(path);
    if (known === undefined) {
      known = this.store.file(path) !== null;
      this.fileMemo.set(path, known);
    }
    return known;
  }

  fileSymbol(path: string): StructuralSymbol | undefined {
    if (!this.fileSymbolMemo.has(path)) {
      this.fileSymbolMemo.set(path, this.store.lookupFileSymbol(path));
    }
    return this.fileSymbolMemo.get(path);
  }

  headings(path: string): readonly StructuralSymbol[] {
    let headings = this.headingMemo.get(path);
    if (headings === undefined) {
      headings = this.store.lookupHeadings(path);
      this.headingMemo.set(path, headings);
      this.memoRows += headings.length;
    }
    return headings;
  }

  fileSymbolsByPathSuffix(suffixes: readonly string[]): StructuralSymbol[] {
    const paths = new Set<string>();
    for (const suffix of suffixes) {
      for (const path of this.store.lookupPathsByBasename(basename(suffix))) {
        if (path.endsWith(`/${suffix}`)) paths.add(path);
      }
    }
    const symbols: StructuralSymbol[] = [];
    for (const path of paths) {
      const symbol = this.fileSymbol(path);
      if (symbol !== undefined) symbols.push(symbol);
    }
    return symbols;
  }
}
