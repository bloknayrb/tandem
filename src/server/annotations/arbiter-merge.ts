/**
 * The write arbiter's field merge (#1920), split out of `write-arbiter.ts`
 * (#2553): which fields move together, and the patch that carries a losing
 * write onto the winner. Pure; the arbiter decides when to apply it.
 */

export type Rec = Record<string, unknown>;

/** Field groups. A field listed nowhere is its own group. */
export const DECISION = [
  "status",
  "resolvedBy",
  "dismissReason",
  "acceptedReplyId",
  "priorSuggestedText",
] as const;
// `author` and `color` belong here, not on their own: promotion changes the
// author (`import` -> `user`) and strips the color in the same write as the
// type and audience, so merged apart they could pair a comment with a note's
// color. The only other in-place write of either is the highlight recolor
// (#2553), which changes `color` alone, so it wins over a concurrent re-anchor
// as a governing change and keeps the re-anchor's range.
const IDENTITY = [
  "type",
  "audience",
  "promotedFrom",
  "promotedAt",
  "author",
  "color",
  "clientAttribution",
] as const;
const CONTENT = ["content", "suggestedText", "editedAt"] as const;
/** What says where an annotation is: replaced together or not at all. */
export const ANCHOR = [
  "range",
  "relRange",
  "textSnapshot",
  "textSnapshotTruncated",
  "textSnapshotBreaks",
] as const;
/** Bookkeeping, never merged: the repair writes its own `rev`. */
const BOOKKEEPING: ReadonlySet<string> = new Set(["rev"]);

const GROUPED: ReadonlySet<string> = new Set<string>([
  ...DECISION,
  ...IDENTITY,
  ...CONTENT,
  ...ANCHOR,
]);

export function isRecord(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => deepEqual(v, bb[i]));
  }
  const ka = Object.keys(a as Rec).filter((k) => (a as Rec)[k] !== undefined);
  const kb = Object.keys(b as Rec).filter((k) => (b as Rec)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Rec)[k], (b as Rec)[k]));
}

/**
 * Did this write accept a proposal? Only the browser's Accept writes the
 * proposal into the document (Claude's resolve never touches content), so when
 * both sides decided, a browser Accept is the decision the document text
 * already agrees with.
 */
function appliedText(base: Rec, side: Rec): boolean {
  return (
    base.status === "pending" &&
    side.status === "accepted" &&
    typeof side.suggestedText === "string"
  );
}

/**
 * The fields to change on the winner `w` so that it also carries the loser
 * `l`'s write, each with its new value (`undefined` = remove the field). Empty
 * when the winner already is the merge. Exported for the unit spec.
 */
export function mergePatch(
  base: Rec,
  w: Rec,
  l: Rec,
  opts: { loserIsBrowser: boolean },
): Map<string, unknown> {
  const patch = new Map<string, unknown>();
  const take = (fields: readonly string[]) => {
    for (const f of fields) if (!deepEqual(w[f], l[f])) patch.set(f, l[f]);
  };

  // A field both sides set to the SAME value is no side's change: two
  // Dismisses, or the sanitize migration of a legacy record's
  // `audience`/`type` (and a legacy `suggestion`'s content) that every
  // sanitized write carries. Counted as a change, that migration made a plain
  // re-anchor look like a governing write and let it beat a concurrent
  // Dismiss by clientID — so each test below asks whether a side changed a
  // field the OTHER side did not also change to the same value.
  const changedAlone = (fields: readonly string[], side: Rec, other: Rec) =>
    fields.some((f) => !deepEqual(base[f], side[f]) && !deepEqual(side[f], other[f]));
  const govL = changedAlone(DECISION, l, w) || changedAlone(IDENTITY, l, w);
  const govW = changedAlone(DECISION, w, l) || changedAlone(IDENTITY, w, l);
  const loserApplied = opts.loserIsBrowser && appliedText(base, l) && !appliedText(base, w);
  if (govL && (!govW || loserApplied)) {
    take(DECISION);
    take(IDENTITY);
    take(CONTENT);
  } else if (!govL && !govW) {
    if (changedAlone(CONTENT, l, w) && !changedAlone(CONTENT, w, l)) take(CONTENT);
  }
  // Otherwise the winner keeps all three groups.

  if (changedAlone(ANCHOR, l, w) && !changedAlone(ANCHOR, w, l)) take(ANCHOR);

  const singles = new Set([...Object.keys(base), ...Object.keys(w), ...Object.keys(l)]);
  for (const f of singles) {
    if (GROUPED.has(f) || BOOKKEEPING.has(f)) continue;
    if (!deepEqual(base[f], l[f]) && deepEqual(base[f], w[f])) take([f]);
  }
  return patch;
}
