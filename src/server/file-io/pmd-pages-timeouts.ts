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

/** Each input's time-outs, each within `KEEP_MS` of the one before, and when the latest was. */
const timedOut = new Map<string, { count: number; at: number }>();
const REFUSE_AFTER = 2;

/** A name for one input, from its parts in order. */
export function inputId(...parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(String(p.length)).update(":").update(p);
  return h.digest("hex");
}

/**
 * Run `job` for the input `input` names, or refuse it with `timeOut()` when that input ran
 * out of time `REFUSE_AFTER` times within `TIMED_OUT_KEEP_MS`. A job failing
 * with `isTimeOut` is counted, a success forgets the input, and any other
 * failure leaves its count alone.
 */
export async function unlessTimedOut<T>(
  input: () => string,
  job: () => Promise<T>,
  timeOut: () => Error,
  isTimeOut: (err: unknown) => boolean,
): Promise<T> {
  // The input is named only when there is a record to look in, or one to make.
  let named: string | undefined;
  const id = () => (named ??= input());
  sweep();
  if (timedOut.size > 0 && (timedOut.get(id())?.count ?? 0) >= REFUSE_AFTER) throw timeOut();
  try {
    const done = await job();
    sweep();
    if (timedOut.size > 0) timedOut.delete(id());
    return done;
  } catch (err) {
    // Only its own time-out counts. Another failure ("unavailable" behind
    // another file's time-out, say) leaves the count as it was.
    if (isTimeOut(err)) {
      // Read again: another ask for the same input may have counted meanwhile.
      sweep();
      const seen = timedOut.get(id());
      timedOut.delete(id());
      // The window runs from the latest time-out, so a refusal lasts `KEEP_MS`.
      timedOut.set(id(), { count: (seen?.count ?? 0) + 1, at: Date.now() });
      if (timedOut.size > MAX_KEPT) timedOut.delete(timedOut.keys().next().value as string);
    }
    throw err;
  }
}

/**
 * Drop every record whose latest time-out is `KEEP_MS` old, or in the future
 * (a clock set back), so an empty map means no input is worth naming.
 */
function sweep(): void {
  const now = Date.now();
  for (const [k, v] of timedOut) {
    if (now < v.at || now - v.at >= TIMED_OUT_KEEP_MS) timedOut.delete(k);
  }
}
