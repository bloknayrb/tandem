/**
 * Layouts that ran out of time lately, by what was laid out. An input that
 * ran out of time twice within `KEEP_MS` is refused at once when asked again:
 * each real try runs to the time limit, and the time-out ends the worker and
 * every layout it kept, so a Pages view coming back to a file too large or
 * complex would otherwise cost every other open `.pmd` its pages each time.
 * One time-out alone (a laptop asleep mid-layout, a busy computer) only counts,
 * so the next ask still tries. Different input (an edit, an outside save of any
 * section) is tried afresh, and so is the same input once `KEEP_MS` has passed.
 */
import { createHash } from "node:crypto";

const TIMED_OUT_KEEP_MS = 10 * 60_000;
const MAX_KEPT = 32;

/** Each input's time-outs within `KEEP_MS`, and when the first was. */
const timedOut = new Map<string, { count: number; at: number }>();
const REFUSE_AFTER = 2;

/** A name for one input, from its parts in order. */
export function inputId(...parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(String(p.length)).update(":").update(p);
  return h.digest("hex");
}

/**
 * Run `job` for input `id`, or refuse it with `timeOut()` when that input ran
 * out of time `REFUSE_AFTER` times within `TIMED_OUT_KEEP_MS`. A job failing
 * with `isTimeOut` is counted; any other outcome forgets the input.
 */
export async function unlessTimedOut<T>(
  id: string,
  job: () => Promise<T>,
  timeOut: () => Error,
  isTimeOut: (err: unknown) => boolean,
): Promise<T> {
  const now = Date.now();
  let seen = timedOut.get(id);
  if (seen && now - seen.at >= TIMED_OUT_KEEP_MS) seen = undefined;
  if (seen && seen.count >= REFUSE_AFTER) throw timeOut();
  try {
    const done = await job();
    timedOut.delete(id);
    return done;
  } catch (err) {
    if (isTimeOut(err)) {
      timedOut.delete(id);
      timedOut.set(id, { count: (seen?.count ?? 0) + 1, at: seen?.at ?? now });
      if (timedOut.size > MAX_KEPT) timedOut.delete(timedOut.keys().next().value as string);
    }
    throw err;
  }
}
