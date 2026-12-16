import { basename, extname } from "node:path";
import type {
  ConfigRowEntry,
  FileContribution,
  StructuralReference,
  StructuralSymbol,
} from "../../domain/structural.js";
import type { LanguageAdapter, LanguageExtractionInput } from "../../ports/language-adapter.js";

const VERSION = "csv-config-v1";
const EXTENSIONS = new Set([".csv"]);
const TYPE_TOKENS = new Set([
  "int",
  "int32",
  "int64",
  "uint",
  "float",
  "double",
  "number",
  "string",
  "str",
  "bool",
  "boolean",
  "json",
  "array",
  "list",
  "map",
  "vector",
  "int[]",
  "string[]",
  "float[]",
]);
const GENERIC_ID_STEMS = new Set(["id", "row", "cfg", "config", "data", "key", "index", "seq", "uid"]);

interface CsvRow {
  line: number;
  cells: string[];
}

function parseCsvRows(source: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let current = "";
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line += 1;
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "\r") {
      if (source[i + 1] === "\n") i += 1;
      cells.push(current.trim());
      if (cells.some((cell) => cell.length > 0)) rows.push({ line: rowStartLine, cells });
      cells = [];
      current = "";
      line += 1;
      rowStartLine = line;
      continue;
    }
    if (ch === "\n") {
      cells.push(current.trim());
      if (cells.some((cell) => cell.length > 0)) rows.push({ line: rowStartLine, cells });
      cells = [];
      current = "";
      line += 1;
      rowStartLine = line;
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  if (cells.some((cell) => cell.length > 0)) rows.push({ line: rowStartLine, cells });
  return rows;
}

