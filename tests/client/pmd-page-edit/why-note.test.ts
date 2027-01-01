import { describe, expect, it, vi } from "vitest";
import { MAX_EDIT_PAGES } from "../../../src/client/editor/pmd-page-edit/apply-layout";
import {
  editWhyNot,
  takesWhileEditing,
  waitClears,
} from "../../../src/client/editor/pmd-page-edit/mode";
import {
  CONFLICT_NOTE,
  editEndNote,
  editWhyNote,
  FACES_NOTE,
  NO_HITS_NOTE,
  NOT_AVAILABLE_NOTE,
  NOT_EXACT_NOTE,
  NOT_LIVE_NOTE,
  PROBLEM_NOTE,
  SLOW_NOTE,
  TOO_LONG_NOTE,
  WINDOW_NOTE,
} from "../../../src/client/editor/pmd-page-edit/why-note";
import type { PmdPages } from "../../../src/client/utils/pmd-pages";

const base: PmdPages = {
  key: "k",
  pages: 2,
  width: 612,
  height: 792,
  labels: ["1", "2"],
  problems: [],
  carriesFonts: true,
  replacedImages: 0,
  live: true,
  unmerged: false,
  hits: true,
  kinds: [],
  editOnPages: ["msedge"],
  layoutMs: 40,
};

const ZOOM_NOTE = "Editing on the page isn't available at this zoom.";

