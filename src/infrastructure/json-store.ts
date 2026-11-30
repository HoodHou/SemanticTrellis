import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const WRITE_BUFFER_CHARACTERS = 4 * 1024 * 1024;

let temporarySequence = 0;

export async function readJsonFile(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text) as unknown;
}

export async function readJsonFileOrNull(path: string): Promise<unknown | null> {
  try {
    return await readJsonFile(path);
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await writeTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writeTextFile(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = temporaryPath(path);
  await writeFile(temporary, value, "utf8");
  await replaceFile(temporary, path);
}

/**
 * Writes a document from a sequence of text chunks without ever holding the
 * complete document in one string. The target is replaced only after every
 * chunk has been written.
 */
export async function writeTextFileChunks(
  path: string,
  chunks: Iterable<string>,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = temporaryPath(path);
  const handle = await open(temporary, "w");
  try {
    let buffered: string[] = [];
    let bufferedCharacters = 0;
    for (const chunk of chunks) {
      buffered.push(chunk);
      bufferedCharacters += chunk.length;
      if (bufferedCharacters < WRITE_BUFFER_CHARACTERS) continue;
      await handle.appendFile(buffered.join(""), "utf8");
      buffered = [];
      bufferedCharacters = 0;
    }
    if (buffered.length > 0) await handle.appendFile(buffered.join(""), "utf8");
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await replaceFile(temporary, path);
}

function temporaryPath(path: string): string {
  temporarySequence += 1;
  return join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now()}.${temporarySequence}.tmp`,
  );
}

async function replaceFile(temporary: string, path: string): Promise<void> {
  try {
    await rename(temporary, path);
  } catch (error) {
    if (!isReplaceFailure(error)) throw error;
    await rm(path, { force: true });
    await rename(temporary, path);
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function isReplaceFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EEXIST" || code === "EPERM";
}
