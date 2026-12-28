/**
 * 6b, the end-to-end check of editing a .pmd on its pages (ADR-063 rule 7),
 * on the shipped DOM, one engine per run (`PMD_EDIT_LEG`). Advisory until a
 * flip PR adds its engine to `REQUIRED_6B_LEGS`. Only this leg's tests are
 * defined, so none is skipped, and `scripts/ci/pmd-edit-6b-proof.mjs` refuses
 * a run in which any of them did not pass.
 *
 * Placement is read against the engine's record, through each page drawing's
 * own box (whose size and viewBox are checked), not the plugin's own figures:
 * it repeats the plugin's Range read, but its reference is the record and its
 * mapping is the drawing's box.
 */
import fs from "node:fs";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { ZOOM_STEPS } from "../../scripts/pmd-fidelity/constants";
import { PMD_EDIT_START_PT } from "../../src/shared/pmd/edit-scales";
import {
  caretChecks,
  closeAll,
  copySample,
  DRAWN_P,
  engineOf,
  enterMode,
  LEG,
  newMcp,
  openSample,
  placement,
  settle,
} from "./pmd-edit-helpers";

/** The fidelity sample's words, counted by the fidelity check independently of the pairing code. */
const GOLDEN_WORDS: number = JSON.parse(
  fs.readFileSync(
    new URL("../fixtures/pmd-fidelity/fidelity-golden.json", import.meta.url),
    "utf8",
  ),
).fidelity.words;

/** One scale no fidelity step checked: the mode must not be offered there. */
const OFF_LIST_SCALE = 1.05;
const VIEW = { width: 1400, height: 1000 };

let mcp: ReturnType<typeof newMcp>;
let dir = "";
let file = "";
let documentId = "";

test.beforeEach(async ({ context }) => {
  // A run by hand of the msedge leg on a local Chromium (PMD_EDIT_BROWSER, see
  // the config): its client hints say Chromium whatever the user agent, so they
  // are given Edge's brand too. CI never sets it.
  if (process.env.PMD_EDIT_BROWSER && LEG === "msedge")
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { brands: [{ brand: "Microsoft Edge", version: "159" }] },
      });
    });
  mcp = newMcp();
  await mcp.connect();
  ({ dir, file } = copySample());
  documentId = await openSample(mcp, file);
});
test.afterEach(async () => {
  await closeAll(mcp).catch(() => {});
  await mcp.close();
  // Windows can hold the directory briefly after the close (the file watcher).
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function expectPlaced(p: Awaited<ReturnType<typeof placement>>, words?: number): void {
  test.info().annotations.push({
    type: "placement",
    description: `${p.words} words in ${p.blocks} blocks; start ${p.worstStart.toFixed(4)} pt (${p.startMisses} over, worst ${p.worstStartAt}), baseline ${p.worstBaseline.toFixed(4)} pt, box ${p.worstBox.toFixed(4)} px`,
  });
  expect(p.issues, p.issues.join("; ")).toEqual([]);
  expect(p.on).toBe(true);
  if (words !== undefined) expect(p.words).toBe(words);
  expect(p.worstBox).toBeLessThanOrEqual(1 / 64);
  expect(
    p.worstStart,
    `${p.startMisses} words over; worst ${p.worstStartAt}; its line: ${p.worstLine}`,
  ).toBeLessThanOrEqual(PMD_EDIT_START_PT);
  expect(p.worstBaseline).toBeLessThanOrEqual(PMD_EDIT_START_PT);
}

function note(scale: number, p: Awaited<ReturnType<typeof placement>>): void {
  test.info().annotations.push({
    type: `zoom ${scale}`,
    description: `start ${p.worstStart.toFixed(4)} pt, baseline ${p.worstBaseline.toFixed(4)} pt, box ${p.worstBox.toFixed(4)} px`,
  });
}

/** Sets the device pixel ratio live, as a browser zoom does (the CSS viewport shrinks too). */
async function zoomLive(page: Page, s: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const before = await page.evaluate(() => (window as unknown as { __resizes: number }).__resizes);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: Math.round(VIEW.width / s),
    height: Math.round(VIEW.height / s),
    deviceScaleFactor: s,
    mobile: false,
  });
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __resizes: number }).__resizes))
    .toBeGreaterThan(before);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(s, 6);
}

