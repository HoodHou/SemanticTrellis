import { basename } from "node:path";
import type {
  ConfigRowEntry,
  FileContribution,
  StructuralDiagnostic,
  StructuralReference,
  StructuralSymbol,
} from "../../domain/structural.js";
import type { LanguageAdapter, LanguageExtractionInput } from "../../ports/language-adapter.js";

const VERSION = "strellis-json-v2";
const MAX_SCHEMA_SYMBOLS = 2_000;
const LEGACY_SMALL_SHEET_ROW_SYMBOL_LIMIT = 40;
const METADATA_KEYS = new Set([
  "schemaVersion",
  "kind",
  "source",
  "producer",
  "omissions",
  "warnings",
  "content",
]);
const GENERIC_ID_STEMS = new Set(["id", "row", "cfg", "config", "data", "key", "index", "seq", "uid"]);

interface FieldShape {
  name: string;
  type: string | null;
  comment: string | null;
  foreignKey: string | null;
}

interface SheetShape {
  name: string;
  fields: FieldShape[];
  rows: Record<string, unknown>[];
  explicitForeignKeys: Array<{ field: string; table: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lineCountOf(source: string): number {
  if (source.length === 0) return 1;
  const lines = source.split(/\r?\n/);
  return lines.at(-1) === "" ? Math.max(1, lines.length - 1) : lines.length;
}

function lineOf(lines: readonly string[], needle: string): number {
  const index = lines.findIndex((line) => line.includes(needle));
  return index >= 0 ? index + 1 : 1;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function inferForeignKeyTable(fieldName: string): string | null {
  const snake = /^([A-Za-z][A-Za-z0-9_]{1,40})_ids?$/i.exec(fieldName);
  if (snake !== null) {
    const stem = snake[1] ?? "";
    if (!GENERIC_ID_STEMS.has(stem.toLowerCase())) return stem;
  }
  const camel = /^([a-z][A-Za-z0-9]{1,40})(?:Id|Ids)$/.exec(fieldName);
  if (camel !== null) {
    const stem = camel[1] ?? "";
    if (!GENERIC_ID_STEMS.has(stem.toLowerCase())) return stem;
  }
  return null;
}

function parseFields(value: unknown): FieldShape[] {
  const seen = new Set<string>();
  const fields: FieldShape[] = [];
  const push = (field: FieldShape): void => {
    if (field.name.length === 0 || seen.has(field.name)) return;
    seen.add(field.name);
    fields.push(field);
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const name = item.trim();
        push({ name, type: null, comment: null, foreignKey: null });
      } else if (isRecord(item)) {
        const name = stringOrNull(item.name) ?? stringOrNull(item.key) ?? "";
        const type = stringOrNull(item.type);
        const comment =
          stringOrNull(item.comment) ??
          stringOrNull(item.description) ??
          stringOrNull(item.label) ??
          stringOrNull(item.title);
        const foreignKey =
          stringOrNull(item.foreignKey) ??
          stringOrNull(item.ref) ??
          stringOrNull(item.references) ??
          stringOrNull(item.refTable);
        push({ name, type, comment, foreignKey });
      }
      if (fields.length >= 400) break;
    }
    return fields;
  }
  if (isRecord(value)) {
    for (const [key, raw] of Object.entries(value)) {
      if (isRecord(raw)) {
        push({
          name: key.trim(),
          type: stringOrNull(raw.type),
          comment: stringOrNull(raw.comment) ?? stringOrNull(raw.description) ?? stringOrNull(raw.label),
          foreignKey: stringOrNull(raw.foreignKey) ?? stringOrNull(raw.ref) ?? stringOrNull(raw.refTable),
        });
      } else {
        push({
          name: key.trim(),
          type: stringOrNull(raw),
          comment: null,
          foreignKey: null,
        });
      }
      if (fields.length >= 400) break;
    }
  }
  return fields;
}

function parseRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const rows: Record<string, unknown>[] = [];
  for (const item of value) {
    if (isRecord(item)) rows.push(item);
  }
  return rows;
}

function rowIdOf(row: Record<string, unknown>, fallbackIndex: number): string {
  const candidate = row.id ?? row.ID ?? row.Id ?? row.key ?? row.Key ?? row.code ?? row.Code;
  if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
  return String(fallbackIndex + 1);
}

function parseExplicitForeignKeys(value: unknown): Array<{ field: string; table: string }> {
  const list: Array<{ field: string; table: string }> = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isRecord(item)) continue;
      const field = stringOrNull(item.field) ?? stringOrNull(item.column) ?? "";
      const table = stringOrNull(item.table) ?? stringOrNull(item.target) ?? stringOrNull(item.ref) ?? "";
      if (field && table) list.push({ field, table });
    }
  } else if (isRecord(value)) {
    for (const [field, table] of Object.entries(value)) {
      const target = stringOrNull(table);
      if (target !== null) list.push({ field, table: target });
    }
  }
  return list;
}

