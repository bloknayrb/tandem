import { expect, type Page, test } from "@playwright/test";
import { sampleIncompleteNodes } from "./axe-incomplete-sampler.js";

/**
 * Fixture pages for the page-side half of #1721's per-node gate: the
 * behind-modal rule's bookkeeping (`ModalScope` in accessibility.spec.ts),
 * which the full-app scans exercise only on the nodes the app happens to
 * have. Each case builds the layering directly and reads the sampler's raw
 * result, so a change to which notes are kept shows up here even when no live
 * surface has such a node.
 */

const STYLE = `
<style>
  body { margin: 0; font: 16px/20px Arial, sans-serif; background: #fff; }
  #page { position: absolute; left: 40px; top: 40px; }
  #pt { color: #111; background: #eee; padding: 4px 6px; border: 0; font: inherit; }
  .scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.4); }
  .layer { position: fixed; top: 0; height: 120px; }
  .opaque { background: #fff; }
  .tint { background: rgba(255, 255, 255, 0.5); }
  .toast { position: fixed; left: 0; top: 0; width: 200px; height: 120px; background: rgba(255, 255, 255, 0.5); }
</style>`;

/** A page button, then a scrim holding one aria-modal dialog. */
function fixture(opts: { dialogLayer?: string; toast?: boolean }): string {
  const dialog = `<div role="dialog" aria-modal="true">
      ${opts.dialogLayer ?? ""}
      <p style="position: fixed; left: 300px; top: 200px; margin: 0">dialog text</p>
    </div>`;
  return `${STYLE}
    <div id="page"><button id="pt">Bold</button></div>
    <div class="scrim">${dialog}</div>
    ${opts.toast ? '<div class="toast"></div>' : ""}`;
}

const NODE = [{ target: ["#pt"], html: '<button id="pt">', messageKey: "bgOverlap" }];

async function sample(page: Page, scrim: string | null = ".scrim") {
  const [s] = await sampleIncompleteNodes(page, NODE, scrim ?? undefined);
  return s;
}

/** The text box's right edge, so a cover can be placed relative to it. */
async function textRight(page: Page): Promise<number> {
  return page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("#pt")!.firstChild!);
    return range.getBoundingClientRect().right;
  });
}

