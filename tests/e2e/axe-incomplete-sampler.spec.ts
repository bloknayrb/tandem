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

/** A page button, then an optional scrim holding one aria-modal dialog. */
function fixture(opts: { dialogLayer?: string; toast?: boolean; scrim?: boolean }): string {
  const dialog = `<div role="dialog" aria-modal="true">
      ${opts.dialogLayer ?? ""}
      <p style="position: fixed; left: 300px; top: 200px; margin: 0">dialog text</p>
    </div>`;
  return `${STYLE}
    <div id="page"><button id="pt">Bold</button></div>
    ${opts.scrim === false ? dialog : `<div class="scrim">${dialog}</div>`}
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

  test("a cover edge swept across the text end yields only the three known outcomes", async ({
    page,
  }) => {
    // Pins the known gap documented at the "partly visible under" arm: in a
    // ~2px band every sampled point is covered but the clip's edge is not,
    // and the node fails closed. Every step must be one of the three states
    // below; a fourth (say, covered with reasons, or behind-modal with the
    // panel's note set aside) means the bookkeeping changed.
    await page.setContent(
      fixture({ dialogLayer: '<div class="layer opaque" style="left: 0; width: 0"></div>' }),
    );
    const right = await textRight(page);
    const seen = new Set<string>();
    for (let edge = right - 3; edge <= right + 8; edge += 0.25) {
      await page.evaluate((w) => {
        (document.querySelector(".layer") as HTMLElement).style.width = `${w}px`;
      }, edge);
      const s = await sample(page);
      if (s.coveredBy && s.unresolvable.length === 0) seen.add("covered");
      else if (!s.coveredBy && s.behindModal && s.unresolvable.length === 0)
        seen.add("behind-modal");
      else if (
        !s.coveredBy &&
        s.unresolvable.length === 1 &&
        s.unresolvable[0] === "partly visible under <div.layer.opaque>"
      ) {
        seen.add("partly visible");
      } else {
        throw new Error(`edge ${edge}: unexpected sample ${JSON.stringify(s)}`);
      }
    }
    expect(seen).toContain("covered");
    expect(seen).toContain("behind-modal");
  });
});
