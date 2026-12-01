import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";

/**
 * Resolves on the next event-loop turn.
 *
 * Native parser trees are released by finalizers that only run between
 * event-loop turns. A long synchronous parse loop therefore retains every
 * tree it produced; yielding as parsing proceeds keeps process memory bounded
 * and lets the server answer other requests during a build.
 */
export function yieldToEventLoop(): Promise<void> {
  return nextTurn();
}

/**
 * Resolves on the next event-loop turn so a long batch of synchronous work,
 * such as resolving many files, does not starve other requests.
 */
export function yieldBetweenBatches(): Promise<void> {
  return nextTurn();
}

// A parser tree costs a few hundred times its source in native memory, so
// this much unreleased source stays well under 100 MB.
const DEFAULT_YIELD_CHARACTERS = 256 * 1024;
const DEFAULT_YIELD_MILLISECONDS = 25;

export interface YieldPacerOptions {
  /** Yield once this many source characters were parsed since the last yield. */
  characters?: number;
  /** Yield once this much time passed since the last yield. */
  milliseconds?: number;
  now?: () => number;
}

export interface YieldPacer {
  /** Records parsed source and says whether the caller should yield now. */
  due(characters: number): boolean;
}

/**
 * Decides when a parse loop yields. Yielding after every file costs a turn of
 * the event loop per file, which adds up over thousands of small files, while
 * the memory to release and the time other requests wait both depend on how
 * much was parsed, not on how many files it came from.
 */
export function createYieldPacer(options: YieldPacerOptions = {}): YieldPacer {
  const characterLimit = options.characters ?? DEFAULT_YIELD_CHARACTERS;
  const timeLimit = options.milliseconds ?? DEFAULT_YIELD_MILLISECONDS;
  const now = options.now ?? (() => performance.now());
  let pending = 0;
  let lastYield = now();
  return {
    due(characters: number): boolean {
      pending += characters;
      const current = now();
      if (pending < characterLimit && current - lastYield < timeLimit) return false;
      pending = 0;
      lastYield = current;
      return true;
    },
  };
}
