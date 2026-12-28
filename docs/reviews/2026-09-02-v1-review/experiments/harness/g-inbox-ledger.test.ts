/**
 * SUPERSEDED by `tests/server/inbox-ledger-undo.test.ts` (#1770, 2026-09-07).
 *
 * This file is a frozen review artifact — it lives outside `tests/`, so vitest
 * never collects it, and its first case asserts the BUG (`userResponses`
 * empty after an undo). That assertion is now false: `inboxLedgerKey` keys a
 * Claude-authored record on `(id, status)`, so the dismissal surfaces. Do not
 * "fix" this file — read the real spec instead, which also carries the dedup
 * row this one lacks.
 *
 * The SECOND case is #1826's, not #1770's, and still reproduces.
 */

import { describe, expect, it } from "vitest";
import { processInboxAnnotations } from "../../../../../src/server/inbox/annotations.js";
import type { Annotation } from "../../../../../src/shared/types.js";

const base: Annotation = {
  id: "c1", author: "claude", type: "comment", range: { from: 0, to: 5 } as any,
  content: "x", status: "accepted", timestamp: 1, textSnapshot: "hello", suggestedText: "HELLO",
} as Annotation;

describe("inbox ledger after undo", () => {
  it("does not re-surface a second decision after an undo (accept -> poll -> undo -> dismiss -> poll)", () => {
    const surfaced = new Map<string, number>();
    const r1 = processInboxAnnotations([base], "hello world", surfaced, (a) => a, "doc", "tandem", () => false);
    expect(r1.userResponses.map((a) => a.status)).toEqual(["accepted"]);
    // user clicks Undo, then Dismiss
    const dismissed = { ...base, status: "dismissed" } as Annotation;
    const r2 = processInboxAnnotations([dismissed], "hello world", surfaced, (a) => a, "doc", "tandem", () => false);
    console.log("second poll userResponses:", r2.userResponses.map((a) => a.status));
    expect(r2.userResponses).toHaveLength(0); // documents the bug: the dismiss is never pulled
  });
  it("surfaces a user comment Claude resolved as a fresh userAction (no status gate on the user bucket)", () => {
    const surfaced = new Map<string, number>();
    const userDismissed = { id: "u1", author: "user", type: "comment", range: { from: 0, to: 5 }, content: "please fix", status: "dismissed", timestamp: 1 } as unknown as Annotation;
    const r = processInboxAnnotations([userDismissed], "hello world", surfaced, (a) => a, "doc", "tandem", () => false);
    console.log("dismissed user comment in userActions:", r.userActions.length);
    expect(r.userActions).toHaveLength(1);
  });
});
