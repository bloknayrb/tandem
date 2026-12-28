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
    isTextGone: () => false,
  };
}

function emptyStateText(documentId: string | undefined, ydoc: Y.Doc | null): string {
  const { container, unmount } = render(SidePanel, {
    props: {
      annotations: [],
      editor: null,
      ydoc,
      documentId,
      activeAnnotationId: null,
      onActiveAnnotationChange: vi.fn(),
      review: makeReview(),
    },
  });
  const text = container.textContent ?? "";
  unmount();
  ydoc?.destroy();
  return text;
}

describe("SidePanel empty state (#2692)", () => {
  it("does not ask for a document while one is open", () => {
    const text = emptyStateText("doc-a", new Y.Doc());
    expect(text).toContain("No annotations yet.");
    expect(text).not.toContain("Open a document");
  });

  it("keys on the tab, not the Y.Doc: an open tab whose ydoc is null is not asked either", () => {
    expect(emptyStateText("doc-a", null)).not.toContain("Open a document");
  });

  it("asks for a document when none is open", () => {
    expect(emptyStateText(undefined, null)).toContain(
      "No annotations yet. Open a document to get started.",
    );
  });
});
