// @vitest-environment happy-dom

import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import PeekStrip from "../../src/client/panels/PeekStrip.svelte";
import type { Annotation } from "../../src/shared/types";

function makeAnnotation(overrides: Partial<Annotation> = {}): Annotation {
  return {
    id: "a1",
    type: "comment",
    author: "claude",
    status: "pending",
    content: "body",
    range: { from: 0, to: 1 },
    timestamp: 0,
    ...overrides,
  } as Annotation;
}

function renderStrip(annotations: Annotation[]) {
  return render(PeekStrip, {
    props: {
      side: "right" as const,
      onActivate: () => {},
      collapsed: true,
      kind: "annotations" as const,
      annotations,
    },
  });
}

function dotStyle(container: HTMLElement, id: string): string | null {
  return container.querySelector(`[data-testid='peek-dot-${id}']`)?.getAttribute("style") ?? null;
}

describe("PeekStrip per-agent dot color (#1123 M4)", () => {
  it("a claude comment WITH agentIdentity tints the dot with the per-agent token", () => {
    const { container } = renderStrip([
      makeAnnotation({ agentIdentity: { provider: "local-ollama", displayName: "Qwen" } }),
    ]);
    expect(dotStyle(container, "a1")).toContain("background: var(--tandem-agent-local-ollama);");
  });

  it("a claude comment WITHOUT agentIdentity adds no inline style (byte-identical dark)", () => {
    // No inline style ⇒ the `.peek-dot.claude` CSS class's --tandem-author-claude
    // renders exactly as before M4.
    const { container } = renderStrip([makeAnnotation()]);
    expect(dotStyle(container, "a1")).toBeNull();
  });

  it("a suggestion dot (comment + suggestedText) never takes the agent tint", () => {
    // dotClass → "suggest" (violet, author-agnostic by design), so even with an
    // agentIdentity present the per-agent tint must not apply.
    const { container } = renderStrip([
      makeAnnotation({
        suggestedText: "x",
        agentIdentity: { provider: "local-ollama", displayName: "Qwen" },
      }),
    ]);
    expect(dotStyle(container, "a1")).toBeNull();
  });

  it("a highlight dot never takes the agent tint", () => {
    const { container } = renderStrip([makeAnnotation({ type: "highlight" })]);
    expect(dotStyle(container, "a1")).toBeNull();
  });
});

describe("PeekStrip annotation dots — a promoted import keeps the import dot (#1714)", () => {
  // The sliver previews the rail it is hiding. `promotedAnnotation` rewrites
  // `author: "import" -> "user"`, so before this fix the preview dot said "the
  // user wrote this" while the card it previews said "From: <reviewer>" — the
  // same contradiction as the card, one surface over and far easier to miss.
  const promoted = () =>
    makeAnnotation({
      id: "ann-promoted",
      author: "user",
      importSource: { author: "Dana Reviewer", file: "/draft.docx" },
    });

  function dotClasses(container: HTMLElement, id: string): string[] {
    const dot = container.querySelector<HTMLElement>(`[data-testid='peek-dot-${id}']`);
    expect(dot, `expected a dot for ${id}`).not.toBeNull();
    return (dot?.className ?? "")
      .split(/\s+/)
      .filter((c) => c !== "peek-dot" && !c.startsWith("svelte-"));
  }

  it("paints the import dot for a promoted import", () => {
    const { container } = renderStrip([promoted()]);
    expect(dotClasses(container, "ann-promoted")).toEqual(["import"]);
  });

  it("still paints the user dot for an ordinary user comment", () => {
    // The negative control: without it, "always return import" passes above.
    const { container } = renderStrip([makeAnnotation({ id: "ann-plain", author: "user" })]);
    expect(dotClasses(container, "ann-plain")).toEqual(["user"]);
  });

  it("keeps type outranking author — a promoted import carrying a suggestion reads 'suggest'", () => {
    // `dotClass` checks highlight and suggestion BEFORE author, and threading
    // the display author through must not disturb that order: a suggestion is
    // what the reader acts on, and "import" would bury it.
    const { container } = renderStrip([
      makeAnnotation({
        id: "ann-suggest",
        author: "user",
        suggestedText: "replacement",
        importSource: { author: "Dana Reviewer", file: "/draft.docx" },
      }),
    ]);
    expect(dotClasses(container, "ann-suggest")).toEqual(["suggest"]);
  });
});

it("draws a stored author it doesn't know as the user's", () => {
  const author = "someone" as Annotation["author"];
  const { container } = renderStrip([makeAnnotation({ author })]);
  expect(container.querySelector("[data-testid='peek-dot-a1']")?.className).toContain("user");
});

describe("PeekStrip shows what is still open (#832)", () => {
  const at = (id: string, from: number, more: Partial<Annotation> = {}) =>
    makeAnnotation({ id, range: { from, to: from + 1 }, ...more } as Partial<Annotation>);
  const dots = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-testid^='peek-dot-']")].map((el) =>
      el.getAttribute("data-testid")?.replace("peek-dot-", ""),
    );

  it("one dot per open comment, in document order", () => {
    const { container } = renderStrip([
      at("late", 50),
      at("done", 1, { status: "accepted" }),
      at("mine", 20, { author: "user" }),
      at("my-highlight", 3, { type: "highlight", author: "user" }),
      at("my-note", 4, { type: "note", author: "user" }),
      at("early", 10),
    ]);
    expect(dots(container)).toEqual(["early", "mine", "late"]);
    expect(container.querySelector(".peek-count")).toBeNull();
    expect(container.querySelector(".peek-content")?.getAttribute("data-count")).toBe("03");
  });

  it("past 12, the first 12 with the total above them", () => {
    const { container } = renderStrip(Array.from({ length: 30 }, (_, i) => at(`c${i}`, i)));
    expect(dots(container)).toHaveLength(12);
    expect(container.querySelector(".peek-content")?.firstElementChild?.textContent).toBe("30");
  });

  it("caps the printed total at 99+", () => {
    const { container } = renderStrip(Array.from({ length: 100 }, (_, i) => at(`c${i}`, i)));
    expect(container.querySelector(".peek-count")?.textContent).toBe("99+");
  });
});