describe("editWhyNote", () => {
  it("gives each reason editWhyNot finds its own note, the zoom note for scale only", () => {
    const cases: [PmdPages, "msedge" | null, number, string][] = [
      [base, null, 1, WINDOW_NOTE],
      [{ ...base, editOnPages: [] }, "msedge", 1, NOT_AVAILABLE_NOTE],
      [{ ...base, live: false }, "msedge", 1, NOT_LIVE_NOTE],
      [{ ...base, live: false, unmerged: true }, "msedge", 1, CONFLICT_NOTE],
      [{ ...base, hits: false }, "msedge", 1, NO_HITS_NOTE],
      // The same note as the mode ending on "no-pages" (PR 3005 review 8).
      [{ ...base, pages: 0 }, "msedge", 1, editEndNote({ kind: "refused", reason: "no-pages" })],
      [{ ...base, pages: MAX_EDIT_PAGES + 1 }, "msedge", 1, TOO_LONG_NOTE],
      [{ ...base, layoutMs: 1200 }, "msedge", 1, SLOW_NOTE],
      [{ ...base, layoutMs: null }, "msedge", 1, SLOW_NOTE],
      [base, "msedge", 1.23, ZOOM_NOTE],
    ];
    for (const [pages, engine, scale, note] of cases) {
      const why = editWhyNot(pages, engine, scale);
      expect(why, JSON.stringify([engine, scale])).not.toBeNull();
      expect(editWhyNote(why!)).toBe(note);
      if (!why!.startsWith("scale ")) expect(editWhyNote(why!)).not.toBe(ZOOM_NOTE);
    }
    expect(editWhyNote("no-layout")).toBe(NOT_AVAILABLE_NOTE);
  });

  it("names a missing :has, not the zoom", () => {
    vi.stubGlobal("CSS", { supports: () => false });
    try {
      const why = editWhyNot(base, "msedge", 1);
      expect(why).toBe("no :has");
      expect(editWhyNote(why!)).toBe("This window can't run editing on the page.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("doesn't blame the file while the answer isn't the editor's text", () => {
    const why = editWhyNot({ ...base, live: false, pages: 500, unmerged: true }, "msedge", 1);
    expect(editWhyNote(why!)).toBe(CONFLICT_NOTE);
    expect(editWhyNote(editWhyNot({ ...base, live: false, pages: 500 }, "msedge", 1)!)).toBe(
      NOT_LIVE_NOTE,
    );
  });

  // Lists-and-quotes plan L0 (owed by PR 3005's reviews).
  it("says a reopened document's missing hits are the conflict's, under one", () => {
    const why = editWhyNot({ ...base, hits: false }, "msedge", 1, true, true);
    expect(why).toBe("conflict");
    expect(editWhyNote(why!)).toBe(CONFLICT_NOTE);
    expect(editWhyNot({ ...base, hits: false }, "msedge", 1, true, false)).toBe("no-hits");
  });

  // PR 3027 review 1, finding 7: no button for a mode that ends at once.
  it("offers no editing for text nested too deeply, with the note the mode would end on", () => {
    const why = editWhyNot(base, "msedge", 1, true, false, true);
    expect(why).toBe("too-deep");
    expect(editWhyNote(why!)).toBe(editEndNote({ kind: "refused", reason: "too-deep" }));
    expect(editWhyNot(base, "msedge", 1, true, false, false)).toBeNull();
  });

  it("names the file's problem when no pages are because of one", () => {
    const why = editWhyNot({ ...base, pages: 0 }, "msedge", 1);
    expect(editWhyNote(why!, true)).toBe(PROBLEM_NOTE);
    // Else the note the mode ends with when there are no pages (PR 3005 review 8).
    expect(editWhyNote(why!, false)).toBe(editEndNote({ kind: "refused", reason: "no-pages" }));
    // Only the empty layout: a long one's limit is its own.
    expect(editWhyNote(`pages ${MAX_EDIT_PAGES + 1}`, true)).toBe(TOO_LONG_NOTE);
  });

  it("lets the mode wait out only the reasons that pass", () => {
    for (const why of ["not-live", "no-hits", "pages 0"] as const)
      expect(waitClears(why)).toBe(true);
    for (const why of [
      "unmerged",
      "conflict",
      "pages 80",
      "slow 1200 ms",
      "scale 1.5",
      "no :has",
      "not-offered",
    ] as const)
      expect(waitClears(why)).toBe(false);
  });

  it("keeps the last good answer for no hits under a conflict while editing", () => {
    // PR 3027 review 7, finding 1: the mode ends itself, after a composition.
    expect(editWhyNot({ ...base, hits: false }, "msedge", 1, false, true)).toBe("conflict");
    expect(takesWhileEditing({ ...base, hits: false }, "msedge", 1)).toBe(false);
    expect(takesWhileEditing({ ...base, unmerged: true }, "msedge", 1)).toBe(true);
    expect(takesWhileEditing(base, "msedge", 1)).toBe(true);
  });

  it("blames the window, not the document, for a window that can't run the mode", () => {
    expect(editWhyNote("no-engine")).toBe(WINDOW_NOTE);
    expect(editWhyNote("no :has")).toBe(WINDOW_NOTE);
  });

  it("gives a reason it doesn't know a note all the same", () => {
    expect(editWhyNote("width 900" as never)).toBe(NOT_AVAILABLE_NOTE);
  });
});

describe("editEndNote", () => {
  it("says the fonts can't be used when they were turned down (fault 9), not that the page failed", () => {
    expect(editEndNote({ kind: "refused", reason: "faces-refused" })).toBe(FACES_NOTE);
    expect(editEndNote({ kind: "refused", reason: "faces" })).toBe(NOT_EXACT_NOTE);
    expect(editEndNote({ kind: "failed" })).toBe(NOT_EXACT_NOTE);
    expect(editEndNote({ kind: "refused", reason: "not-live" })).toBe(NOT_LIVE_NOTE);
    expect(editEndNote({ kind: "refused", reason: "conflict" })).toBe(CONFLICT_NOTE);
    expect(editEndNote({ kind: "refused", reason: "too-long" })).toBe(TOO_LONG_NOTE);
    expect(editEndNote({ kind: "refused", reason: "not-offered" })).toBe(NOT_AVAILABLE_NOTE);
    expect(editEndNote({ kind: "display" })).toMatch(/whole-pixel/);
    expect(editEndNote({ kind: "pages-unavailable" })).toBe("Pages aren't available right now.");
    expect(editEndNote({ kind: "refused", reason: "no-pages" })).toBe(
      "Pages aren't available right now.",
    );
    expect(editEndNote({ kind: "refused", reason: "no-hits" })).toBe(NO_HITS_NOTE);
  });
});
