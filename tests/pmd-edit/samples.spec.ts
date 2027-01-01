/**
 * 6b on more than the fidelity sample (fault list of 2027-01-01): Bryan's
 * made-up documents and two of the repo's fixtures, each opened in the mode,
 * placed against its record, typed into, and laid out again. Before this,
 * four of them could not open in the mode at all (a picture's caption, a
 * strike-through, a two-column box) and nothing caught it, because 6b opened
 * only the fidelity sample and the long one.
 *
 * Edge leg only: the chromium leg offers no editing, and the WebKit leg has not
 * run these yet (owed by the WebKit flip PR). `scripts/ci/pmd-edit-6b-proof.mjs`
 * names each test on that leg.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { PMD_EDIT_START_PT } from "../../src/shared/pmd/edit-scales";
import {
  closeAll,
  DRAWN_P,
  enterMode,
  LEG,
  newMcp,
  openSample,
  placement,
  settle,
} from "./pmd-edit-helpers";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures");

/**
 * Each sample, and the fewest words the mode must place on it: what this
 * check's first run placed, less a tenth (a later layout change may move a
 * few words either way; a fault that refuses a whole kind of block moves many).
 */
const SAMPLES: readonly { file: string; words: number }[] = [
  { file: "pmd-samples/1-service-agreement.pmd", words: 378 },
  { file: "pmd-samples/2-garden-newsletter.pmd", words: 171 },
  { file: "pmd-samples/4-invoice.pmd", words: 56 },
  { file: "pmd-samples/5-signup-form.pmd", words: 36 },
  { file: "pmd-samples/7-everyday-plan.pmd", words: 160 },
  { file: "pmd/article.pmd", words: 679 },
  { file: "pmd/report.pmd", words: 43 },
];

let mcp: ReturnType<typeof newMcp>;
let dir = "";

if (LEG === "msedge") {
  test.describe("samples", () => {
    test.beforeEach(async ({ context }) => {
      // As edit-on-page.spec.ts: a local Chromium run by hand reads as Edge.
      if (process.env.PMD_EDIT_BROWSER)
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "userAgentData", {
            value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
          });
        });
      mcp = newMcp();
      await mcp.connect();
      await closeAll(mcp);
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pmd-samples-"));
    });
    test.afterEach(async () => {
      await closeAll(mcp).catch(() => {});
      await mcp.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    for (const { file, words } of SAMPLES)
      test(`samples: ${path.basename(file)} opens in the mode, places its words, and keeps typing in its block`, async ({
        page,
      }) => {
        // About 13 s each locally: a tight limit keeps the seven inside the leg's budget.
        test.setTimeout(90_000);
        const copy = path.join(dir, path.basename(file));
        fs.copyFileSync(path.join(FIXTURES, file), copy);
        const documentId = await openSample(mcp, copy);
        await page.goto("/");
        await enterMode(page);
        const placed = async () => {
          const p = await placement(page, documentId);
          test.info().annotations.push({
            type: "placement",
            description: `${p.words} words in ${p.blocks} blocks; start ${p.worstStart.toFixed(4)} pt, baseline ${p.worstBaseline.toFixed(4)} pt`,
          });
          expect(p.issues, p.issues.join("; ")).toEqual([]);
          expect(p.on).toBe(true);
          expect(p.words).toBeGreaterThanOrEqual(words);
          expect(p.worstStart, p.worstStartAt).toBeLessThanOrEqual(PMD_EDIT_START_PT);
          expect(p.worstBaseline).toBeLessThanOrEqual(PMD_EDIT_START_PT);
        };
        await placed();
        // Typing at the end of the first paired paragraph lands in that paragraph.
        const target = page.locator(DRAWN_P).first();
        const before = (await target.textContent()) ?? "";
        await target.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" zqx");
        await expect(page.locator(".pmd-pe-on")).toHaveCount(1);
        const blocks = await page.evaluate(() =>
          [...(document.querySelector(".pmd-pe-on")?.children ?? [])]
            .map((e) => e.textContent ?? "")
            .filter((t) => t.includes("zqx")),
        );
        expect(blocks).toHaveLength(1);
        // Wherever End put the caret (a wrapped line's end), the rest is the block's own text.
        expect(blocks[0].replace(" zqx", "")).toBe(before);
        await settle(page, 30_000);
        await placed();
      });
  });
}