test.describe("axe incomplete sampler — behind-modal bookkeeping", () => {
  test("page text under the scrim alone is behind the modal, with nothing kept", async ({
    page,
  }) => {
    await page.setContent(fixture({}));
    const s = await sample(page);
    expect(s.behindModal).not.toBeNull();
    expect(s.coveredBy).toBeNull();
    expect(s.unresolvable).toEqual([]);
  });

  test("without a declared scrim, the same overlay is never set aside", async ({ page }) => {
    await page.setContent(fixture({}));
    const s = await sample(page, null);
    expect(s.behindModal).toBeNull();
    expect(s.unresolvable).toContain("painted over by <div.scrim>");
  });

  test("a declared scrim selector that matches nothing never sets the overlay aside", async ({
    page,
  }) => {
    await page.setContent(fixture({}));
    const s = await sample(page, ".no-such-scrim");
    expect(s.behindModal).toBeNull();
    expect(s.unresolvable).toContain("painted over by <div.scrim>");
  });

  test("with the scrim selector unmatched, a dialog part over every point is not enough", async ({
    page,
  }) => {
    // The dialog's tint paints above the text at every sampled point, so only
    // the unmatched-scrim guard keeps this node out of the behind-modal rule.
    await page.setContent(
      fixture({ dialogLayer: '<div class="layer tint" style="left: 0; width: 200px"></div>' }),
    );
    const s = await sample(page, ".no-such-scrim");
    expect(s.behindModal).toBeNull();
  });

  test("two open aria-modal dialogs leave every node outside the rule", async ({ page }) => {
    await page.setContent(fixture({}));
    await page.evaluate(() => {
      const second = document.createElement("div");
      second.setAttribute("role", "dialog");
      second.setAttribute("aria-modal", "true");
      second.style.cssText = "position: fixed; left: 300px; top: 300px";
      second.textContent = "second dialog";
      document.body.appendChild(second);
    });
    const s = await sample(page);
    expect(s.behindModal).toBeNull();
    expect(s.unresolvable).toContain("painted over by <div.scrim>");
  });

  test("a see-through dialog part over visible page text fails closed", async ({ page }) => {
    await page.setContent(
      fixture({ dialogLayer: '<div class="layer tint" style="left: 0; width: 200px"></div>' }),
    );
    const s = await sample(page);
    expect(s.behindModal).not.toBeNull();
    expect(s.unresolvable).toContain("painted over by <div.layer.tint>");
  });

  test("a toast stacked above the scrim keeps its reason", async ({ page }) => {
    await page.setContent(fixture({ toast: true }));
    const s = await sample(page);
    expect(s.behindModal).not.toBeNull();
    expect(s.unresolvable).toContain("painted over by <div.toast>");
  });

  test("a partial cover by an opaque dialog part is set aside", async ({ page }) => {
    await page.setContent(fixture({}));
    const right = await textRight(page);
    // Covers the left half of the text: some points covered, some not.
    await page.evaluate((w) => {
      const panel = document.createElement("div");
      panel.className = "layer opaque";
      panel.style.cssText = `left: 0; width: ${w}px`;
      document.querySelector('[aria-modal="true"]')!.appendChild(panel);
    }, right - 18);
    const s = await sample(page);
    expect(s.behindModal).not.toBeNull();
    expect(s.coveredBy).toBeNull();
    expect(s.unresolvable).toEqual([]);
  });

  test("a full opaque cover is pixel-proven covered", async ({ page }) => {
    await page.setContent(
      fixture({ dialogLayer: '<div class="layer opaque" style="left: 0; width: 200px"></div>' }),
    );
    const s = await sample(page);
    expect(s.coveredBy).toBe("<div.layer.opaque>");
    expect(s.unresolvable).toEqual([]);
  });

  test("a cover edge swept across the text end passes, fails in the known band, then is covered", async ({
    page,
  }) => {
    // Pins the known gap documented at the "partly visible under" arm: once
    // the edge is past the sampled points (1px inside the text box) every
    // point is covered, but until it is past the clip's edge (1px outside it)
    // the button's own fill still shows, so the node fails closed. The order
    // must be behind-modal → partly visible → covered, and behind-modal must
    // never appear once every point is covered: that would be this arm set
    // aside. Closing the gap properly changes this test on purpose.
    test.setTimeout(60_000);
    await page.setContent(
      fixture({ dialogLayer: '<div class="layer opaque" style="left: 0; width: 0"></div>' }),
    );
    const right = await textRight(page);
    const RANK = { "behind-modal": 0, "partly visible": 1, covered: 2 } as const;
    const states: Array<{ edge: number; state: keyof typeof RANK }> = [];
    for (let edge = right - 2; edge <= right + 4; edge += 0.25) {
      await page.evaluate((w) => {
        (document.querySelector(".layer") as HTMLElement).style.width = `${w}px`;
      }, edge);
      const s = await sample(page);
      let state: keyof typeof RANK;
      if (s.coveredBy && s.unresolvable.length === 0) state = "covered";
      else if (!s.coveredBy && s.behindModal && s.unresolvable.length === 0) state = "behind-modal";
      else if (
        !s.coveredBy &&
        s.unresolvable.length === 1 &&
        s.unresolvable[0] === "partly visible under <div.layer.opaque>"
      ) {
        state = "partly visible";
      } else {
        throw new Error(`edge ${edge}: unexpected sample ${JSON.stringify(s)}`);
      }
      states.push({ edge, state });
    }
    const trace = JSON.stringify(states);
    for (let i = 1; i < states.length; i++) {
      expect(RANK[states[i].state], trace).toBeGreaterThanOrEqual(RANK[states[i - 1].state]);
    }
    for (const { edge, state } of states) {
      if (edge > right - 0.75) expect(state, trace).not.toBe("behind-modal");
    }
    expect(states[0].state, trace).toBe("behind-modal");
    expect(
      states.some((s) => s.state === "partly visible"),
      trace,
    ).toBe(true);
    expect(states.at(-1)?.state, trace).toBe("covered");
  });
});

test.describe("axe incomplete sampler — a background image behind a solid key", () => {
  const KEY = "position: absolute; left: 20px; top: 20px; color: #000; padding: 6px;";
  const at = (frame: string, key: string) =>
    `${STYLE}<div style="position: absolute; width: 300px; height: 90px; ${frame}"><button id="pt" style="${KEY} ${key}">Bold</button></div>`;
  const STRIPES = "background: linear-gradient(90deg, red, blue)";

  test("a flat, opaque key hides the frame's image, and is measured", async ({ page }) => {
    await page.setContent(at(STRIPES, "background: #ddd"));
    expect((await sample(page, null)).unresolvable).toEqual([]);
  });

  test("so does a round one with room for its words", async ({ page }) => {
    await page.setContent(at(STRIPES, "background: #ddd; border-radius: 99px; padding: 6px 16px"));
    expect((await sample(page, null)).unresolvable).toEqual([]);
  });

  for (const [what, frame, key] of [
    ["a see-through key", STRIPES, "background: rgba(255, 255, 255, 0.5)"],
    ["a faded key", STRIPES, "background: #ddd; opacity: 0.5"],
    [
      "a key smaller than its words",
      STRIPES,
      "background: #ddd; width: 10px; overflow: visible; white-space: nowrap; text-align: left",
    ],
    ["a key with an image of its own", "", STRIPES],
    [
      "a round key whose words reach its corners",
      STRIPES,
      "background: #ddd; border: 0; border-radius: 99px; padding: 0 1px",
    ],
    ["a clipped key", STRIPES, "background: #ddd; clip-path: inset(50%)"],
  ]) {
    test(`${what} doesn't`, async ({ page }) => {
      await page.setContent(at(frame, key));
      expect((await sample(page, null)).unresolvable.join()).toContain("background-image on");
    });
  }

  test("a filter on the frame is still a reason", async ({ page }) => {
    await page.setContent(at(`${STRIPES}; filter: brightness(1.2)`, "background: #ddd"));
    expect((await sample(page, null)).unresolvable.join()).toContain("filter on <div>");
  });
});
