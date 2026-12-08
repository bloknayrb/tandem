// @vitest-environment happy-dom

/**
 * #2692: the empty annotation list told the user to "Open a document to get
 * started" while a document was open. The prompt is for the no-document case
 * only; an open document with no annotations just says so.
 *
 * SidePanel keys this on `documentId` (App.svelte passes `activeTab?.id`, so
 * it is undefined only with no tab open), not on `ydoc`, which can be null
 * for a tab that exists.
 */

import { render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import SidePanel from "../../src/client/panels/SidePanel.svelte";
import type { UseAnnotationReviewReturn } from "../../src/client/panels/useAnnotationReview.svelte";

function makeReview(): UseAnnotationReviewReturn {
  return {
    resolveAnnotation: vi.fn(),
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
}

function renderEmpty(documentId: string | undefined) {
  return render(SidePanel, {
    props: {
      annotations: [],
      editor: null,
      ydoc: documentId ? new Y.Doc() : null,
      documentId,
      activeAnnotationId: null,
      onActiveAnnotationChange: vi.fn(),
      review: makeReview(),
    },
  });
}

describe("SidePanel empty state (#2692)", () => {
  it("does not ask for a document while one is open", () => {
    const { container, unmount } = renderEmpty("doc-a");
    const text = container.textContent ?? "";
    expect(text).toContain("No annotations yet.");
    expect(text).not.toContain("Open a document");
    unmount();
  });

  it("asks for a document when none is open", () => {
    const { container, unmount } = renderEmpty(undefined);
    expect(container.textContent ?? "").toContain(
      "No annotations yet. Open a document to get started.",
    );
    unmount();
  });
});
