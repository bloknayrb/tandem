/**
 * Which files have only just been opened (#2900). Every session written for one
 * carries its `settling` mark, whoever writes it: an unmarked one written in the
 * first seconds would let a file that crashes Tandem reopen at every start.
 */

import type { SessionData } from "../../shared/types.js";
import { isShuttingDown } from "../shutdown-state.js";

export type Settling = NonNullable<SessionData["settling"]>;

/**
 * How long a file must have been open before its session is written without the
 * mark. A file whose content crashes the server does so at once.
 */
export const SETTLE_MS = 5_000;

const marks = new Map<string, { mark: Settling; until: number }>();

/** Mark every session of `filePath` written in the next `SETTLE_MS`. */
export function beginSettling(filePath: string, mark: Settling): void {
  marks.set(filePath, { mark, until: Date.now() + SETTLE_MS });
}

export function endSettling(filePath: string): void {
  marks.delete(filePath);
}

/** The mark a session of `filePath` written now carries. None at a clean quit, which no file caused. */
export function settlingMark(filePath: string): Settling | undefined {
  if (isShuttingDown()) return undefined;
  const known = marks.get(filePath);
  if (known && Date.now() < known.until) return known.mark;
  marks.delete(filePath);
  return undefined;
}

/** A restarted server remembers none. */
export function resetSettlingForTests(): void {
  marks.clear();
}
