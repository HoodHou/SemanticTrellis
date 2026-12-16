import type { SourceContext } from "../domain/structural.js";

/** Maximum number of split files retained while assembling one result. */
export const RETAINED_SOURCE_FILES = 16;

/** Copy only the requested prefix and cite the lines that actually fit. */
export function sourceExcerpt(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  characters: number,
): SourceContext {
  const parts: string[] = [];
  let remaining = characters;
  for (let line = startLine; line <= endLine; line += 1) {
    const value = lines[line - 1] ?? "";
    if (line > startLine) remaining -= 1; // LF between adjacent lines.
    if (remaining < 0) break;
    parts.push(value.slice(0, remaining));
    remaining -= value.length;
    if (remaining < 0) break;
  }
  return {
    startLine,
    endLine: startLine + Math.max(0, parts.length - 1),
    text: parts.join("\n"),
    truncated: remaining < 0,
  };
}