function mergeRowFields(declared: FieldShape[], rows: readonly Record<string, unknown>[]): FieldShape[] {
  if (declared.length > 0) return declared;
  const seen = new Set<string>();
  const inferred: FieldShape[] = [];
  for (const row of rows.slice(0, 50)) {
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue;
      seen.add(key);
      inferred.push({ name: key, type: null, comment: null, foreignKey: null });
      if (inferred.length >= 400) return inferred;
    }
  }
  return inferred;
}

function sheetFromValue(value: unknown, fallback: string): SheetShape[] {
  if (!isRecord(value)) return [];
  const name = stringOrNull(value.name) ?? fallback;
  const rows = parseRows(value.rows ?? value.records ?? value.items);
  const fields = mergeRowFields(parseFields(value.fields ?? value.columns ?? value.schema), rows);
  const explicitForeignKeys = parseExplicitForeignKeys(value.foreignKeys ?? value.refs);
  return [{ name, fields, rows, explicitForeignKeys }];
}

function sheetsFrom(content: unknown): SheetShape[] {
  if (Array.isArray(content)) {
    const rows = parseRows(content);
    return [{
      name: "records",
      fields: mergeRowFields([], rows),
      rows,
      explicitForeignKeys: [],
    }];
  }
  const record = isRecord(content) ? content : null;
  if (record === null) return [];
  const explicit = record.sheets ?? record.tables;
  if (Array.isArray(explicit)) {
    return explicit.flatMap((item, index) => sheetFromValue(item, `sheet ${index + 1}`)).slice(0, 100);
  }
  const schema = isRecord(record.schema) ? record.schema : null;
  if (schema !== null) {
    return [{
      name: "schema",
      fields: parseFields(schema.fields ?? schema.properties ?? schema),
      rows: parseRows(record.rows ?? record.records),
      explicitForeignKeys: parseExplicitForeignKeys(schema.foreignKeys ?? record.foreignKeys),
    }];
  }
  const sheets: SheetShape[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (METADATA_KEYS.has(key) || !Array.isArray(value) || value.length === 0) continue;
    if (!value.every((item) => isRecord(item))) continue;
    const rows = parseRows(value);
    sheets.push({
      name: key,
      fields: mergeRowFields([], rows),
      rows,
      explicitForeignKeys: [],
    });
  }
  return sheets.slice(0, 100);
}

function buildRowSearchText(
  tableName: string,
  rowId: string,
  row: Record<string, unknown>,
  fieldComments: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [tableName, rowId];
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    const comment = fieldComments.get(key);
    const rendered = typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : JSON.stringify(value);
    parts.push(comment ? `${key} ${comment} ${rendered}` : `${key} ${rendered}`);
  }
  return parts.join(" ").slice(0, 4_000);
}

export class StrellisJsonLanguageAdapter implements LanguageAdapter {
  readonly id = "strellis-json";
  readonly version = VERSION;
  readonly extensions = new Set([".json"]);

  matches(path: string): boolean {
    return path.toLowerCase().endsWith(".strellis.json");
  }

