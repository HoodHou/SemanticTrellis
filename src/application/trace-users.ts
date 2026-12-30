import { firstLineNamingType, withoutComments } from "../structural/comments.js";
import { listLength, type TypeNaming, type TypeUsers } from "../structural/type-users.js";
import { readIndexedSource } from "./indexed-source.js";

/** One symbol that references a type in the focus of a trace, or one of its members. */
export interface TraceTypeUse {
  /**
   * The member as it is named inside the type, `Open` or `Items.Get`; the
   * name of the type for a reference to the type itself.
   */
  member: string;
  symbolId: string;
  symbolName: string;
  /** The first lines of these references in the file, and how many more there are. */
  lines: number[];
  omittedLines: number;
}

/** A file that references a type in the focus of a trace, or one of its members. */
export interface TraceUserFile {
  path: string;
  /** Such references in the file, listed or not. */
  references: number;
  /** The first uses in the file. */
  uses: TraceTypeUse[];
}

/** A file that names a type and holds no resolved reference to it, by one line of its code. */
export interface TraceUserMention {
  path: string;
  line: number;
  text: string;
}

/**
 * Who uses one type, class, or table in the focus of a trace.
 *
 * The edges of a trace lead to the type itself: they are constructions, base
 * classes, and aliases. What code uses of a type is mostly its members, and
 * a value of it is often declared or read without a reference that the index
 * records. Both are answered for here, with the number of all files.
 */
export interface TraceTypeUsers {
  /** The qualified name of the type. */
  of: string;
  /** Its declaration that the trace found, one of them when the type has several parts. */
  symbolId: string;
  /** Files that reference it or a member of it, from outside it, and the references in them. */
  totalFiles: number;
  totalReferences: number;
  /** The first of these files: production code before tests, the most references first. */
  files: TraceUserFile[];
  omittedFiles: number;
  /**
   * More files that name the type: one declares a field of it, reads a
   * constant, or calls what the index cannot follow. Past the files that were
   * read it counts those whose text holds the name, in a comment too. Null
   * when the name stands for another type as well, so that the text does not
   * say which is meant.
   */
  totalMentions: number | null;
  /** The first of these files. */
  mentions: TraceUserMention[];
}

/** Lines that one use lists. */
const LINES_LISTED = 4;
/** Files that are read for the line that names a type. With no more than these the count is exact. */
const MENTION_FILES_READ = 40;
/** Those that are listed when the caller names no number: all of a few, and the first ones of many. */
const WHOLE_LIST = 12;
const FIRST_OF_MANY = 6;
const MENTION_CHARACTERS = 120;

/** The first lines that name the type, and how many files do. */
async function readMentions(
  root: string,
  { files, names, onlyBehind }: TypeNaming,
  maxFiles: number | undefined,
  types: number,
  stale: Set<string>,
): Promise<Pick<TraceTypeUsers, "totalMentions" | "mentions">> {
  const read = await Promise.all(files.slice(0, Math.max(maxFiles ?? 0, MENTION_FILES_READ)).map(async ({ path, hash }) => {
    const source = await readIndexedSource(root, path, hash, stale, { sweep: true });
    if (source === null) return { path, found: null, known: false };
    return {
      path,
      found: firstLineNamingType(withoutComments(path, source), names, onlyBehind, MENTION_CHARACTERS),
      known: true,
    };
  }));
  const totalMentions = files.length - read.filter(({ found, known }) => known && found === null).length;
  return {
    totalMentions,
    mentions: read
      .flatMap(({ path, found }) => found === null ? [] : [{ path, line: found.line, text: found.text }])
      .slice(0, listLength(totalMentions, maxFiles, WHOLE_LIST, FIRST_OF_MANY, types)),
  };
}

/**
 * The users of the types in the focus of a trace, with a line of each file
 * that only names one. The types share a list of `maxFiles` such lines; when
 * undefined, it holds all of up to 12 and the first 6 of more. A file that
 * changed since it was indexed is counted as the index holds it, has no line,
 * and joins `stale`.
 */
export async function traceTypeUsers(
  root: string,
  users: readonly TypeUsers[],
  maxFiles: number | undefined,
  stale: Set<string>,
): Promise<TraceTypeUsers[]> {
  return Promise.all(users.map(async (used) => ({
    of: used.type.qualifiedName,
    symbolId: used.type.id,
    totalFiles: used.totalFiles,
    totalReferences: used.totalReferences,
    files: used.files.map(({ path, references, uses }) => ({
      path,
      references,
      uses: uses.map(({ member, from, lines }) => ({
        member,
        symbolId: from.id,
        symbolName: from.kind === "file" ? "file" : from.qualifiedName,
        lines: lines.slice(0, LINES_LISTED),
        omittedLines: Math.max(0, lines.length - LINES_LISTED),
      })),
    })),
    omittedFiles: used.totalFiles - used.files.length,
    ...(used.naming === null
      ? { totalMentions: null, mentions: [] }
      : await readMentions(root, used.naming, maxFiles, users.length, stale)),
  })));
}
