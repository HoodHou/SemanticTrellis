import type { StructuralIndexReader } from "../ports/structural-index.js";
import { typesNamedAfterTable } from "../structural/table-types.js";
import { typeUsers } from "../structural/type-users.js";
import { staleFilesOf } from "./indexed-source.js";
import { traceTypeUsers, type TraceTypeUsers } from "./trace-users.js";

/** What an answer about a table holds besides its lists when no code reads the table by its name. */
export interface TableTypes {
  /**
   * The classes that carry the name, as those do that are generated from
   * tables, each with the files that use it; without the unused ones where
   * others are used. Absent when code reads the table by its name, and when
   * no class carries it.
   */
  types?: TraceTypeUsers[];
  /** Further such classes. */
  omittedTypes?: number;
  /** Files that name one of them and were left unread because they changed since they were indexed. */
  staleFiles?: string[];
}

/** The classes that carry the name of a table, with who uses them. */
export async function tableTypes(
  root: string,
  reader: StructuralIndexReader,
  table: string,
): Promise<TableTypes> {
  const { users, omittedTypes } = reader.snapshot(() => {
    const named = typesNamedAfterTable(reader, table);
    const found = typeUsers(reader, named.types, { preferUsed: true });
    return { ...found, omittedTypes: found.omittedTypes + named.omitted };
  });
  if (users.length === 0) return {};
  const stale = new Set<string>();
  const types = await traceTypeUsers(root, users, undefined, stale);
  return {
    types,
    ...(omittedTypes > 0 ? { omittedTypes } : {}),
    ...staleFilesOf(stale, []),
  };
}
