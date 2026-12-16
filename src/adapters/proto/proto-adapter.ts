import { basename } from "node:path";
import type {
  FileContribution,
  StructuralDiagnostic,
  StructuralReference,
  StructuralSymbol,
} from "../../domain/structural.js";
import type { LanguageAdapter, LanguageExtractionInput } from "../../ports/language-adapter.js";

const VERSION = "proto-v1";
const EXTENSIONS = new Set([".proto"]);

function lineCountOf(source: string): number {
  if (source.length === 0) return 1;
  const lines = source.split(/\r?\n/);
  return lines.at(-1) === "" ? Math.max(1, lines.length - 1) : lines.length;
}

interface ScopeFrame {
  kind: "message" | "enum" | "service" | "other";
  name: string;
  symbol: StructuralSymbol | null;
  braceDepth: number;
}

/**
 * Extracts package, import, message, enum, service, rpc, and field symbols
 * from Protocol Buffer definitions (`.proto`) so cross-end protocol anchors
 * resolve cleanly across client and server codebases.
 */
export class ProtoLanguageAdapter implements LanguageAdapter {
  readonly id = "proto";
  readonly version = VERSION;
  readonly extensions = EXTENSIONS;

  extract(input: LanguageExtractionInput): FileContribution {
    const lines = input.source.split(/\r?\n/);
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

    const symbols: StructuralSymbol[] = [fileSymbol];
    const references: StructuralReference[] = [];
    const diagnostics: StructuralDiagnostic[] = [];
    const duplicateCounts = new Map<string, number>();
    const refCounts = new Map<string, number>();

    let packageName: string | null = null;
    let packageSymbol: StructuralSymbol | null = null;
    let braceDepth = 0;
    const scopes: ScopeFrame[] = [];
    let inBlockComment = false;

    const nextId = (kind: StructuralSymbol["kind"], qualifiedName: string): string => {
      const key = `${kind}:${qualifiedName}`;
      const ordinal = (duplicateCounts.get(key) ?? 0) + 1;
      duplicateCounts.set(key, ordinal);
      return `${input.path}#${kind}:${qualifiedName}${ordinal === 1 ? "" : `~${ordinal}`}`;
    };

    const addRef = (
      ownerId: string,
      kind: StructuralReference["kind"],
      targetName: string,
      targetQualifier: string | null,
      line: number,
      column: number,
    ): void => {
      const key = `${ownerId}|${kind}|${targetName}`;
      const ordinal = refCounts.get(key) ?? 0;
      refCounts.set(key, ordinal + 1);
      references.push({
        id: `${ownerId}#ref:${kind}:${targetName}:${ordinal}`,
        path: input.path,
        ownerSymbolId: ownerId,
        kind,
        targetName,
        targetQualifier,
        argumentCount: null,
        line,
        column,
      });
    };

    const currentScopeNames = (): string[] => {
      const parts: string[] = [];
      if (packageName !== null) parts.push(packageName);
      for (const frame of scopes) {
        if (frame.symbol !== null) parts.push(frame.name);
      }
      return parts;
    };

    const currentParentId = (): string => {
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        const frame = scopes[i];
        if (frame?.symbol !== null && frame !== undefined) return frame.symbol.id;
      }
      return packageSymbol?.id ?? fileSymbol.id;
    };

    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i] ?? "";
      const lineNo = i + 1;
      let clean = "";
      let idx = 0;
      while (idx < rawLine.length) {
        if (inBlockComment) {
          const end = rawLine.indexOf("*/", idx);
          if (end < 0) break;
          inBlockComment = false;
          idx = end + 2;
          continue;
        }
        if (rawLine.startsWith("/*", idx)) {
          inBlockComment = true;
          idx += 2;
          continue;
        }
        if (rawLine.startsWith("//", idx)) break;
        clean += rawLine[idx];
        idx += 1;
      }

      const trimmed = clean.trim();
      const opens = (clean.match(/\{/g) ?? []).length;
      const closes = (clean.match(/\}/g) ?? []).length;

      const pkgMatch = /^package\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/.exec(trimmed);
      if (pkgMatch !== null && packageSymbol === null) {
        packageName = pkgMatch[1] ?? null;
        if (packageName !== null) {
          packageSymbol = {
            id: nextId("module", packageName),
            path: input.path,
            name: packageName.split(".").at(-1) ?? packageName,
            qualifiedName: packageName,
            kind: "module",
            span: { startLine: lineNo, startColumn: 1, endLine: lineNo, endColumn: rawLine.length + 1 },
            signature: trimmed.slice(0, 200),
            parentId: fileSymbol.id,
            callArity: null,
            partial: false,
          };
          symbols.push(packageSymbol);
        }
      }

      const importMatch = /^import\s+(?:public\s+|weak\s+)?"([^"]+)"\s*;/.exec(trimmed);
      if (importMatch !== null) {
        const target = importMatch[1] ?? "";
        if (target.length > 0) {
          addRef(fileSymbol.id, "import", target, target, lineNo, 1);
        }
      }

      const blockMatch = /^(message|enum|service)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
      if (blockMatch !== null) {
        const declKind = blockMatch[1] as "message" | "enum" | "service";
        const name = blockMatch[2] ?? "";
        const qualifiedName = [...currentScopeNames(), name].join(".");
        const symKind: StructuralSymbol["kind"] =
          declKind === "message" ? "record" : declKind === "enum" ? "enum" : "interface";
        const symbol: StructuralSymbol = {
          id: nextId(symKind, qualifiedName),
          path: input.path,
          name,
          qualifiedName,
          kind: symKind,
          span: { startLine: lineNo, startColumn: 1, endLine: lineNo, endColumn: rawLine.length + 1 },
          signature: `${declKind} ${name}`,
          parentId: currentParentId(),
          callArity: null,
          partial: false,
        };
        symbols.push(symbol);
        if (opens > closes) {
          scopes.push({ kind: declKind, name, symbol, braceDepth: braceDepth + 1 });
        }
      } else {
        const top = scopes.at(-1);
        if (top?.kind === "service") {
          const rpcMatch = /^rpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*returns\s*\(([^)]*)\)/.exec(trimmed);
          if (rpcMatch !== null) {
            const name = rpcMatch[1] ?? "";
            const qualifiedName = [...currentScopeNames(), name].join(".");
            const rpcSym: StructuralSymbol = {
              id: nextId("method", qualifiedName),
              path: input.path,
              name,
              qualifiedName,
              kind: "method",
              span: { startLine: lineNo, startColumn: 1, endLine: lineNo, endColumn: rawLine.length + 1 },
              signature: trimmed.replace(/\{.*$/, "").trim().slice(0, 260),
              parentId: currentParentId(),
              callArity: { min: 1, max: 1 },
              partial: false,
            };
            symbols.push(rpcSym);
            for (const typeRaw of [rpcMatch[2], rpcMatch[3]]) {
              const typeName = (typeRaw ?? "").replace(/\bstream\b/g, "").trim();
              if (typeName.length > 0) {
                addRef(
                  rpcSym.id,
                  "references",
                  typeName.split(".").at(-1) ?? typeName,
                  `proto::${typeName}`,
                  lineNo,
                  1,
                );
              }
            }
          }
        } else if (top?.kind === "enum") {
          const enumVal = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+)/.exec(trimmed);
          if (enumVal !== null && enumVal[1] !== "option") {
            const name = enumVal[1] ?? "";
            const qualifiedName = [...currentScopeNames(), name].join(".");
            symbols.push({
              id: nextId("field", qualifiedName),
              path: input.path,
              name,
              qualifiedName,
              kind: "field",
              span: { startLine: lineNo, startColumn: 1, endLine: lineNo, endColumn: rawLine.length + 1 },
              signature: `${name} = ${enumVal[2] ?? ""}`,
              parentId: currentParentId(),
              callArity: null,
              partial: false,
            });
          }
        } else if (top?.kind === "message") {
          const fieldMatch =
            /^(?:(?:optional|required|repeated)\s+)?(?:map\s*<[^>]+>|([A-Za-z_][A-Za-z0-9_.]*))\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/.exec(
              trimmed,
            );
          if (fieldMatch !== null && !trimmed.startsWith("option ") && !trimmed.startsWith("reserved ")) {
            const fieldType = fieldMatch[1] ?? null;
            const fieldName = fieldMatch[2] ?? "";
            const qualifiedName = [...currentScopeNames(), fieldName].join(".");
            symbols.push({
              id: nextId("field", qualifiedName),
              path: input.path,
              name: fieldName,
              qualifiedName,
              kind: "field",
              span: { startLine: lineNo, startColumn: 1, endLine: lineNo, endColumn: rawLine.length + 1 },
              signature: trimmed.slice(0, 200),
              parentId: currentParentId(),
              callArity: null,
              partial: false,
              ...(fieldType === null ? {} : { valueType: fieldType }),
            });
          }
        }
        if (opens > closes) {
          scopes.push({ kind: "other", name: "", symbol: null, braceDepth: braceDepth + 1 });
        }
      }

      braceDepth = Math.max(0, braceDepth + opens - closes);
      while (scopes.length > 0 && (scopes.at(-1)?.braceDepth ?? 0) > braceDepth) {
        const closed = scopes.pop();
        if (closed?.symbol !== null && closed !== undefined) {
          closed.symbol.span.endLine = lineNo;
          closed.symbol.span.endColumn = rawLine.length + 1;
        }
      }
    }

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
    };
  }
}
