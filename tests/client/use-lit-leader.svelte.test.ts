// @vitest-environment happy-dom
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLitLeader,
  type LitLeader,
  TEXT_HOVER_DELAY_MS,
} from "../../src/client/hooks/useLitLeader.svelte.js";
import type { Annotation } from "../../src/shared/types.js";

const ann = (id: string, status = "pending") => ({ id, status }) as unknown as Annotation;

let cards = $state<Annotation[]>([]);
let active = $state<string | null>(null);
let under: string | null = null;
let lit: LitLeader;
let stop: () => void;

const mark = document.createElement("span");
mark.setAttribute("data-annotation-id", "whatever the DOM says");
const over = (init: object = {}) =>
  lit.overText({ target: mark, pointerType: "mouse", buttons: 0, ...init } as never);

beforeEach(() => {
  vi.useFakeTimers();
  cards = [ann("a"), ann("b"), ann("c")];
  active = null;
  under = null;
  stop = $effect.root(() => {
    lit = createLitLeader({
      getAnnotations: () => cards,
      getActiveId: () => active,
      idAt: () => under,
    });
  });
  flushSync();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("the lit leader line", () => {
  it("is the card under the pointer, else the keyboard's, else the one in review", () => {
    active = "a";
    flushSync();
    expect(lit.id).toBe("a");
    lit.focusCard("b");
    expect(lit.id).toBe("b");
    lit.hoverCard("c");
    expect(lit.id).toBe("c");
    lit.hoverCard(null);
    expect(lit.id).toBe("b");
    lit.focusCard(null);
    expect(lit.id).toBe("a");
  });

  it("follows the review when it moves on with the keyboard still in a card", () => {
    lit.focusCard("b");
    active = "a";
    flushSync();
    expect(lit.id).toBe("a");
  });

  it("passes over an annotation without a card", () => {
    active = "a";
    flushSync();
    lit.hoverCard("b");
    cards = [ann("a"), ann("b", "accepted")];
    expect(lit.id).toBe("a");
    lit.hoverCard("a highlight");
    expect(lit.id).toBe("a");
  });

  it("lights from the text only once the pointer has rested there", () => {
    under = "b";
    over();
    vi.advanceTimersByTime(TEXT_HOVER_DELAY_MS - 1);
    expect(lit.id).toBeNull();
    vi.advanceTimersByTime(1);
    expect(lit.id).toBe("b");
    lit.leaveText();
    expect(lit.id).toBeNull();
  });

  it("stays with the first text when the pointer only crosses another", () => {
    lit.hoverCard("a");
    under = "b";
    over();
    under = "a";
    over();
    vi.runAllTimers();
    expect(lit.id).toBe("a");
  });

  it("does not light after the pointer has gone, or been pressed", () => {
    under = "b";
    over();
    lit.leaveText();
    vi.runAllTimers();
    expect(lit.id).toBeNull();
  });

  it("does not light for a touch or while a selection is dragged", () => {
    under = "b";
    over({ pointerType: "touch" });
    over({ buttons: 1 });
    vi.runAllTimers();
    expect(lit.id).toBeNull();
  });
});
