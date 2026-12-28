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

const marks = new Map<string, { mark: Settling; until: number; timer?: NodeJS.Timeout }>();

/** Mark every session of `filePath` written in the next `SETTLE_MS`, then call `onSettled`. */
export function beginSettling(filePath: string, mark: Settling, onSettled?: () => void): void {
  endSettling(filePath);
  const timer =
    onSettled &&
    setTimeout(() => {
      endSettling(filePath);
      onSettled();
    }, SETTLE_MS).unref();
  marks.set(filePath, { mark, until: Date.now() + SETTLE_MS, timer });
}

/** Mark every session of `filePath` until it is told otherwise: its open may take longer than `SETTLE_MS`. */
export function holdMark(filePath: string, mark: Settling): void {
  endSettling(filePath);
  marks.set(filePath, { mark, until: Number.POSITIVE_INFINITY });
}

/** Files startup has reopened, or is reopening, that haven't stayed open yet. */
export function reopenedJustNow(): string[] {
  return [...marks].filter(([, known]) => known.mark === "retried").map(([filePath]) => filePath);
}

export function endSettling(filePath: string): void {
  clearTimeout(marks.get(filePath)?.timer);
  marks.delete(filePath);
}

/** The mark a session of `filePath` written now carries. None at a clean quit, which no file caused. */
export function settlingMark(filePath: string): Settling | undefined {
  if (isShuttingDown()) return undefined;
  const known = marks.get(filePath);
  return known && Date.now() < known.until ? known.mark : undefined;
}

/** A restarted server remembers none. */
export function resetSettlingForTests(): void {
  for (const filePath of [...marks.keys()]) endSettling(filePath);
}
