// @vitest-environment happy-dom
/**
 * #989: accept or dismiss several picked comments together. Mounted through
 * SidePanelHarness for the reason given in `side-panel-filter-bar.test.ts`.
 */
import { fireEvent } from "@testing-library/dom";
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { UseAnnotationReviewReturn } from "../../src/client/panels/useAnnotationReview.svelte";
import type { Annotation } from "../../src/shared/types";
import { makeAnnotation } from "../helpers/ydoc-factory";
import SidePanelHarness from "./fixtures/SidePanelHarness.svelte";

afterEach(cleanup);

const comment = (id: string, from: number, extra: Partial<Annotation> = {}): Annotation =>
  makeAnnotation({
    id,
    author: "claude",
    type: "comment",
    content: id,
    status: "pending",
    range: { from, to: from + 5 } as Annotation["range"],
    ...extra,
  } as Parameters<typeof makeAnnotation>[0]) as Annotation;

const THREE = [comment("a", 0), comment("b", 10), comment("c", 20)];

function mount(annotations = THREE, activeAnnotationId: string | null = null) {
  const resolveAnnotation = vi.fn();
  const onActiveAnnotationChange = vi.fn();
  const review: UseAnnotationReviewReturn = {
    resolveAnnotation,
    acceptReplySuggestion: vi.fn(),
    undoResolveAnnotation: vi.fn(() => false),
    handleAccept: vi.fn(),
    handleDismiss: vi.fn(),
    scrollToAnnotation: vi.fn(),
    getRecentlyResolved: () => new Set<string>(),
    forgetResolved: vi.fn(),
    getReviewIndex: () => 0,
    getReviewTargets: () => [],
    isTargetLost: () => false,
  };
  const { container, component } = render(SidePanelHarness, {
    props: {
      ydoc: new Y.Doc(),
      review,
      initialDocumentId: "doc-a",
      initialAnnotations: annotations,
      activeAnnotationId,
      onActiveAnnotationChange,
    },
  });
  const find = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    container.querySelector<T>(`[data-testid='${id}']`);
  const click = async (id: string) => {
    const el = find(id);
    if (!el) throw new Error(`${id} is not rendered`);
    await fireEvent.click(el);
    await tick();
  };
  const text = () => container.textContent?.replace(/\s+/g, " ");
  const pick = (id: string) => click(`annotation-pick-checkbox-${id}`);
  const count = () => find("bulk-selected-count")?.textContent?.trim();
  return {
    component,
    text,
    find,
    click,
    pick,
    count,
    resolveAnnotation,
    onActiveAnnotationChange,
    review,
  };
}

describe("SidePanel card focus request (#928)", () => {
  const card = (m: ReturnType<typeof mount>, id: string) =>
    m.find<HTMLElement>(`annotation-card-${id}`);
  const settle = async () => {
    await tick();
    await tick();
  };

  it("focuses the card, clearing a filter only when it hides that card", async () => {
    const m = mount([...THREE, comment("mine", 30, { author: "user" })]);
    await m.click("filter-bar-toggle");
    await m.click("filter-author-user");
    expect(card(m, "a")).toBeNull();

    m.component.requestCardFocus({ id: "mine", documentId: "doc-a", nonce: 1 });
    await settle();
    expect(document.activeElement).toBe(card(m, "mine"));
    expect(card(m, "a")).toBeNull();

    m.component.requestCardFocus({ id: "a", documentId: "doc-a", nonce: 2 });
    await settle();
    expect(document.activeElement).toBe(card(m, "a"));
  });

  it("ignores a request made in another document", async () => {
    const m = mount();
    m.component.requestCardFocus({ id: "a", documentId: "doc-b", nonce: 1 });
    await settle();
    expect(document.activeElement).not.toBe(card(m, "a"));
  });
});

