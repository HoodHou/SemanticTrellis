import { setImmediate as nextTurn } from "node:timers/promises";

/**
 * Resolves on the next event-loop turn.
 *
 * Native parser trees are released by finalizers that only run between
 * event-loop turns. A long synchronous parse loop therefore retains every
 * tree it produced; yielding after each parsed file keeps process memory
 * bounded and lets the server answer other requests during a build.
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
