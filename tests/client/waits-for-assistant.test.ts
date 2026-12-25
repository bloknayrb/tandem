// @vitest-environment happy-dom

/** The "Waiting" pill's rule (#2461), and the card that draws it. */
import { cleanup, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation, AnnotationReply } from "../../src/shared/types";

const flag = vi.hoisted(() => ({ on: true }));
vi.mock(import("../../src/shared/constants"), async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/shared/constants")>();
  return Object.defineProperty({ ...real }, "BYO_MODELS_ENABLED", {
    get: () => flag.on,
    enumerable: true,
  });
});
const chat = vi.hoisted(() => ({ localSince: null as number | null }));
vi.mock(import("../../src/client/hooks/useChatAnswerer.svelte"), async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/client/hooks/useChatAnswerer.svelte")>();
  return {
    ...real,
    createChatAnswerer: () =>
      Object.defineProperty(real.createChatAnswerer(), "localSince", {
        get: () => chat.localSince,
      }),
  };
});

const { waitsForAssistant } = await import("../../src/client/panels/waits-for-assistant");
const { default: AnnotationCard } = await import("../../src/client/panels/AnnotationCard.svelte");

const SINCE = 1000;
const comment = (extra: Partial<Annotation> = {}): Annotation =>
  ({
    id: "c",
    type: "comment",
    author: "user",
    audience: "outbound",
    status: "pending",
    content: "Tighten this",
    range: { from: 0, to: 1 },
    timestamp: SINCE + 1,
    ...extra,
  }) as Annotation;
const answer = (extra: Partial<AnnotationReply> = {}): AnnotationReply => ({
  id: "r",
  annotationId: "c",
  author: "claude",
  text: "Done",
  timestamp: SINCE + 2,
  ...extra,
});
const waits = (
  a: Annotation,
  replies: AnnotationReply[] = [],
  since: number | null = SINCE,
  aiDisabled = false,
) => waitsForAssistant(a, replies, since, aiDisabled);

beforeEach(() => {
  flag.on = true;
  chat.localSince = null;
});
afterEach(() => cleanup());

describe("waitsForAssistant", () => {
  it("a comment written, edited, or sent on from a note during the period waits", () => {
    expect(waits(comment({ timestamp: SINCE }))).toBe(true);
    expect(waits(comment({ timestamp: 1, editedAt: SINCE + 1 }))).toBe(true);
    expect(waits(comment({ timestamp: 1, promotedFrom: "note", promotedAt: SINCE + 1 }))).toBe(
      true,
    );
    expect(waits(comment({ suggestedText: "Tighter" }))).toBe(true);
  });

  it("one from before the period does not: the assistant may have read it", () => {
    expect(waits(comment({ timestamp: SINCE - 1 }))).toBe(false);
  });

  it("nothing waits outside a period, with its start unknown, the AI refused, or the flag off", () => {
    expect(waits(comment(), [], null)).toBe(false);
    expect(waits(comment(), [], SINCE, true)).toBe(false);
    flag.on = false;
    expect(waits(comment())).toBe(false);
  });

  it("only the user's open comments that the assistant may see", () => {
    expect(waits(comment({ author: "claude" }))).toBe(false);
    expect(waits(comment({ author: "import" }))).toBe(false);
    expect(waits(comment({ type: "note", audience: "private" }))).toBe(false);
    expect(waits(comment({ audience: "private" }))).toBe(false);
    expect(waits(comment({ status: "accepted" }))).toBe(false);
    expect(waits(comment({ heldInSolo: true })), "the Held pill speaks").toBe(false);
  });

  it("the assistant's answer ends it; an acknowledgement, an older answer or the local model's does not", () => {
    expect(waits(comment(), [answer()])).toBe(false);
    expect(waits(comment(), [answer({ inProgress: true })])).toBe(true);
    expect(waits(comment({ editedAt: SINCE + 9 }), [answer()])).toBe(true);
    expect(waits(comment(), [answer({ author: "user" })])).toBe(true);
    expect(
      waits(comment(), [
        answer({ agentIdentity: { provider: "local-ollama", displayName: "Qwen" } }),
      ]),
    ).toBe(true);
  });
});

describe("the card", () => {
  const pill = (container: HTMLElement) =>
    container.querySelector("[data-testid='annotation-waiting-pill-c']");

  for (const [name, extra] of [
    ["a comment", {}],
    ["a suggestion", { suggestedText: "Tighter", textSnapshot: "Tight" }],
  ] as const) {
    it(`${name} wears the pill while it waits, and not otherwise`, async () => {
      const props = { annotation: comment(extra), aiDisabled: false };
      expect(pill(render(AnnotationCard, { props }).container)).toBeNull();
      cleanup();
      chat.localSince = SINCE;
      const { container } = render(AnnotationCard, { props });
      await waitFor(() => expect(pill(container)).not.toBeNull());
    });
  }
});