describe("SidePanel select mode (#989)", () => {
  it("resolves only the picked cards, last in the document first, after a confirm", async () => {
    const m = mount();
    expect(m.find("annotation-pick-checkbox-a")).toBeNull();
    await m.click("bulk-select-btn");
    expect(m.count()).toBe("0 of 3 selected");
    expect(m.find("bulk-accept-selected-btn")?.disabled).toBe(true);
    expect(document.activeElement).toBe(m.find("bulk-select-all"));

    await m.pick("a");
    await m.pick("c");
    expect(m.count()).toBe("2 of 3 selected");
    expect(m.review.scrollToAnnotation).not.toHaveBeenCalled();

    await m.click("bulk-accept-selected-btn");
    expect(m.resolveAnnotation).not.toHaveBeenCalled();
    expect(m.text()).toContain("Accept 2 selected?");
    await m.click("bulk-confirm-btn");
    expect(m.resolveAnnotation.mock.calls).toEqual([
      ["c", "accepted"],
      ["a", "accepted"],
    ]);
  });

  it("the top box picks all, shows a partial pick, and clears", async () => {
    const m = mount();
    await m.click("bulk-select-btn");
    const all = m.find<HTMLInputElement>("bulk-select-all")!;
    await m.pick("b");
    expect(all.indeterminate).toBe(true);
    await m.click("bulk-select-all");
    expect(m.count()).toBe("3 of 3 selected");
    expect([all.checked, all.indeterminate]).toEqual([true, false]);
    await m.click("bulk-select-all");
    expect(m.count()).toBe("0 of 3 selected");
  });

  it("an armed confirm survives a new comment but not a change to the picks", async () => {
    const m = mount();
    await m.click("bulk-select-btn");
    await m.pick("a");
    await m.pick("b");
    await m.click("bulk-dismiss-selected-btn");
    m.component.setAnnotations([...THREE, comment("d", 30)]);
    await tick();
    expect(m.text()).toContain("Dismiss 2 selected?");

    m.component.setAnnotations([
      { ...THREE[0], status: "dismissed" } as Annotation,
      ...THREE.slice(1),
    ]);
    await tick();
    expect(m.find("bulk-confirm-btn")).toBeNull();
    expect(m.count()).toBe("1 of 2 selected");

    // Undo brings the card back, unpicked.
    m.component.setAnnotations(THREE);
    await tick();
    expect(m.count()).toBe("1 of 3 selected");
  });

  it("ends when nothing is left, on Done, and on a document change", async () => {
    const m = mount();
    await m.click("bulk-select-btn");
    await m.pick("a");
    m.component.setAnnotations([]);
    await tick();
    m.component.setAnnotations(THREE);
    await tick();
    expect(m.find("bulk-accept-btn")).not.toBeNull();

    await m.click("bulk-select-btn");
    expect(m.count()).toBe("0 of 3 selected");
    m.component.setDocumentId("doc-b");
    await tick();
    expect(m.find("bulk-selected-count")).toBeNull();

    await m.click("bulk-select-btn");
    await m.click("bulk-select-done-btn");
    expect(document.activeElement).toBe(m.find("bulk-select-btn"));
  });

  it("offers no box for your own comment or an unpromoted import", async () => {
    const m = mount([
      ...THREE.slice(0, 2),
      comment("mine", 30, { author: "user" }),
      comment("imp", 40, {
        author: "import",
        type: "note",
        audience: "private",
      } as Partial<Annotation>),
    ]);
    await m.click("bulk-select-btn");
    expect(m.count()).toBe("0 of 2 selected");
    expect(m.find("annotation-pick-checkbox-a")).not.toBeNull();
    expect(m.find("annotation-pick-checkbox-mine")).toBeNull();
    expect(m.find("annotation-pick-checkbox-imp")).toBeNull();
  });

  it("lets go of the open card before resolving it, in Accept All too", async () => {
    const m = mount(THREE, "b");
    m.resolveAnnotation.mockImplementation(() => {
      expect(m.onActiveAnnotationChange).toHaveBeenCalledExactlyOnceWith(null);
    });
    await m.click("bulk-accept-btn");
    await m.click("bulk-confirm-btn");
    expect(m.resolveAnnotation.mock.calls.map(([id]) => id)).toEqual(["c", "b", "a"]);
  });
});
