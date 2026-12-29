// @vitest-environment happy-dom

/**
 * DiffView (ADR-057 PR 4). Both sides carry file text an outside writer or
 * Claude controls, so it must render as text, never as HTML.
 */

import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import DiffView from "../../src/client/components/DiffView.svelte";

afterEach(() => cleanup());

const props = (other: string, current: string, truncated = false) => ({
  props: {
    result: {
      ok: true as const,
      comparison: { current, other, otherLabel: "disk" as const, truncated },
    },
  },
});

describe("DiffView", () => {
  it("renders markup in either version as literal text", () => {
    const evil = '<img src=x onerror="window.__pwned=1"> and <b>bold</b>';
    const { container } = render(DiffView, props(`${evil}\n`, "safe\n"));
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="window.__pwned=1">');
  });

  it("marks removed and added lines, and says when there are no differences", () => {
    const { container, unmount } = render(DiffView, props("old\n", "new\n"));
    const kinds = [...container.querySelectorAll("[data-testid='diff-line']")].map((el) =>
      el.getAttribute("data-kind"),
    );
    expect(kinds).toEqual(["remove", "add"]);
    unmount();
    const same = render(DiffView, props("same\n", "same\n"));
    expect(same.container.querySelector("[data-testid='diff-none']")).toBeTruthy();
  });

  it("says when the versions were cut at the cap", () => {
    const { container } = render(DiffView, props("a\n", "b\n", true));
    expect(container.querySelector("[data-testid='diff-truncated']")).toBeTruthy();
  });

  it("never says plainly 'No differences.' of a comparison that was cut", () => {
    const { container } = render(DiffView, props("a\n", "a\n", true));
    expect(container.querySelector("[data-testid='diff-none']")?.textContent?.trim()).toBe(
      "No differences in the part compared.",
    );
  });

  describe("a .pmd", () => {
    const view = (other: string, current: string, extra = {}, sideBySide = false) =>
      render(DiffView, {
        props: {
          sideBySide,
          result: {
            ok: true as const,
            comparison: {
              current,
              other,
              otherLabel: "disk" as const,
              truncated: false,
              format: "pmd",
              ...extra,
            },
          },
        },
      }).container;
    const q = (c: HTMLElement, id: string) =>
      c.querySelector(`[data-testid='${id}']`)?.textContent?.trim() ?? "";

    it.each([
      ["a\n", "b\n", {}],
      ["a\n", "a\n", {}],
      ["a\n", "a\n", { truncated: true }],
    ])("always says that only the text is compared, and never 'No differences'", (o, c, extra) => {
      for (const wide of [false, true]) {
        const el = view(o, c, extra, wide);
        expect(q(el, "diff-pmd-note")).toContain("Only the text is compared");
        expect(q(el, "compare-live")).toContain("Only the text is compared");
        expect(el.textContent).not.toContain("No differences");
        expect(el.textContent).not.toContain("as saving would write it");
        cleanup();
      }
    });

    it("says when Tandem could not save into the file on disk", () => {
      expect(q(view("a\n", "b\n"), "diff-pmd-note")).not.toContain("can't save into");
      cleanup();
      const el = view("a\n", "b\n", { diskUnsafe: true });
      expect(q(el, "diff-pmd-note")).toContain("can't save into the file");
      expect(q(el, "compare-live")).toContain("can't save into the file");
    });
  });

  it("shows loading, then a failed fetch's message as text", () => {
    const loading = render(DiffView, { props: { result: null } });
    expect(loading.container.textContent).toContain("Comparing");
    loading.unmount();
    const failed = render(DiffView, {
      props: { result: { ok: false as const, message: "That backup no longer exists." } },
    });
    expect(failed.container.querySelector("[data-testid='compare-error']")?.textContent).toBe(
      "That backup no longer exists.",
    );
  });

  it("compares once per layout, however often the window crosses the width between them", async () => {
    const reads = vi.fn(() => "old\n");
    const comparison = {
      current: "new\n",
      get other() {
        return reads();
      },
      otherLabel: "disk" as const,
      truncated: false,
    };
    const result = { ok: true as const, comparison };
    const { rerender } = render(DiffView, { props: { result, sideBySide: true } });
    await rerender({ result, sideBySide: false });
    const once = reads.mock.calls.length;
    await rerender({ result, sideBySide: true });
    await rerender({ result, sideBySide: false });
    expect(once).toBe(2);
    expect(reads).toHaveBeenCalledTimes(once);
  });

  it("calls two level lines a change only when one is known to be the other edited", () => {
    const table = (other: string, current: string) => {
      const { container, unmount } = render(DiffView, {
        props: { ...props(other, current).props, sideBySide: true },
      });
      const text = container.querySelector("[data-testid='diff-table']")?.textContent ?? "";
      unmount();
      return text;
    };
    expect(table("a line\n", "a longer line\n")).toContain("Changed:");
    expect(table("a line\n", "one\ntwo\nthree\n")).not.toContain("Changed:");
  });

  it("announces the outcome it draws", () => {
    const { container } = render(DiffView, props("same\n", "same\n"));
    expect(container.querySelector("[data-testid='compare-live']")?.textContent).toBe(
      "No differences.",
    );
  });

  it("side by side: a named column each, level rows, and text that says which side differs", () => {
    const base = props("same\nold\ngone\n", "same\nnew\n");
    const { container } = render(DiffView, { props: { ...base.props, sideBySide: true } });
    const heads = [...container.querySelectorAll("th[scope='col']")].map((h) => h.textContent);
    expect(heads).toEqual(["The file on disk", "Your document now"]);
    const rows = [...container.querySelectorAll("[data-testid='diff-row']")];
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["same", "change", "change"]);
    const said = (r: Element) => r.textContent?.replace(/\s+/g, " ").trim();
    expect(said(rows[1])).toBe("Only here: old Only here: new");
    expect(said(rows[2])).toBe("Only here: gone");
    expect(rows[2].querySelectorAll("td")).toHaveLength(2);
    expect(container.querySelector("[data-testid='diff-line']")).toBeNull();
  });

  it("side by side renders markup as literal text", () => {
    const base = props("<b>x</b>\n", "<img src=y>\n");
    const { container } = render(DiffView, { props: { ...base.props, sideBySide: true } });
    expect(container.querySelector("b, img")).toBeNull();
    expect(container.textContent).toContain("<b>x</b>");
  });
});