function looksLikeTypeRow(cells: readonly string[]): boolean {
  const nonEmpty = cells.filter((c) => c.length > 0);
  if (nonEmpty.length === 0) return false;
  let hits = 0;
  for (const cell of nonEmpty) {
    const clean = cell.toLowerCase().replace(/\s+/g, "");
    if (TYPE_TOKENS.has(clean) || /^(?:int|uint|float|string|bool|list|array|map|ref[:(])/.test(clean)) {
      hits += 1;
    }
  }
  return hits / nonEmpty.length >= 0.6;
}

function looksLikeCommentRow(cells: readonly string[]): boolean {
  const first = cells[0] ?? "";
  if (first.startsWith("#") || first.startsWith("//")) return true;
  // Game CSV tables commonly put Chinese header descriptions in row 2/3 while IDs in data rows are numeric.
  const hasCjk = cells.some((c) => /[\u4e00-\u9fff]/.test(c));
  const firstIsNumeric = /^-?\d+(?:\.\d+)?$/.test(first);
  return hasCjk && !firstIsNumeric;
}

function inferForeignKey(fieldName: string, typeText: string | null): string | null {
  if (typeText !== null) {
    const refMatch = /^ref[:(]\s*([A-Za-z0-9_]+)\s*\)?$/i.exec(typeText.trim());
    if (refMatch?.[1]) return refMatch[1];
  }
  const snake = /^([A-Za-z][A-Za-z0-9_]{1,40})_ids?$/i.exec(fieldName);
  if (snake?.[1] && !GENERIC_ID_STEMS.has(snake[1].toLowerCase())) return snake[1];
  const camel = /^([a-z][A-Za-z0-9]{1,40})(?:Id|Ids)$/.exec(fieldName);
  if (camel?.[1] && !GENERIC_ID_STEMS.has(camel[1].toLowerCase())) return camel[1];
  return null;
}

export class CsvConfigLanguageAdapter implements LanguageAdapter {
  readonly id = "csv-config";
  readonly version = VERSION;
  readonly extensions = EXTENSIONS;

  extract(input: LanguageExtractionInput): FileContribution {
    const rows = parseCsvRows(input.source);
    const totalLines = rows.at(-1)?.line ?? 1;
    const tableName = basename(input.path, extname(input.path));
    const fileSymbol: StructuralSymbol = {
      id: `${input.path}#file`,
      path: input.path,
      name: basename(input.path),
      qualifiedName: input.path,
      kind: "file",
      span: { startLine: 1, startColumn: 1, endLine: totalLines, endColumn: 1 },
      signature: input.path,
      parentId: null,
      callArity: null,
      partial: false,
    };

    if (rows.length === 0) {
      return {
        path: input.path,
        hash: input.hash,
        sourceSize: input.size ?? Buffer.byteLength(input.source, "utf8"),
        sourceMtimeMs: input.mtimeMs ?? 0,
        language: this.id,
        extractorVersion: this.version,
        symbols: [fileSymbol],
        references: [],
        diagnostics: [],
      };
    }

    const headerRow = rows[0]!;
    const headers = headerRow.cells.map((cell, index) => cell.replace(/^#/, "").trim() || `col_${index + 1}`);
    let dataStart = 1;
    let types: string[] = [];
    let comments: string[] = [];

    if (rows[dataStart] !== undefined && looksLikeTypeRow(rows[dataStart]!.cells)) {
      types = rows[dataStart]!.cells;
      dataStart += 1;
    }
    if (rows[dataStart] !== undefined && looksLikeCommentRow(rows[dataStart]!.cells)) {
      comments = rows[dataStart]!.cells;
      dataStart += 1;
    } else if (types.length === 0 && rows[dataStart] !== undefined && looksLikeCommentRow(rows[dataStart]!.cells)) {
      comments = rows[dataStart]!.cells;
      dataStart += 1;
      if (rows[dataStart] !== undefined && looksLikeTypeRow(rows[dataStart]!.cells)) {
        types = rows[dataStart]!.cells;
        dataStart += 1;
      }
    }

    const dataRows = rows.slice(dataStart);
    const sheetSymbol: StructuralSymbol = {
      id: `${input.path}#sheet:${tableName}`,
      path: input.path,
      name: tableName,
      qualifiedName: tableName,
      kind: "sheet",
      span: { startLine: headerRow.line, startColumn: 1, endLine: totalLines, endColumn: 1 },
      signature: `${tableName} (${headers.length} fields, ${dataRows.length} rows)`,
      parentId: fileSymbol.id,
      callArity: null,
      partial: false,
    };

    const symbols: StructuralSymbol[] = [fileSymbol, sheetSymbol];
    const references: StructuralReference[] = [];
    const seenFks = new Set<string>();
    let fkOrdinal = 0;

    headers.forEach((fieldName, index) => {
      const typeText = types[index]?.trim() || null;
      const commentText = comments[index]?.replace(/^#/, "").trim() || null;
      const sigParts = [fieldName];
      if (typeText !== null) sigParts.push(`: ${typeText}`);
      if (commentText !== null) sigParts.push(` — ${commentText}`);
      symbols.push({
        id: `${input.path}#field:${tableName}/${fieldName}`,
        path: input.path,
        name: fieldName,
        qualifiedName: `${tableName}/${fieldName}`,
        kind: "field",
        span: { startLine: headerRow.line, startColumn: 1, endLine: headerRow.line, endColumn: Math.max(1, fieldName.length) },
        signature: sigParts.join("").slice(0, 320),
        parentId: sheetSymbol.id,
        callArity: null,
        partial: false,
      });

      const fkTarget = inferForeignKey(fieldName, typeText);
      if (fkTarget !== null && fkTarget.toLowerCase() !== tableName.toLowerCase() && !seenFks.has(fkTarget)) {
        seenFks.add(fkTarget);
        references.push({
          id: `${sheetSymbol.id}#ref:references:${fkTarget}:${fkOrdinal}`,
          path: input.path,
          ownerSymbolId: sheetSymbol.id,
          kind: "references",
          targetName: fkTarget,
          targetQualifier: `config::${fkTarget}`,
          argumentCount: null,
          line: headerRow.line,
          column: 1,
        });
        fkOrdinal += 1;
      }
    });

    const idColumnIndex = headers.findIndex((h) => /^(?:id|key|code)$/i.test(h));
    const configRows: ConfigRowEntry[] = dataRows.map((row, rowIndex) => {
      const obj: Record<string, string> = {};
      const searchParts: string[] = [tableName];
      headers.forEach((header, colIdx) => {
        const val = row.cells[colIdx] ?? "";
        if (val.length === 0) return;
        obj[header] = val;
        const comment = comments[colIdx]?.replace(/^#/, "").trim();
        searchParts.push(comment ? `${header} ${comment} ${val}` : `${header} ${val}`);
      });
      const rowId =
        (idColumnIndex >= 0 ? row.cells[idColumnIndex] : row.cells[0])?.trim() ||
        String(rowIndex + 1);
      return {
        tableName,
        rowId,
        line: row.line,
        rowJson: JSON.stringify(obj),
        searchText: searchParts.join(" ").slice(0, 4_000),
      };
    });

    return {
      path: input.path,
      hash: input.hash,
      sourceSize: input.size ?? Buffer.byteLength(input.source, "utf8"),
      sourceMtimeMs: input.mtimeMs ?? 0,
      language: this.id,
      extractorVersion: this.version,
      symbols,
      references,
      diagnostics: [],
      ...(configRows.length > 0 ? { configRows } : {}),
    };
  }
}
