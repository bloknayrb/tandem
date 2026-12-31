/**
 * Layouts that ran out of time lately, by what was laid out. Asked again for
 * the same input, the refusal is answered at once: each real try runs to the
 * time limit, and the time-out ends the worker and every layout it kept, so a
 * Pages view coming back to a file too large or complex would otherwise cost
 * every other open `.pmd` its pages each time. Different input (an edit, an
 * outside save of any section) is tried afresh, and so is the same input once
 * `KEEP_MS` has passed, in case the computer was only busy.
 */
import { createHash } from "node:crypto";

const TIMED_OUT_KEEP_MS = 10 * 60_000;
const MAX_KEPT = 32;

const timedOut = new Map<string, number>();

/** A name for one input, from its parts in order. */
export function inputId(...parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(String(p.length)).update(":").update(p);
  return h.digest("hex");
}

/**
 * Run `job` for input `id`, or refuse it with `timeOut()` when that input ran
 * out of time within `TIMED_OUT_KEEP_MS`. A job failing with `isTimeOut` is noted.
 */
export async function unlessTimedOut<T>(
  id: string,
  job: () => Promise<T>,
  timeOut: () => Error,
  isTimeOut: (err: unknown) => boolean,
): Promise<T> {
  const at = timedOut.get(id);
  if (at !== undefined && Date.now() - at < TIMED_OUT_KEEP_MS) throw timeOut();
  timedOut.delete(id);
  try {
    return await job();
  } catch (err) {
    if (isTimeOut(err)) {
      timedOut.set(id, Date.now());
      if (timedOut.size > MAX_KEPT) timedOut.delete(timedOut.keys().next().value as string);
    }
    throw err;
  }
}
