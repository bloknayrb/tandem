import { describe, expect, it } from "vitest";
import { displayStatus } from "../../src/client/panels/annotation-card-helpers.js";
import {
  revertedToPending,
  withoutResolutionProvenance,
} from "../../src/client/panels/resolution-provenance.js";
import { DECISION } from "../../src/server/annotations/arbiter-merge.js";
import { dismissedPayload, narrowForChannel } from "../../src/server/annotations/projection.js";
import { formatEventContent } from "../../src/shared/events/types.js";
import { findRetypedSpan } from "../../src/shared/retype.js";
import { sanitizeAnnotation } from "../../src/shared/sanitize.js";
import type { Annotation } from "../../src/shared/types.js";

/**
 * The data half of auto-dismiss on deleted text: the `dismissReason` field's
 * life cycle (kept only while dismissed, stripped by every revert, merged with
 * the decision it describes) and what Claude is told.
 */

const base = {
  id: "a1",
  author: "claude",
  type: "comment",
  audience: "outbound",
  range: { from: 0, to: 4 },
  content: "c",
  status: "dismissed",
  timestamp: 1,
  textSnapshot: "beta",
  dismissReason: "text-deleted",
} as Annotation;

describe("findRetypedSpan", () => {
  it("finds the exact text, at an offset when given one", () => {
    expect(findRetypedSpan("beta", "beta delta")).toBe(0);
    expect(findRetypedSpan("beta", "x beta", 2)).toBe(2);
    // Shifted, not deleted: the nearest occurrence to `at` counts.
    expect(findRetypedSpan("beta", "x beta", 0)).toBe(2);
    expect(findRetypedSpan("the", "the cat and the dog", 12)).toBe(12);
    expect(findRetypedSpan("the", "the cat and the dog", 3)).toBe(0);
    expect(findRetypedSpan("beta", "Beta")).toBeNull();
    expect(findRetypedSpan("", "anything")).toBeNull();
  });

  it("counts only a copy on word boundaries", () => {
    expect(findRetypedSpan("art", "Start a war")).toBeNull();
    expect(findRetypedSpan("cat", "concatenate")).toBeNull();
    expect(findRetypedSpan("art", "Start an art class")).toBe(9);
    // An edge that is not a word character needs no boundary.
    expect(findRetypedSpan(" beta", "alpha beta")).toBe(5);
    expect(findRetypedSpan("beta,", "beta,gamma")).toBe(0);
  });
});

describe("dismissReason through sanitize", () => {
  it("is kept on a dismissed record", () => {
    expect(sanitizeAnnotation(base, () => {}).dismissReason).toBe("text-deleted");
  });

  it("is dropped from any other status, and junk is dropped", () => {
    expect(
      sanitizeAnnotation({ ...base, status: "pending" }, () => {}).dismissReason,
    ).toBeUndefined();
    expect(
      sanitizeAnnotation({ ...base, dismissReason: "nope" as never }, () => {}).dismissReason,
    ).toBeUndefined();
  });
});

describe("dismissReason is resolution provenance", () => {
  it("every revert strips it", () => {
    expect(revertedToPending(base).dismissReason).toBeUndefined();
    expect(withoutResolutionProvenance(base).dismissReason).toBeUndefined();
  });

  it("merges with the decision it describes", () => {
    expect(DECISION).toContain("dismissReason");
  });

  it("the card reads 'text deleted', for a user's own comment too", () => {
    expect(displayStatus(base)).toBe("text deleted");
    expect(displayStatus({ ...base, author: "user" })).toBe("text deleted");
    expect(displayStatus({ ...base, dismissReason: undefined, author: "user" })).toBe("resolved");
    expect(displayStatus({ ...base, dismissReason: undefined })).toBe("dismissed");
  });
});

describe("what Claude is told", () => {
  it("the dismissed event carries the reason and says the text was deleted", () => {
    const narrowed = narrowForChannel(base, { onLossy: () => {}, onRefused: () => {} });
    if (!narrowed) throw new Error("a Claude comment must be channel-eligible");
    const payload = dismissedPayload(narrowed);
    expect(payload.reason).toBe("text-deleted");
    const text = formatEventContent({
      id: "e",
      type: "annotation:dismissed",
      timestamp: 1,
      documentId: "d",
      payload,
    });
    expect(text).toContain("deleted the text of annotation a1");
  });

  it("a plain dismissal reads as before", () => {
    const narrowed = narrowForChannel(
      { ...base, dismissReason: undefined },
      { onLossy: () => {}, onRefused: () => {} },
    );
    if (!narrowed) throw new Error("eligible");
    const payload = dismissedPayload(narrowed);
    expect("reason" in payload).toBe(false);
    expect(
      formatEventContent({ id: "e", type: "annotation:dismissed", timestamp: 1, payload }),
    ).toContain("User dismissed annotation a1");
  });
});
