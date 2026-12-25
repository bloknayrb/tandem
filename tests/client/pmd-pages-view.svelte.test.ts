// @vitest-environment happy-dom

/**
 * The Pages view must ask for its layout once when it opens, then only after
 * an edit or the window returning to the front. The desktop test of PR 2798
 * found the opening effect tracking `pages`, so each answer asked again: about
 * 480 requests a second while idle. This mounts the real component and counts.
 */

import { render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import PmdPages from "../../src/client/editor/PmdPages.svelte";
import { setPmdPagesMode } from "../../src/client/utils/pmd-pages-mode.svelte.js";
import { API_PMD_PAGE, API_PMD_PAGES } from "../../src/shared/api-paths.js";
import { Y_MAP_DIRTY, Y_MAP_DOCUMENT_META } from "../../src/shared/constants.js";

const key = `${"a".repeat(64)}:${"b".repeat(16)}`;
const answer = {
  key,
  pages: 1,
  width: 595,
  height: 842,
  labels: ["1"],
  problems: [],
  replacedImages: 0,
  live: true,
  hits: false,
  kinds: [],
};

class Inert {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let pagesCalls = 0;

beforeEach(() => {
  pagesCalls = 0;
  vi.stubGlobal("ResizeObserver", Inert);
  vi.stubGlobal("IntersectionObserver", Inert);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      // A real round trip yields to timers; without this a loop never lets the test's wait end.
      await new Promise((r) => setTimeout(r, 1));
      if (url.includes(`${API_PMD_PAGES}?`)) {
        pagesCalls++;
        return new Response(JSON.stringify(answer), { status: 200 });
      }
      if (url.includes(`${API_PMD_PAGE}?`)) return new Response("{}", { status: 404 });
      return new Response("{}", { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PmdPages", () => {
  it("asks for the layout once while nothing changes", async () => {
    setPmdPagesMode("doc-idle", "pages");
    const ydoc = new Y.Doc();
    const { unmount } = render(PmdPages, { documentId: "doc-idle", ydoc, editor: null });
    await new Promise((r) => setTimeout(r, 300));
    expect(pagesCalls).toBe(1);
    unmount();
  });

  // The desktop test of the combined .pmd work: a live layout of a saved file
  // said "Pages include your unsaved edits."
  it("says the pages are the saved file when nothing is unsaved", async () => {
    setPmdPagesMode("doc-saved", "pages");
    const ydoc = new Y.Doc();
    const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
    meta.set(Y_MAP_DIRTY, false);
    const { container, unmount } = render(PmdPages, {
      documentId: "doc-saved",
      ydoc,
      editor: null,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(container.textContent).toContain("Pages show the file as saved.");
    expect(container.textContent).not.toContain("unsaved edits");
    meta.set(Y_MAP_DIRTY, true);
    await new Promise((r) => setTimeout(r, 10));
    expect(container.textContent).toContain("Pages include your unsaved edits");
    unmount();
  });

  it("offers Export as PDF only for a file on this computer", async () => {
    setPmdPagesMode("doc-pdf", "pages");
    const ydoc = new Y.Doc();
    const tab = { fileName: "r.pmd", filePath: "/d/r.pmd", source: "file" as const };
    const file = render(PmdPages, { documentId: "doc-pdf", ydoc, editor: null, tab });
    await new Promise((r) => setTimeout(r, 20));
    expect(file.container.querySelector('[data-testid="pmd-pdf-export"]')).not.toBeNull();
    file.unmount();
    const up = render(PmdPages, {
      documentId: "doc-pdf",
      ydoc,
      editor: null,
      tab: { ...tab, filePath: "upload://r.pmd", source: "upload" as const },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(up.container.querySelector('[data-testid="pmd-pdf-export"]')).toBeNull();
    up.unmount();
  });
});