  extract(input: LanguageExtractionInput): FileContribution {
    const totalLines = lineCountOf(input.source);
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
    const diagnostics: StructuralDiagnostic[] = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.source) as unknown;
    } catch (error) {
      diagnostics.push({
        path: input.path,
        code: "strellis-json-parse",
        message: error instanceof Error ? error.message : String(error),
        line: 1,
        column: 1,
      });
      return this.contribution(input, [fileSymbol], [], diagnostics, []);
    }
    const root = isRecord(parsed) ? parsed : null;
    if (root === null) {
      diagnostics.push({
        path: input.path,
        code: "strellis-json-shape",
        message: "Projection JSON must be an object.",
        line: 1,
        column: 1,
      });
      return this.contribution(input, [fileSymbol], [], diagnostics, []);
    }
    const symbols: StructuralSymbol[] = [fileSymbol];
    const references: StructuralReference[] = [];
    const configRows: ConfigRowEntry[] = [];
    const refCounts = new Map<string, number>();

    const addFkRef = (ownerId: string, targetTable: string, line: number): void => {
      const key = `${ownerId}|references|${targetTable}`;
      const ordinal = refCounts.get(key) ?? 0;
      refCounts.set(key, ordinal + 1);
      references.push({
        id: `${ownerId}#ref:references:${targetTable}:${ordinal}`,
        path: input.path,
        ownerSymbolId: ownerId,
        kind: "references",
        targetName: targetTable,
        targetQualifier: `config::${targetTable}`,
        argumentCount: null,
        line,
        column: 1,
      });
    };

    const source = isRecord(root.source) ? root.source : null;
    const sourcePath = typeof source?.path === "string" ? source.path : null;
    const lines = input.source.split(/\r?\n/);
    const artifactName = sourcePath === null ? null : basename(sourcePath);
    const artifact = artifactName === null ? null : this.symbol(
      input.path,
      artifactName,
      artifactName,
      "module",
      lineOf(lines, artifactName),
      fileSymbol.id,
      artifactName,
    );
    if (artifact !== null) symbols.push(artifact);
    const content = "content" in root ? root.content : root;
    const parent = artifact ?? fileSymbol;

    for (const sheet of sheetsFrom(content)) {
      const sheetLine = lineOf(lines, sheet.name);
      const sheetSymbol = this.symbol(
        input.path,
        sheet.name,
        `${parent.qualifiedName}/${sheet.name}`,
        "sheet",
        sheetLine,
        parent.id,
        `${sheet.name} (${sheet.fields.length} fields, ${sheet.rows.length} rows)`,
      );
      symbols.push(sheetSymbol);

      const fieldComments = new Map<string, string>();
      const declaredFks = new Set<string>();
      for (const fk of sheet.explicitForeignKeys) {
        if (fk.table.toLowerCase() === sheet.name.toLowerCase()) continue;
        if (!declaredFks.has(fk.table)) {
          declaredFks.add(fk.table);
          addFkRef(sheetSymbol.id, fk.table, sheetLine);
        }
      }

      for (const field of sheet.fields) {
        if (field.comment !== null) fieldComments.set(field.name, field.comment);
        const fieldLine = lineOf(lines, field.name);
        const sigParts: string[] = [field.name];
        if (field.type !== null) sigParts.push(`: ${field.type}`);
        if (field.foreignKey !== null) sigParts.push(` -> ${field.foreignKey}`);
        if (field.comment !== null) sigParts.push(` — ${field.comment}`);
        const signature = sigParts.join("");

        if (field.name !== sheet.name) {
          symbols.push(this.symbol(
            input.path,
            field.name,
            `${sheetSymbol.qualifiedName}/${field.name}`,
            "field",
            fieldLine,
            sheetSymbol.id,
            signature,
          ));
        }

        const fkTarget = field.foreignKey ?? inferForeignKeyTable(field.name);
        if (
          fkTarget !== null &&
          fkTarget.toLowerCase() !== sheet.name.toLowerCase() &&
          !declaredFks.has(fkTarget)
        ) {
          declaredFks.add(fkTarget);
          addFkRef(sheetSymbol.id, fkTarget, fieldLine);
        }
      }

      // Store ALL data rows in the dedicated SQLite config_rows index without
      // polluting or truncating the structural symbol table.
      sheet.rows.forEach((row, index) => {
        const id = rowIdOf(row, index);
        configRows.push({
          tableName: sheet.name,
          rowId: id,
          line: sheetLine,
          rowJson: JSON.stringify(row),
          searchText: buildRowSearchText(sheet.name, id, row, fieldComments),
        });
      });

      // Keep lightweight row-id symbols only for compact sheets (<= 40 rows)
      // to remain backward-compatible with small-sheet literal cross-references.
      if (sheet.rows.length <= LEGACY_SMALL_SHEET_ROW_SYMBOL_LIMIT) {
        const seenIds = new Set<string>();
        for (const row of sheet.rows) {
          const rawId = row.id ?? row.ID ?? row.Id;
          if (typeof rawId !== "string" && typeof rawId !== "number") continue;
          const id = String(rawId).trim();
          if (id.length === 0 || seenIds.has(id)) continue;
          seenIds.add(id);
          symbols.push(this.symbol(
            input.path,
            id,
            `${sheetSymbol.qualifiedName}/${id}`,
            "variable",
            lineOf(lines, id),
            sheetSymbol.id,
            `${sheetSymbol.qualifiedName}/${id}`,
          ));
        }
      }
    }

    if (symbols.length > MAX_SCHEMA_SYMBOLS) {
      diagnostics.push({
        path: input.path,
        code: "strellis-json-truncated",
        message: `Projection schema extraction stopped at ${MAX_SCHEMA_SYMBOLS} symbols.`,
        line: 1,
        column: 1,
      });
    }
    return this.contribution(
      input,
      symbols.slice(0, MAX_SCHEMA_SYMBOLS),
      references,
      diagnostics,
      configRows,
    );
  }

  private symbol(
    path: string,
    name: string,
    qualifiedName: string,
    kind: StructuralSymbol["kind"],
    line: number,
    parentId: string,
    signature: string,
  ): StructuralSymbol {
    return {
      id: `${path}#${kind}:${qualifiedName}`,
      path,
      name,
      qualifiedName,
      kind,
      span: { startLine: line, startColumn: 1, endLine: line, endColumn: Math.max(1, name.length) },
      signature: signature.slice(0, 320),
      parentId,
      callArity: null,
      partial: false,
    };
  }

  private contribution(
    input: LanguageExtractionInput,
    symbols: StructuralSymbol[],
    references: StructuralReference[],
    diagnostics: StructuralDiagnostic[],
    configRows: ConfigRowEntry[],
  ): FileContribution {
    return {
      path: input.path,
      hash: input.hash,
      sourceSize: input.size ?? Buffer.byteLength(input.source, "utf8"),
      sourceMtimeMs: input.mtimeMs ?? 0,
      language: this.id,
      extractorVersion: this.version,
      symbols,
      references,
      diagnostics,
      ...(configRows.length > 0 ? { configRows } : {}),
    };
  }
}