async function countResizes(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __resizes: number };
    w.__resizes = 0;
    window.addEventListener("resize", () => {
      w.__resizes++;
    });
  });
}

/** A fresh window at device scale `s`, the document open (WebKit cannot change it live). */
async function windowAt(browser: Browser, s: number): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: s });
  const page = await ctx.newPage();
  await page.goto("/");
  return { ctx, page };
}

test("the window is this leg's engine, and the server lit it", async ({ page }) => {
  await page.goto("/");
  await page.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
  expect(await engineOf(page)).toBe(LEG);
  const lit = await page.evaluate(async (id) => {
    const m = await import(/* @vite-ignore */ "/src/client/utils/pmd-pages.ts" as string);
    const a = await m.fetchPmdPages(id);
    return a.ok && "pages" in a ? a.pages.editOnPages : null;
  }, documentId);
  expect(lit).toEqual([LEG]);
});

if (LEG === "chromium") {
  test("chromium: no editing is offered, and the probe says why", async ({ page }) => {
    await page.goto("/");
    await page.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
    await page.getByTestId("pmd-view-switch-pages").click();
    await page.locator("[data-testid=pmd-pages-view] img").first().waitFor({ timeout: 30_000 });
    await expect(page.getByTestId("pmd-view-switch-edit")).toHaveCount(0);
    // Faces in, by the shipped loader (the mode's own path), then the probe the
    // page pass runs, on a generated face.
    const result = await page.evaluate(async (id) => {
      // biome-ignore lint/suspicious/noExplicitAny: modules Vite serves to the page
      const load = (u: string): Promise<any> => import(/* @vite-ignore */ u);
      const apply = await load("/src/client/editor/pmd-page-edit/apply-layout.ts");
      const probes = await load("/src/client/editor/pmd-page-edit/probes.ts");
      const edit = await load("/src/shared/pmd/edit-on-pages.ts");
      const dom = document.querySelector(".ProseMirror") as unknown as {
        // biome-ignore lint/suspicious/noExplicitAny: the Tiptap editor on its element
        editor: any;
      };
      const ed = dom.editor;
      const ydoc = ed.extensionManager.extensions.find(
        (e: { name: string }) => e.name === "collaboration",
      ).options.document;
      const applied = await apply.applyPageLayout(ed, id, ydoc, () => true, "chromium");
      await document.fonts.ready;
      const families = new Set<string>();
      for (const f of document.fonts) {
        const fam = f.family.replace(/^["']|["']$/g, "");
        if (edit.PMD_FACE_FAMILY.test(fam) && f.status === "loaded") families.add(fam);
      }
      const fam = [...families][0];
      return {
        applied: JSON.stringify(applied),
        probe: fam ? { family: fam, whole: probes.probeWholePixel(fam, "n") } : null,
      };
    }, documentId);
    const probe = result.probe;
    expect(probe, `no generated face loaded (layout: ${result.applied})`).not.toBeNull();
    // PMD_EDIT_SCALES.chromium is empty because this runner draws whole-pixel
    // advances (rule 6). A probe that reports subpixel advances means the list
    // is stale: #2864 can be measured, and this leg says so by failing.
    expect(probe?.whole, `${probe?.family} drew subpixel advances: measure #2864`).toBe(true);
  });
} else {
  test("places every word on its record at zoom 1", async ({ page }) => {
    await page.goto("/");
    await enterMode(page);
    expectPlaced(await placement(page, documentId), GOLDEN_WORDS);
  });

  test("places every word at every checked zoom step", async ({ page, browser }) => {
    // Well under the CI step's limit, so Playwright reports before the job dies.
    test.setTimeout(20 * 60_000);
    const misses: string[] = [];
    if (LEG === "msedge") {
      await countResizes(page);
      await page.goto("/");
      await enterMode(page);
      for (const s of ZOOM_STEPS) {
        await zoomLive(page, s);
        await settle(page);
        const p = await placement(page, documentId);
        if (!p.on || p.issues.length || p.words !== GOLDEN_WORDS)
          misses.push(`${s}: on ${p.on}, words ${p.words}, ${p.issues.join("; ")}`);
        else if (p.worstStart > PMD_EDIT_START_PT || p.worstBaseline > PMD_EDIT_START_PT)
          misses.push(
            `${s}: start ${p.worstStart} pt (${p.startMisses} over, worst ${p.worstStartAt}), baseline ${p.worstBaseline} pt`,
          );
        note(s, p);
      }
    } else {
      for (const s of ZOOM_STEPS) {
        const { ctx, page: p0 } = await windowAt(browser, s);
        try {
          expect(await p0.evaluate(() => window.devicePixelRatio)).toBeCloseTo(s, 6);
          await enterMode(p0);
          const p = await placement(p0, documentId);
          if (!p.on || p.issues.length || p.words !== GOLDEN_WORDS)
            misses.push(`${s}: on ${p.on}, words ${p.words}, ${p.issues.join("; ")}`);
          else if (p.worstStart > PMD_EDIT_START_PT || p.worstBaseline > PMD_EDIT_START_PT)
            misses.push(
              `${s}: start ${p.worstStart} pt (${p.startMisses} over, worst ${p.worstStartAt}), baseline ${p.worstBaseline} pt`,
            );
          note(s, p);
        } finally {
          await ctx.close();
        }
      }
    }
    expect(misses).toEqual([]);
  });

  test("an unchecked zoom offers no editing", async ({ page, browser }) => {
    if (LEG === "msedge") {
      await countResizes(page);
      await page.goto("/");
      await enterMode(page);
      await zoomLive(page, OFF_LIST_SCALE);
      await expect(page.locator(".pmd-pe-on")).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId("pmd-edit-note")).toContainText("at this zoom");
      await expect(page.getByTestId("pmd-view-switch-edit")).toHaveCount(0);
    } else {
      const { ctx, page: p0 } = await windowAt(browser, OFF_LIST_SCALE);
      try {
        await p0.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
        await p0.getByTestId("pmd-view-switch-pages").click();
        await p0.locator("[data-testid=pmd-pages-view] img").first().waitFor({ timeout: 30_000 });
        await expect(p0.getByTestId("pmd-view-switch-edit")).toHaveCount(0);
      } finally {
        await ctx.close();
      }
    }
  });

  test("the caret crosses gaps and follows the engine's lines", async ({ page }) => {
    await page.goto("/");
    await enterMode(page);
    const miss = await caretChecks(page);
    expect(miss.issues, miss.issues.join("; ")).toEqual([]);
    expect(miss.gaps).toBeGreaterThan(5);
    expect(miss.worstGapPx).toBeLessThanOrEqual(1);
  });

  test("typing settles and the block pairs again", async ({ page }) => {
    await page.goto("/");
    await enterMode(page);
    // A plain paragraph (a directive's marker lines are raw text: typing on one
    // changes the file's structure, and a layout of that has no click data).
    const target = page.locator(DRAWN_P, { hasText: "a no-break space keeps" });
    await target.click();
    await page.keyboard.press("End");
    await page.keyboard.type(
      " and it grows by enough words that it wraps onto at least one more line of the page",
    );
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
    await page.keyboard.press("Enter");
    await page.keyboard.type("A new paragraph.");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ControlOrMeta+z");
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
  });

  test("edits from Claude and from another window pair again", async ({ page, browser }) => {
    await page.goto("/");
    await enterMode(page);
    const text = (await mcp.callTool("tandem_getTextContent", { documentId })) as {
      data?: { text?: string };
    };
    const flat = text.data?.text ?? "";
    const at = flat.indexOf("the");
    expect(at).toBeGreaterThan(0);
    await mcp.callTool("tandem_edit", { documentId, from: at, to: at + 3, newText: "this" });
    await settle(page, 30_000);
    expectPlaced(await placement(page, documentId));
    const other = await browser.newContext({ viewport: VIEW });
    try {
      const p2 = await other.newPage();
      await p2.goto("/");
      await p2.locator(".tiptap p", { hasText: "This line is filled" }).click();
      await p2.keyboard.press("End");
      await p2.keyboard.type(" edited elsewhere");
      await settle(page, 30_000);
      expectPlaced(await placement(page, documentId));
    } finally {
      await other.close();
    }
  });
}
