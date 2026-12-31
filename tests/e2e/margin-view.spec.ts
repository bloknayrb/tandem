import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import { estimateHeightPx } from "../../src/client/panels/marginPressure";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  nextFrames,
  openAnnotatePopup,
  openSettingsViaBrandMenu,
  RAIL_HANDLE_TESTID,
  selectTextStable,
  setRailVisible,
  submitAnnotation,
} from "./helpers";

/**
 * E2E coverage for #649 PR1 — Word-style margin annotation view.
 *
 * The composable underneath (`useMarginPositions`) requires a real Tiptap
 * view + Y.Doc + Svelte effect root, so unit tests only cover its pure
 * helpers. These specs exercise the toggle, persistence, default-off
 * layout invariant, and the bubble click → activeAnnotationId contract.
 */

let mcp: McpTestClient;
let tmpDir: string;

// "# Test Document" — heading prefix is 2 chars, title spans 2..15.
const TITLE_FROM = 2;
const TITLE_TO = 15;
const TITLE_TEXT = "Test Document";

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function openMarginSettings(page: import("@playwright/test").Page): Promise<void> {
  await openSettingsViaBrandMenu(page);
  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).toBeVisible({ timeout: 2_000 });
  // At <860px the nav sidebar collapses into an `inert` drawer (the scrim
  // intercepts pointer events until it's opened via the hamburger). Several
  // margin-view tests run below that breakpoint (e.g. the 750px stub band), so
  // open the drawer first when it's present. Selecting a tab auto-closes it.
  const hamburger = page.locator("[data-testid='settings-modal-narrow-hamburger']");
  if (await hamburger.isVisible()) {
    await hamburger.click();
  }
  await page.locator("[data-testid='settings-modal-tab-collaboration']").click();
}

/** Set "Hide margins while the side panel is open". Margin view must be on
 *  (the checkbox is disabled while it is off). */
async function setHideWithPanel(page: Page, enabled: boolean): Promise<void> {
  await openMarginSettings(page);
  const input = page.locator("[data-testid='settings-modal-margin-hide-with-panel-toggle'] input");
  await expect(input).toBeEnabled();
  if ((await input.isChecked()) !== enabled) await input.click();
  await expect(input).toBeChecked({ checked: enabled });
  await page.keyboard.press("Escape");
}

/**
 * Margin visibility is rail-independent since #892, but open rails still feed
 * the narrow auto-hide threshold (open rails shrink the editor). The product
 * default has `rightPanelVisible=true`; at the default ~1280px test viewport an
 * open right rail pushes the threshold (≈544 reserve + ~300 rail + 480 editor)
 * above the viewport, auto-hiding BOTH margins. Closing both rails drops the
 * threshold to ≈1024 so the on-state actually renders. Toggle each rail off
 * only if currently visible (detected via the resize-handle testid). Wave M
 * removed the titlebar panel-toggle buttons; keyboard shortcuts drive it.
 */
async function closeBothRails(page: import("@playwright/test").Page): Promise<void> {
  await setRailVisible(page, "left", false);
  await setRailVisible(page, "right", false);
}

async function setMarginView(
  page: import("@playwright/test").Page,
  enabled: boolean,
): Promise<void> {
  if (enabled) await closeBothRails(page);
  await openMarginSettings(page);
  const toggleInput = page.locator("[data-testid='settings-modal-margin-view-toggle'] input");
  if ((await toggleInput.isChecked()) !== enabled) {
    await toggleInput.click();
  }
  await expect(toggleInput).toBeChecked({ checked: enabled });
  // Close modal so it doesn't intercept later interactions.
  await page.keyboard.press("Escape");
}

/**
 * Create a user NOTE via the selection popup (no `tandem_note` MCP tool exists
 * — notes are user-only). Notes are LEFT-side annotations, so this is how a
 * test gives the left margin content; with Stage C-1 empty-collapse, the left
 * column only mounts when a pending note exists. Returns the new note's id.
 * Margin view must already be on so the bubble mounts. Selects the first
 * paragraph's text as the anchor.
 */
async function seedNoteViaPopup(
  page: import("@playwright/test").Page,
  text: string,
): Promise<string> {
  const editor = page.locator(".tiptap");
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  await openAnnotatePopup(page);
  await page.locator("[data-testid='popup-annotation-input']").fill(text);
  await submitAnnotation(page, "note");
  // Read the id from the new note's EDITOR decoration (always visible inline text).
  // Scoped to `.tiptap` so it can't resolve to a rail/margin card root — since #999
  // those also carry `data-annotation-id`, and a hidden one would fail toBeVisible.
  const annNode = page.locator(".tiptap [data-annotation-id]").last();
  await expect(annNode).toBeVisible({ timeout: 10_000 });
  const id = await annNode.getAttribute("data-annotation-id");
  if (!id) throw new Error("note popup did not yield an annotation id");
  return id;
}

test("default off: margin columns are absent from the DOM", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });

  // Annotation decoration must render (proves the doc/annotation pipeline ran).
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });
  // Columns absent before opt-in.
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(0);
});

test("toggle on: margin columns appear with a bubble for the comment", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  // The comment is right-side (outbound). Stage C-1 empty-collapse: the LEFT
  // side has no pending note, so its track collapses and the left column does
  // NOT mount — only the side with content appears. (Column presence is the
  // useful assertion; the columns have no intrinsic height since their bubble
  // children are absolutely positioned.)
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);
  // The comment bubble shows up in the right column with real geometry (allow
  // rAF + ResizeObserver to settle).
  const rightBubble = page
    .locator("[data-testid='margin-column-right'] [data-testid^='margin-bubble-']")
    .first();
  await expect(rightBubble).toBeVisible({ timeout: 5_000 });
});

test("toggle state persists across reload", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await setMarginView(page, true);

  const savedValue = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { marginView?: unknown }).marginView : null;
  }, TANDEM_SETTINGS_KEY);
  expect(savedValue).toBe(true);

  await page.reload();
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await openMarginSettings(page);
  const reloadedToggleInput = page.locator(
    "[data-testid='settings-modal'] [data-testid='settings-modal-margin-view-toggle'] input",
  );
  await expect(reloadedToggleInput).toBeChecked();
});

test("PR2: two overlapping comments produce non-overlapping bubbles", async ({ page }) => {
  // Anchor two comments to adjacent ranges in the same paragraph so their
  // natural `coordsAtPos` tops collide on the same line; the collision sweep
  // must push the second bubble below the first.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "first",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM + 5,
    to: TITLE_TO,
    text: "second",
    textSnapshot: TITLE_TEXT.slice(5),
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  const bubbles = page.locator(
    "[data-testid='margin-column-right'] [data-testid^='margin-bubble-']",
  );
  await expect(bubbles).toHaveCount(2, { timeout: 5_000 });

  // Poll directly on the invariant — collapses "wait for collision sweep" and
  // "assert no overlap" into one auto-retrying step. The initial measure →
  // bind:clientHeight → adjustedPositions ping-pong takes ≥ 3 frames; a 5s
  // budget absorbs CI load.
  await expect
    .poll(
      async () =>
        bubbles.evaluateAll((els) => {
          const boxes = els.map((el) => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom };
          });
          if (boxes.length !== 2) return false;
          const [a, b] = [...boxes].sort((x, y) => x.top - y.top);
          // The lower bubble's top must sit at or below the upper bubble's bottom.
          return b.top >= a.bottom;
        }),
      { timeout: 5_000 },
    )
    .toBe(true);
});

// Extract (startY, endY) from a `bezierLeaderPath` output:
//   "M sx.x,sy.y [L tx.x,sy.y] C cp1x,sy.y cp2x,ey.y ex.x,ey.y"
// Both Y coordinates are 1dp-rounded by the helper, so a tight numeric
// extraction is safe and platform-stable.
function extractStartEndY(d: string): { startY: number; endY: number } | null {
  // M <sx>,<sy> C <cp1x>,<cp1y> <cp2x>,<cp2y> <ex>,<ey>
  const m = d.match(
    /^M -?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)(?: L [^C]+)? C -?\d+(?:\.\d+)?,-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?,-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)$/,
  );
  if (!m) return null;
  const startY = parseFloat(m[1]);
  const endY = parseFloat(m[2]);
  if (!Number.isFinite(startY) || !Number.isFinite(endY)) return null;
  return { startY, endY };
}

test("PR3 (C-3): bezier leaders render and slope with collision adjustment", async ({ page }) => {
  // Two adjacent comments on the same line force a collision: the lower
  // bubble's `adjTop > rawTop`, so its leader runs from the row down to a
  // pushed-down bubble (visibly tall bezier). The upper bubble is uncollided,
  // so its leader ends LEADER_BUBBLE_INSET_PX (21) below the bubble's top and
  // starts just under the row.
  //
  // We extract startY/endY from the SVG `<path>` `d` attribute — these are
  // the values the component wrote, untainted by viewport scroll or device
  // pixel rounding (lesson #71). Sort by startY since `placeable` is
  // annotation-array order, not visual order.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "first",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM + 5,
    to: TITLE_TO,
    text: "second",
    textSnapshot: TITLE_TEXT.slice(5),
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  const leaderSvg = page.locator("[data-testid='margin-leaders-right']");
  await expect(leaderSvg).toHaveCount(1, { timeout: 5_000 });
  const leaders = leaderSvg.locator("path[data-annotation-id]");
  await expect(leaders).toHaveCount(2, { timeout: 5_000 });

  // Poll until the collision sweep has produced a visibly tall lower leader.
  // The row's own height is under 60px, so more than that is a real push
  // (`adjTop > rawTop`), not the offsets at the two ends.
  await expect
    .poll(
      async () => {
        const ds = await leaders.evaluateAll((els) => els.map((el) => el.getAttribute("d") ?? ""));
        const ys = ds
          .map(extractStartEndY)
          .filter((v): v is { startY: number; endY: number } => v !== null);
        if (ys.length !== 2) return null;
        const sorted = [...ys].sort((a, b) => a.endY - b.endY);
        return sorted[1].endY - sorted[1].startY;
      },
      { timeout: 5_000, message: "lower leader must span a collision push, not just the insets" },
    )
    .toBeGreaterThan(60);

  // The upper leader is uncollided: it meets its own card 21px down, within 1px
  // for the 1dp rounding in `bezierLeaderPath`.
  const ds = await leaders.evaluateAll((els) => els.map((el) => el.getAttribute("d") ?? ""));
  const ys = ds
    .map(extractStartEndY)
    .filter((v): v is { startY: number; endY: number } => v !== null);
  const upper = [...ys].sort((a, b) => a.endY - b.endY)[0];
  const tops = await page
    .locator("[data-testid='margin-column-right'] > .margin-bubble")
    .evaluateAll((els) => els.map((el) => Number.parseFloat((el as HTMLElement).style.top)));
  expect(Math.abs(upper.endY - Math.min(...tops) - 21)).toBeLessThan(1);
});

/**
 * How far the nearest pixel around a point is from a color (0 is the same). What is
 * read is the screen, not an attribute: every leader line below 150px was once
 * present, correct and clipped away.
 */
async function colorDistanceNear(page: Page, x: number, y: number, color: string) {
  const shot = await page.screenshot({ clip: { x: x - 4, y: y - 4, width: 8, height: 8 } });
  return page.evaluate(
    async ([src, wanted]) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const ctx = Object.assign(document.createElement("canvas"), {
        width: img.width,
        height: img.height,
      }).getContext("2d");
      if (!ctx) throw new Error("no canvas");
      ctx.drawImage(img, 0, 0);
      const shown = ctx.getImageData(0, 0, img.width, img.height).data;
      ctx.fillStyle = wanted;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < shown.length; i += 4)
        best = Math.min(best, Math.hypot(shown[i] - r, shown[i + 1] - g, shown[i + 2] - b));
      return best;
    },
    [`data:image/png;base64,${shot.toString("base64")}`, color] as const,
  );
}

test("leader lines are painted far down a document, and to a card pushed past its end", async ({
  page,
}) => {
  const paragraphs = Array.from({ length: 24 }, (_, i) => `Paragraph number ${i + 1} of the page.`);
  fs.writeFileSync(path.join(tmpDir, "long.md"), `${paragraphs.join("\n\n")}\n`);
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "long.md") });
  const last = paragraphs.slice(0, -1).join("\n").length + 1;
  for (const [from, to] of [
    [0, 9],
    [10, 16],
    [17, 19],
    [20, 22],
  ]) {
    await mcp.callTool("tandem_comment", {
      from: last + from,
      to: last + to,
      text: `about ${from}`,
      textSnapshot: paragraphs[23].slice(from, to),
    });
  }
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText("Paragraph number 24", {
    timeout: 10_000,
  });
  await setMarginView(page, true);
  const dots = page.locator("[data-testid='margin-leaders-right'] circle");
  await expect(dots).toHaveCount(4, { timeout: 5_000 });
  await dots.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
  await nextFrames(page, 3);

  const at = await page.locator("[data-testid='margin-leaders-right']").evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    const paths = [...svg.querySelectorAll("path")];
    const end = (p: SVGPathElement) => p.getPointAtLength(p.getTotalLength());
    const lowest = paths.reduce((a, b) => (end(a).y > end(b).y ? a : b));
    const dot = svg.querySelector("circle") as SVGCircleElement;
    const tail = lowest.getPointAtLength(lowest.getTotalLength() - 8);
    return {
      color: getComputedStyle(dot).fill,
      dot: { x: box.left + dot.cx.baseVal.value, y: box.top + dot.cy.baseVal.value },
      dotDown: dot.cy.baseVal.value,
      tail: { x: box.left + tail.x, y: box.top + tail.y },
      pastEnd: end(lowest).y - box.height,
      heightGap: Math.abs(box.height - (svg.parentElement?.clientHeight ?? 0)),
    };
  });
  // The fixture has to reach both places the lines went missing.
  expect(at.dotDown).toBeGreaterThan(300);
  expect(at.pastEnd).toBeGreaterThan(20);
  expect(at.heightGap).toBeLessThan(1);
  expect(await colorDistanceNear(page, at.dot.x, at.dot.y, at.color)).toBeLessThan(12);
  expect(await colorDistanceNear(page, at.tail.x, at.tail.y, at.color)).toBeLessThan(90);
});

test("a leader line starts level with the underline of its text", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Level with the title",
    textSnapshot: TITLE_TEXT,
  });
  await openWideWithMargins(page);
  const gap = () =>
    page.evaluate(() => {
      const dot = document.querySelector("[data-testid='margin-anchor-dot']");
      const mark = document.querySelector(".tiptap [data-annotation-id]");
      if (!dot || !mark) return null;
      const d = dot.getBoundingClientRect();
      return Math.abs((d.top + d.bottom) / 2 - mark.getBoundingClientRect().bottom);
    });
  await expect.poll(gap, { timeout: 5_000 }).toBeLessThan(4);
  // Larger text moves the row without a transaction.
  await page.keyboard.press("Control+Shift+Period");
  await page.keyboard.press("Control+Shift+Period");
  await nextFrames(page, 3);
  await expect.poll(gap, { timeout: 5_000 }).toBeLessThan(4);
});

test("pointing at a card or its text runs the leader line on to the words", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  const made = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "About one word",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  })) as { data: { annotationId: string } };
  await openWideWithMargins(page);
  const card = marginCard(page, made.data.annotationId);
  const mark = page.locator(".tiptap [data-annotation-id]").first();
  const lit = page.getByTestId("margin-leader-lit");
  await expect(card).toBeVisible({ timeout: 5_000 });
  await page.mouse.move(5, 5);
  await expect(lit).toHaveCount(0);

  /** From where the line starts to the end of the commented word, in px. The box counts the line's own width. */
  const miss = async () => {
    const line = await lit.boundingBox();
    const word = await mark.boundingBox();
    return line && word ? Math.abs(line.x - (word.x + word.width)) : null;
  };
  await card.hover();
  await expect(lit).toHaveAttribute("data-reaches", "true");
  expect(await miss()).toBeLessThan(6);

  await page.mouse.move(5, 5);
  await expect(lit).toHaveCount(0);
  await mark.hover();
  await expect(lit).toHaveAttribute("data-reaches", "true");
  expect(await miss()).toBeLessThan(6);

  // Pressing on the text is the start of a selection.
  await page.mouse.down();
  await expect(lit).toHaveCount(0);
  await page.mouse.up();
});

test("the setting runs every line on to its words all the time", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "About one word",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  });
  await openWideWithMargins(page);
  const run = page.getByTestId("margin-leader-run");
  await expect(page.getByTestId("margin-anchor-dot")).toHaveCount(1, { timeout: 5_000 });
  await expect(run).toHaveCount(0);

  await openSettingsViaBrandMenu(page);
  await page.getByTestId("settings-modal-tab-collaboration").click();
  await page.getByTestId("margin-line-reach-always-btn").click();
  await page.keyboard.press("Escape");
  await expect(run).toHaveCount(1);
  await expect(page.getByTestId("margin-leader-lit")).toHaveCount(0);

  /** From where the line starts to the end of the commented word, in px. */
  const miss = async () => {
    const start = await run.evaluate((el) => {
      const line = el as SVGPathElement;
      return line.getPointAtLength(0).matrixTransform(line.getScreenCTM()!).x;
    });
    const word = await page.locator(".tiptap [data-annotation-id]").first().boundingBox();
    return word ? Math.abs(start - (word.x + word.width)) : null;
  };
  expect(await miss()).toBeLessThan(4);

  // Typing before the word moves it, and the line follows.
  await page.locator(".tiptap h1").click();
  await page.keyboard.press("Home");
  await page.keyboard.type("Longer ");
  await expect.poll(miss).toBeLessThan(4);
});

test("C-3: per-author stroke color (Claude on right) + anchor dot count matches bubbles", async ({
  page,
}) => {
  // Two Claude-authored comments give us a deterministic right-side render
  // with `data-tandem-author="claude"` on every path + circle. Anchor-dot
  // count must equal bubble count per side (one dot per pending placeable).
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "first claude",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM + 5,
    to: TITLE_TO,
    text: "second claude",
    textSnapshot: TITLE_TEXT.slice(5),
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  const rightLeaders = page.locator("[data-testid='margin-leaders-right']");
  await expect(rightLeaders).toHaveCount(1, { timeout: 5_000 });

  const rightBubbles = page.locator(
    "[data-testid='margin-column-right'] [data-testid^='margin-bubble-']",
  );
  await expect(rightBubbles).toHaveCount(2, { timeout: 5_000 });

  // Per-author stroke on the path attribute (resolution to the CSS variable
  // is unit-tested elsewhere; here we verify the attribute itself).
  const claudePaths = rightLeaders.locator("path[data-tandem-author='claude']");
  await expect(claudePaths).toHaveCount(2, { timeout: 5_000 });
  const strokes = await claudePaths.evaluateAll((els) =>
    els.map((el) => el.getAttribute("stroke")),
  );
  for (const stroke of strokes) {
    expect(stroke).toBe("var(--tandem-author-claude)");
  }

  // Anchor dots: count matches placeable bubbles per side; testid is
  // non-id-bearing (ADR-027 — note IDs are NOT a queryable testid surface).
  // Per-id queries continue to use `data-annotation-id` if needed.
  const rightDots = rightLeaders.locator("circle[data-testid='margin-anchor-dot']");
  await expect(rightDots).toHaveCount(2, { timeout: 5_000 });
  const claudeDots = rightLeaders.locator(
    "circle[data-testid='margin-anchor-dot'][data-tandem-author='claude']",
  );
  await expect(claudeDots).toHaveCount(2, { timeout: 5_000 });
});

test("PR2: comment with a reply shows reply count in the bubble", async ({ page }) => {
  const open = await mcp.callTool("tandem_open", {
    filePath: path.join(tmpDir, "sample.md"),
  });
  expect(open).toBeTruthy();
  const created = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Pending reply",
    textSnapshot: TITLE_TEXT,
  })) as { error: false; data: { annotationId: string } } | { error: true };
  if (created.error !== false) throw new Error("tandem_comment failed");
  const commentId = created.data.annotationId;
  expect(commentId).toBeTruthy();

  await mcp.callTool("tandem_annotationReply", {
    annotationId: commentId,
    text: "A user reply",
  });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  const bubble = page.locator(`[data-testid='margin-bubble-${commentId}']`);
  await expect(bubble).toBeVisible({ timeout: 5_000 });
  await expect(bubble).toHaveAttribute("data-margin-bubble-reply-count", "1", { timeout: 5_000 });
});

test("PR2: Claude cannot make a note bubble expose replies (ADR-027)", async ({ page }) => {
  // ADR-027: Claude never interacts with notes. Since #1000 USERS can reply to
  // their own notes (private threads that display but never reach Claude), but
  // `tandem_annotationReply` is Claude's surface (always `author: "claude"`) and
  // the server rejects Claude replies on non-comment parents. So a Claude reply
  // attempt against a note is a no-op: the bubble's reply-count attribute must
  // stay at "0" because no reply row is ever written. We create a real note via
  // the UI popup path (no `tandem_note` MCP tool exists — notes are user-only)
  // and exercise the scroll-invariant positioning layer (lesson #71) by
  // scrolling once between assertions.

  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  // Margin view must be on before the note is created so the bubble mounts.
  await setMarginView(page, true);

  // Create a real note via the selection popup (pattern: toolbar-redesign.spec.ts).
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  await openAnnotatePopup(page);
  const popupInput = page.locator("[data-testid='popup-annotation-input']");
  await popupInput.fill("private note");
  await submitAnnotation(page, "note");

  // Grab the freshly-created note's id from the editor decoration so we can
  // address its bubble directly. Multiple decorations exist (one per text
  // node spanning the range) — first() is sufficient since they all share
  // the same annotation id.
  const annNode = page.locator("[data-annotation-id]").first();
  await expect(annNode).toBeVisible({ timeout: 10_000 });
  const noteId = await annNode.getAttribute("data-annotation-id");
  expect(noteId, "selection popup must yield an annotation id").toBeTruthy();

  // Note bubble renders on the LEFT column (App.svelte routes
  // `marginNotes` -> left <MarginColumn/>). Reply count starts at "0".
  const bubble = page.locator(
    `[data-testid='margin-column-left'] [data-testid='margin-bubble-${noteId}']`,
  );
  await expect(bubble).toBeVisible({ timeout: 5_000 });
  await expect(bubble).toHaveAttribute("data-margin-bubble-reply-count", "0");

  // Scroll the editor at least once (exercises lesson #71 scroll-invariant
  // positioning layer — `coordsAtPos - layerTop` must remain a finite number,
  // not NaN). The bubble must remain placed and the reply-count untouched.
  await page
    .locator(".editor-scroll")
    .first()
    .evaluate((el) => {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    });

  // Attempt to post a reply against the note's id via the Claude/MCP surface.
  // The server rejects it (`lifecycle.reply` returns `invalid-note` — Claude may
  // reply only to comments, ADR-027), so no reply row is written. The
  // load-bearing assertion:
  // the bubble's reply-count attribute MUST remain "0". Use expect.poll — a
  // thrown rAF / coordsAtPos NaN must surface as test failure, not a silent
  // pass via setTimeout.
  // `callTool` throws on the refusal envelope (#2358 flip-blocker row, gate
  // (b)), so the refusal itself is asserted too.
  await expect(
    mcp.callTool("tandem_annotationReply", {
      annotationId: noteId as string,
      text: "this reply must never surface",
    }),
  ).rejects.toThrow(/INVALID_ARGUMENT/);

  await expect
    .poll(async () => await bubble.getAttribute("data-margin-bubble-reply-count"), {
      timeout: 5_000,
      message: "note bubble must keep reply-count='0' (Claude cannot reply to notes, ADR-027)",
    })
    .toBe("0");
  await expect(bubble).toBeVisible();
});

test("a .pmd file's own comments show once, in the right margin", async ({ page }) => {
  // They are private notes AND imports, and were drawn on both sides.
  const filePath = path.join(tmpDir, "plan.pmd");
  fs.writeFileSync(
    filePath,
    [
      "%PMD-0.1",
      "%PMD:meta",
      "title: Plan",
      "%PMD:body",
      "Then we rest.",
      "",
      "We ship on Friday.",
      "%PMD:comments",
      '::: comment {#q at=3 quote="Friday" by="Sam Quill" date=2026-10-06}',
      "Is Friday safe?",
      ":::",
      "",
      '::: comment {#all by="Sam Quill" date=2026-10-08}',
      "Reads well.",
      ":::",
      "%PMD:end",
      "",
    ].join("\n"),
    "utf-8",
  );
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tiptap")).toContainText("We ship on Friday.", { timeout: 10_000 });
  await setMarginView(page, true);

  const bubbles = page.locator("[data-testid^='margin-bubble-']");
  const left = page.locator("[data-testid='margin-column-left']");
  const right = page.locator("[data-testid='margin-column-right']");
  for (const text of ["Is Friday safe?", "Reads well."]) {
    await expect(right.locator(bubbles).filter({ hasText: text })).toHaveCount(1);
    await expect(bubbles.filter({ hasText: text })).toHaveCount(1);
  }
  // Nothing belongs on the left, so its track is not reserved either.
  await expect(left).toHaveCount(0);

  // The user's own note still goes left, alone.
  await seedNoteViaPopup(page, "my own note");
  await expect(left.locator(bubbles)).toHaveCount(1);
  await expect(left.locator(bubbles)).toContainText("my own note");
  await expect(right.locator(bubbles)).toHaveCount(2);

  // In the narrowest band each is a dot, not a clipped "From: Sam Quill".
  await page.setViewportSize({ width: 750, height: 800 });
  const card = right.locator(".is-density-stub").first();
  await expect(card).toBeVisible();
  await expect(right.locator("[data-testid^='annotation-import-byline-']:visible")).toHaveCount(0);
  const dot = await card
    .locator(".ach-author")
    .evaluate((el) => getComputedStyle(el, "::before").width);
  expect(dot).toBe("6px");
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test("tab switch: bubbles rebind to the active doc's annotations", async ({ page }) => {
  // Regression guard for PR #720's hoist of margin handlers into a single
  // `$derived`. If the handlers were ever destructured at the call site (or
  // captured into a non-reactive const), they would freeze on the first tab's
  // ydoc/docId and the second tab's bubbles would render against stale state.
  // The visible bubble set switching after a tab swap proves the $derived
  // re-runs against the new `activeTab`.
  const dirB = createFixtureDir("sample2.md");
  try {
    const fileA = path.join(tmpDir, "sample.md");
    const fileB = path.join(dirB, "sample2.md");

    // sample.md has "# Test Document" (title 2..15 = "Test Document").
    // sample2.md has "# Second Document" (title 2..17 = "Second Document").
    // tandem_comment validates textSnapshot against the actual range text and
    // silently drops the annotation on mismatch, so each file gets its own
    // range tuple.
    await mcp.callTool("tandem_open", { filePath: fileA });
    await mcp.callTool("tandem_comment", {
      from: TITLE_FROM,
      to: TITLE_TO,
      text: "doc A comment",
      textSnapshot: TITLE_TEXT,
    });
    await mcp.callTool("tandem_open", { filePath: fileB });
    await mcp.callTool("tandem_comment", {
      from: 2,
      to: 17,
      text: "doc B comment",
      textSnapshot: "Second Document",
    });

    await page.goto("/");
    await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
    await setMarginView(page, true);

    // Doc B is active (most recent open). Exactly one comment bubble on the right.
    const rightBubbles = page.locator(
      "[data-testid='margin-column-right'] [data-testid^='margin-bubble-']",
    );
    await expect(rightBubbles).toHaveCount(1, { timeout: 5_000 });
    const bIds = await rightBubbles.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-testid")),
    );

    // Switch to doc A. The bubble set must change — proving the column annotation
    // input (and, by extension, the $derived that produces the handlers reading
    // `activeTab.ydoc`/`activeTab.id`) re-evaluated against the new tab.
    // Address the tab by its name span's exact text, so "sample.md" doesn't
    // collide with "sample2.md" via substring matching. Not by aria-label: with
    // ownership on that also carries the owner badge's text (#2358 PR 5b).
    const tabA = page.locator("[role='tab']").filter({
      has: page.locator("[data-testid^='tab-name-']", { hasText: /^sample\.md$/ }),
    });
    await expect(tabA).toBeVisible({ timeout: 5_000 });
    await tabA.click();

    await expect(rightBubbles).toHaveCount(1, { timeout: 5_000 });
    await expect
      .poll(
        async () =>
          await rightBubbles.evaluateAll((els) => els.map((el) => el.getAttribute("data-testid"))),
        { timeout: 5_000, message: "bubble id must change on tab switch" },
      )
      .not.toEqual(bIds);

    // A card selected here must not select one in the other document (it is open and
    // synced, so its comment is there at once). The pointer is off both cards.
    const lit = page.getByTestId("margin-leader-lit");
    await rightBubbles.locator(".tandem-annotation-card").click();
    await page.mouse.move(5, 5);
    await expect(lit).toHaveCount(1);
    const tabB = page.locator("[role='tab']").filter({
      has: page.locator("[data-testid^='tab-name-']", { hasText: /^sample2\.md$/ }),
    });
    await tabB.click();
    await expect
      .poll(() =>
        rightBubbles.evaluateAll((els) => els.map((el) => el.getAttribute("data-testid"))),
      )
      .toEqual(bIds);
    await nextFrames(page, 5);
    await expect(lit).toHaveCount(0);
  } finally {
    cleanupFixtureDir(dirB);
  }
});

test("toggle off after on: margin columns unmount", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });

  await setMarginView(page, true);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  // Also wait for a real bubble to confirm the on-state is fully wired before
  // we toggle off (otherwise the toggle-off race might pass for the wrong reason).
  await expect(
    page.locator("[data-testid='margin-column-right'] [data-testid^='margin-bubble-']").first(),
  ).toBeVisible({ timeout: 5_000 });

  await setMarginView(page, false);
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(0);
});

/**
 * INVARIANT 1 (App.svelte:1554-1559): the `marginLayerEl` <div> — the grid
 * stage container `[data-testid='editor-stage']` — must stay mounted across
 * `marginView` toggles. If a future refactor wraps it in `{#if marginView}`,
 * the `bind:this` ref nulls on toggle-off and re-binds to a NEW element on
 * toggle-on; `useMarginPositions`'s `$effect` would tear down + re-subscribe,
 * but any `getBoundingClientRect()` reads queued during the gap would return
 * the wrong rect, and the doc warning at
 * `feedback_svelte_state_bind_this_loop` becomes a retry storm.
 *
 * The pre-existing "toggle off after on" test (above) only proves the inner
 * margin-column children unmount; it never cycles back ON to verify bubbles
 * re-anchor against the SAME stage element. The off→on→off→on cycle below
 * captures stage element identity and asserts it survives the round trip,
 * plus a margin bubble re-anchors on re-enable.
 */
test("INVARIANT 1: editor-stage element survives off→on→off→on toggle cycle", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });

  // Stamp the stage element with a unique session id BEFORE the cycle. The id
  // is read after each toggle; surviving the cycle == same DOM node throughout
  // == `bind:this` never re-bound == invariant held.
  const stage = page.locator("[data-testid='editor-stage']");
  await expect(stage).toHaveCount(1, { timeout: 5_000 });
  const stageId = `stage-${Math.random().toString(36).slice(2, 10)}`;
  await stage.evaluate((el, id) => {
    el.setAttribute("data-test-stage-id", id);
  }, stageId);

  // Cycle: on → off → on → off → on.
  await setMarginView(page, true);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  await expect(stage).toHaveAttribute("data-test-stage-id", stageId);

  await setMarginView(page, false);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(0);
  await expect(stage).toHaveAttribute("data-test-stage-id", stageId);

  await setMarginView(page, true);
  // The bubble must re-render and re-anchor on the SAME stage element. If the
  // stage had remounted, the bubble would render but `useMarginPositions`
  // would be working against a stale bind reference and bubble Y would be
  // wrong (or the bubble would never appear if the effect cleanup ran late).
  await expect(
    page.locator("[data-testid='margin-column-right'] [data-testid^='margin-bubble-']").first(),
  ).toBeVisible({ timeout: 5_000 });
  await expect(stage).toHaveAttribute("data-test-stage-id", stageId);

  await setMarginView(page, false);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(0);
  await expect(stage).toHaveAttribute("data-test-stage-id", stageId);
});

/**
 * Shared setup for the rail tests below: a comment (right side) and a note
 * (left side), margin view on, both rails closed, at 1600px — one rail open
 * stays clear of the narrow threshold there (≈ 544 + railWidth + 480). With
 * Stage C-1 empty-collapse the left column only mounts when a pending note
 * exists, so the note is what makes the left half of each assertion real.
 */
async function openWithBothMarginSides(page: Page) {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });
  await setMarginView(page, true);
  await seedNoteViaPopup(page, "left-side note");
  const leftCol = page.locator("[data-testid='margin-column-left']");
  const rightCol = page.locator("[data-testid='margin-column-right']");
  await expect(leftCol).toHaveCount(1);
  await expect(rightCol).toHaveCount(1);
  return {
    leftCol,
    rightCol,
    leftHandle: page.locator(`[data-testid='${RAIL_HANDLE_TESTID.left}']`),
    rightHandle: page.locator(`[data-testid='${RAIL_HANDLE_TESTID.right}']`),
  };
}

/**
 * #892 — the LEFT rail is the OUTLINE (nothing to do with annotations), so
 * opening it never hides a margin: hiding the left-margin notes when the
 * outline opens was a leftover geometric hack from the absolute-positioning
 * layout. The `1fr` gutters + the narrow threshold handle space.
 */
test("opening the outline keeps both margin columns (#892 decoupling)", async ({ page }) => {
  const { leftCol, rightCol, leftHandle } = await openWithBothMarginSides(page);
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect(leftHandle).toHaveCount(1, { timeout: 3_000 });
  await expect(leftCol).toHaveCount(1);
  await expect(rightCol).toHaveCount(1);
});

/**
 * `hideMarginWithRightPanel` (default on): pinning the right panel (Annotations
 * or Chat) hides BOTH margins, so the cards show in one place at a time, and
 * closing it brings them back. Unticking the option restores #892's behaviour
 * on the right: the pinned panel and both margins coexist.
 */
test("pinning the right panel hides both margins by default; unticking keeps them", async ({
  page,
}) => {
  const { leftCol, rightCol, rightHandle } = await openWithBothMarginSides(page);

  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect(rightHandle).toHaveCount(1, { timeout: 3_000 });
  await expect(leftCol).toHaveCount(0);
  await expect(rightCol).toHaveCount(0);
  // Both tracks give their width back (no phantom reserve while hidden).
  await expect.poll(async () => (await marginTracks(page)).right).toBe("0px");
  expect((await marginTracks(page)).left).toBe("0px");

  // Close it → both margins return.
  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect(rightHandle).toHaveCount(0, { timeout: 3_000 });
  await expect(leftCol).toHaveCount(1);
  await expect(rightCol).toHaveCount(1);

  // Untick the option, pin the panel again → both margins stay.
  await setHideWithPanel(page, false);
  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect(rightHandle).toHaveCount(1, { timeout: 3_000 });
  await expect(leftCol).toHaveCount(1);
  await expect(rightCol).toHaveCount(1);
});

/**
 * Only the PINNED panel counts: a right panel revealed by hovering the
 * collapsed edge floats over the editor (`railFloat.floating.right`), so the margins
 * stay put underneath it.
 */
test("a hover-revealed right panel does not hide the margins", async ({ page }) => {
  const { leftCol, rightCol } = await openWithBothMarginSides(page);
  const shell = page.locator(".rail-shell-right");
  // Wait for the collapsed shell to settle at its 14px rest width before
  // hovering (see `collapseRightRail` in rail-float-reveal.spec.ts for why a
  // mid-transition hover never arms the float).
  await expect(shell).toHaveCSS("width", "14px");
  await shell.hover();
  await expect(page.locator("[data-testid='rail-float-right']")).toHaveCount(1);
  await expect(leftCol).toHaveCount(1);
  await expect(rightCol).toHaveCount(1);
});

/** The option only means something while margin view is on, so it greys out. */
test("the hide-with-panel option is disabled while margin view is off", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await openMarginSettings(page);
  const marginInput = page.locator("[data-testid='settings-modal-margin-view-toggle'] input");
  const hideInput = page.locator(
    "[data-testid='settings-modal-margin-hide-with-panel-toggle'] input",
  );
  await expect(marginInput).not.toBeChecked();
  await expect(hideInput).toBeDisabled();
  await expect(hideInput).toBeChecked(); // default on, shown even while greyed
  await marginInput.click();
  await expect(hideInput).toBeEnabled();
});

/**
 * #683 PR3 — Narrow-viewport auto-hide. Below a computed threshold (margin
 * reserve + open rails + minimum readable editor width), BOTH columns hide
 * regardless of rail state, so the editor never gets crushed.
 */
test("PR3: narrow viewport hides both margin columns", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  // Comment-only doc: right side has content (mounts), left empty-collapses
  // (Stage C-1). The right column is the "visible at wide" proxy.
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);

  // Shrink to a width well below the stub→off floor (t3 ≈ 600). Below it BOTH
  // sides go off regardless of content, so even the populated right side hides.
  await page.setViewportSize({ width: 500, height: 900 });
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(0);

  // Grow back to a wide viewport → the populated right column returns.
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);
});

/**
 * #683 PR3 — Hysteresis. The narrowSticky entry/exit bands are offset by
 * MARGIN_VIEW_HYSTERESIS_PX (32) so a viewport drag through the threshold
 * doesn't flip columns on/off at 60fps. We resize across the boundary three
 * times (narrow → just-over → narrow) and confirm the columns end up in the
 * narrow state without thrashing back to visible on the brief overshoot.
 */
test("PR3: boundary resize does not flicker (hysteresis)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  // Stage C-1: hysteresis is tested at the stub→off floor (t3 ≈ 600, rails
  // closed). The comment is right-side, so the RIGHT column is the populated
  // probe. Below t3 → off (right hidden); a small overshoot back above t3 but
  // inside the 32px deadband must NOT re-show it; then drop below again.
  const right = page.locator("[data-testid='margin-column-right']");
  await page.setViewportSize({ width: 560, height: 900 }); // < t3 → off
  await expect(right).toHaveCount(0);

  await page.setViewportSize({ width: 620, height: 900 }); // in [t3, t3+H) → hold off
  await nextFrames(page);
  await expect(right).toHaveCount(0);

  await page.setViewportSize({ width: 560, height: 900 });
  await expect(right).toHaveCount(0);

  // Clear the deadband (> t3 + H ≈ 632) → the stub re-shows, proving the column
  // wasn't simply stuck off.
  await page.setViewportSize({ width: 700, height: 900 });
  await expect(right).toHaveCount(1);
});

/**
 * #683 PR3 — Auto-hide must not write user-intent state. The narrow-collapse
 * flag is local to App.svelte; sweeping the viewport through and back across
 * the threshold must leave `rightPanelVisible`/`leftPanelVisible` in
 * `tandem:settings` untouched. Without this guarantee, a window resize would
 * silently overwrite the user's persisted panel preferences.
 */
test("PR3: narrow-collapse does not overwrite persisted rail visibility", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  // `setMarginView` closes both rails as a setup side effect (so existing
  // tests don't trip on the default-right-rail visible behaviour). Run it
  // first, THEN snapshot the rail state — this test is checking that the
  // viewport sweep doesn't write to settings, not that the setup helper
  // leaves them untouched.
  await setMarginView(page, true);

  const before = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw
      ? (JSON.parse(raw) as { rightPanelVisible?: unknown; leftPanelVisible?: unknown })
      : null;
  }, TANDEM_SETTINGS_KEY);

  // Sweep through the narrow boundary and back. Wait between transitions so
  // the $effect that drives narrowSticky actually runs — if it were ever to
  // touch settings, this is when it would. `nextFrames` covers the full
  // resize → ResizeObserver → useViewportWidth rAF debounce → $effect → DOM
  // chain deterministically (replaces a hardcoded 120ms wait).
  await page.setViewportSize({ width: 700, height: 900 });
  await nextFrames(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await nextFrames(page);

  // Settings must reflect the pre-sweep snapshot exactly.
  const after = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw
      ? (JSON.parse(raw) as { rightPanelVisible?: unknown; leftPanelVisible?: unknown })
      : null;
  }, TANDEM_SETTINGS_KEY);
  expect(after?.rightPanelVisible).toBe(before?.rightPanelVisible);
  expect(after?.leftPanelVisible).toBe(before?.leftPanelVisible);
});

/**
 * Stage A (Phase 3.5) — the editor stage reserves margin width PER SIDE, not
 * globally. The old `editorMaxWidth` cascade subtracted the full both-sides
 * reserve whenever margin view was effectively on (defect #1); the grid gives
 * each side its own track. The runtime residual we can assert at the E2E layer:
 * tracks carry the reserve only while margins render (on → non-zero, off → 0),
 * and (since #892) a rail opening does NOT collapse a track. Stage C-1 adds the
 * runtime per-side asymmetry: a side with no pending annotation empty-collapses
 * to 0 while the other reserves — so a comment-only doc reserves the right track
 * and zeroes the left at runtime. We read the resolved grid-template-columns off
 * the stage — [gutter, marginL, content, marginR, gutter] — so tokens[1]/
 * tokens[3] are the px reserves.
 */
async function marginTracks(
  page: import("@playwright/test").Page,
): Promise<{ left: string; right: string }> {
  return page.locator("[data-testid='editor-stage']").evaluate((el) => {
    const cols = getComputedStyle(el).gridTemplateColumns.split(/\s+/);
    return { left: cols[1], right: cols[3] };
  });
}

test("Stage A: tracks reserve only while margins render, outline-independent", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  // 1600 keeps a single-rail-open layout clear of the narrow auto-hide band
  // (threshold with one ~300px rail open ≈ 544 + 300 + 480 = 1324 < 1600).
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });

  // Comment-only doc, margins on, both rails closed. Stage C-1 takes the
  // per-side reserve down to ANNOTATION granularity: the RIGHT side has content
  // (track reserves), the LEFT side has no pending note → empty-collapses to 0.
  await setMarginView(page, true);
  await expect.poll(async () => (await marginTracks(page)).right).not.toBe("0px");
  expect((await marginTracks(page)).left).toBe("0px");

  // Open the LEFT rail (outline) → the right track is UNCHANGED (#892
  // decoupling); the left stays 0 (still no note — not because the rail opened).
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect(page.locator(`[data-testid='${RAIL_HANDLE_TESTID.left}']`)).toHaveCount(1, {
    timeout: 3_000,
  });
  expect((await marginTracks(page)).right).not.toBe("0px");
  expect((await marginTracks(page)).left).toBe("0px");

  // Disable margin view → both tracks collapse to 0 (no phantom reserve — the
  // residual of defect #1: the old cascade reserved the full width even off).
  await page.keyboard.press("Alt+Shift+ArrowLeft"); // re-close the left rail
  await setMarginView(page, false);
  await expect.poll(async () => (await marginTracks(page)).right).toBe("0px");
  expect((await marginTracks(page)).left).toBe("0px");
});

/**
 * Regression for the grid-row bug found during Stage A dogfooding: the margin
 * tracks (grid columns 2 & 4) are declared AFTER the content (column 3) in DOM
 * order but at LOWER column indices, so under the default sparse
 * `grid-auto-flow: row` they were bumped into a SECOND row below the content —
 * dumping every bubble at the bottom of the stage. The fix pins all cells to
 * `grid-row: 1`. Guard it by asserting each margin track's top coincides with
 * the stage's top (single row), not content-height below it.
 */
test("Stage A: margin tracks share the stage's top row (grid-row regression)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  // Comment-only doc → only the RIGHT track renders (left empty-collapses,
  // Stage C-1). One rendered `.margin-track` is enough to guard the grid-row
  // pin — the bug would dump it a full content-height below the stage top.
  await expect(page.locator(".margin-track")).toHaveCount(1, { timeout: 5_000 });

  const deltas = await page.evaluate(() => {
    const stage = document.querySelector("[data-testid='editor-stage']");
    const tracks = [...document.querySelectorAll(".margin-track")];
    if (!stage || tracks.length === 0) return null;
    const stageTop = stage.getBoundingClientRect().top;
    return tracks.map((t) => Math.abs(t.getBoundingClientRect().top - stageTop));
  });
  expect(deltas).not.toBeNull();
  // Each rendered track's top within 1px of the stage top → grid row 1. The bug
  // put them a full content-height (hundreds of px) below.
  for (const delta of deltas as number[]) expect(delta).toBeLessThan(1);
});

/**
 * Stage C-1 — the CYCLE REGRESSION the plan review flagged as the HIGH blocker.
 * The presence-collapse booleans (`getLeftHasPending`/`getRightHasPending`) MUST
 * read the ungated `visibleAnnotations`, not the `effectivelyOn`-gated render
 * arrays. If a future refactor re-wires them off the gated arrays, the `$derived`
 * graph closes a loop through `effectivelyOn` and latches "all-off" — margin view
 * silently renders NOTHING despite being on with a pending annotation. This test
 * fails loudly in exactly that case: margin view on + a pending comment must
 * render the right column AND its bubble.
 */
test("C-1: margin view on with a pending comment renders the column (cycle regression)", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  // The load-bearing assertion: the column renders (not silently empty).
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  await expect(
    page.locator("[data-testid='margin-column-right'] [data-testid^='margin-bubble-']").first(),
  ).toBeVisible({ timeout: 5_000 });
});

/**
 * Stage C-1 empty-collapse — a NOTE (left) + COMMENT (right) make BOTH sides
 * present, so both columns mount and both tracks reserve width. The complement
 * to the comment-only tests above (which prove the empty left side collapses).
 */
test("C-1: a note + a comment mount both columns (presence on both sides)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "right-side comment",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  await seedNoteViaPopup(page, "left-side note");

  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(1);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  const tracks = await marginTracks(page);
  expect(tracks.left).not.toBe("0px");
  expect(tracks.right).not.toBe("0px");
});

/**
 * Stage C-1 empty-collapse is LIVE: adding the first note to a previously-empty
 * left side expands its track (and removing the last would collapse it again —
 * the symmetric direction is covered by the comment-only static tests). Proves
 * the presence booleans recompute against `visibleAnnotations` as annotations
 * change, not just at mount.
 */
test("C-1: adding the first note expands the collapsed left side live", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "right-side comment",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  // Comment-only start: left collapsed, right present.
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(0);

  // Add the first left-side note → left expands live.
  await seedNoteViaPopup(page, "first note");
  await expect(page.locator("[data-testid='margin-column-left']")).toHaveCount(1);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);
});

/**
 * Stage C-1 continuum — as the viewport narrows, the rendered margin track steps
 * full → narrow → stub → off. We assert the right track (comment side) shrinks
 * MONOTONICALLY across the bands, then disappears below the off floor —
 * estimate-independent (it tests the ladder property, not the specific px so it
 * survives a `narrow`/`stub` width tune). Rails are closed by setMarginView, so
 * thresholds are t1≈1024 / t2≈864 / t3≈600.
 */
test("C-1: narrowing the viewport steps the margin track full→narrow→stub→off", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "Margin candidate",
    textSnapshot: TITLE_TEXT,
  });
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  const rightCol = page.locator("[data-testid='margin-column-right']");
  const rightTrackPx = async () => parseFloat((await marginTracks(page)).right);

  // full band (> t1): widest reserve.
  await page.setViewportSize({ width: 1200, height: 900 });
  await expect.poll(rightTrackPx).toBeGreaterThan(0);
  const fullPx = await rightTrackPx();

  // narrow band (t2 < w < t1): strictly narrower than full.
  await page.setViewportSize({ width: 950, height: 900 });
  await expect.poll(rightTrackPx).toBeLessThan(fullPx);
  const narrowPx = await rightTrackPx();
  expect(narrowPx).toBeGreaterThan(0);

  // stub band (t3 < w < t2): strictly narrower than narrow.
  await page.setViewportSize({ width: 750, height: 900 });
  await expect.poll(rightTrackPx).toBeLessThan(narrowPx);
  expect(await rightTrackPx()).toBeGreaterThan(0);

  // off (< t3): the column unmounts entirely.
  await page.setViewportSize({ width: 500, height: 900 });
  await expect(rightCol).toHaveCount(0);
});

/**
 * Stage C-2 — density variants. The `MarginMode` continuum (C-1) drives a
 * per-card density (`cardDensity`): in the NARROW band an inactive card clamps
 * to a one-line teaser and the active (focused) card expands to full; in the
 * STUB band EVERY card is a ~22px pip regardless of active/editing — the 28px
 * stub track can't hold card chrome (see the stub-geometry note in
 * cardDensity.ts; this is the resolved divergence from plan §5 "stub click →
 * full in place" and the C4 bundle, where the collapsed pill also never expands
 * itself but lives in a 128px-wide column that production's 28px track is not).
 * Widths reuse the C-1 ladder (1200=full / 950=narrow / 750=stub / 500=off),
 * proven deterministic above. The card carries `data-density` for assertions.
 *
 * Nothing is selected on load (empty is the resting state — the dedicated
 * review mode was removed), so these specs seed TWO comments and click one to
 * fix which is active. The active card is `full` in the narrow band; the other
 * is then deterministically inactive (clamped at narrow / a pip at stub).
 */
async function seedTwoComments(): Promise<{ idA: string; idB: string }> {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  const a = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "first comment — the one these specs activate",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  })) as { error: false; data: { annotationId: string } } | { error: true };
  const b = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM + 5,
    to: TITLE_TO,
    text: "a fairly long second comment body so the clamp visibly collapses it to one line",
    textSnapshot: TITLE_TEXT.slice(5),
  })) as { error: false; data: { annotationId: string } } | { error: true };
  if (a.error !== false || b.error !== false) throw new Error("tandem_comment failed");
  return { idA: a.data.annotationId, idB: b.data.annotationId };
}

test("C-2: narrow band clamps the inactive card while the active one stays full", async ({
  page,
}) => {
  const { idA, idB } = await seedTwoComments();
  await page.setViewportSize({ width: 950, height: 900 }); // narrow band
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  // Scope through the `margin-bubble-{id}` wrapper: the `annotation-card-{id}`
  // testid also appears in the always-mounted (display:none) side panel, so a
  // bare card selector matches two elements.
  const cardA = page.locator(
    `[data-testid='margin-bubble-${idA}'] [data-testid='annotation-card-${idA}']`,
  );
  const cardB = page.locator(
    `[data-testid='margin-bubble-${idB}'] [data-testid='annotation-card-${idB}']`,
  );
  await expect(cardA).toBeVisible({ timeout: 5_000 });
  await expect(cardB).toBeVisible({ timeout: 5_000 });

  // Force A active → A full, B inactive → clamped. Deterministic regardless of
  // which card the review hook auto-selects on load.
  await cardA.click();
  await expect(cardA).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(cardB).toHaveAttribute("data-density", "clamped", { timeout: 5_000 });
  // Action row is hidden in clamped (the accept button lives in `.aca-row`).
  await expect(cardB.locator("[data-testid^='accept-btn-']")).toBeHidden();

  // [MF-3] — the clamped card is actually SHORTER, not just missing its action
  // row. Capture B's clamped height, activate B (which clamps A), assert B grew.
  const clampedBox = await cardB.boundingBox();
  expect(clampedBox).not.toBeNull();

  await cardB.click();
  await expect(cardB).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(cardA).toHaveAttribute("data-density", "clamped", { timeout: 5_000 });
  await expect(cardB.locator("[data-testid^='accept-btn-']")).toBeVisible();
  await expect
    .poll(async () => (await cardB.boundingBox())?.height ?? 0, {
      timeout: 5_000,
      message: "activated (full) card must be taller than the clamped teaser",
    })
    .toBeGreaterThan((clampedBox as { height: number }).height);
});

test("C-2: stub band collapses every card to a pip that fits the column and stays a pip when clicked", async ({
  page,
}) => {
  const { idA, idB } = await seedTwoComments();
  // Edited, so its header also carries "(edited)", which must not spill either.
  await mcp.callTool("tandem_editAnnotation", { id: idA, content: "Reworded" });
  await page.setViewportSize({ width: 750, height: 900 }); // stub band
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  // Scope through `margin-bubble-{id}` — the card testid is also present in the
  // always-mounted (display:none) side panel.
  const bubbleA = page.locator(`[data-testid='margin-bubble-${idA}']`);
  const cardA = bubbleA.locator(`[data-testid='annotation-card-${idA}']`);
  const cardB = page.locator(
    `[data-testid='margin-bubble-${idB}'] [data-testid='annotation-card-${idB}']`,
  );
  await expect(cardA).toBeVisible({ timeout: 5_000 });
  await expect(cardB).toBeVisible({ timeout: 5_000 });

  // Both cards are pips in the stub band — active state is irrelevant.
  await expect(cardA).toHaveAttribute("data-density", "stub", { timeout: 5_000 });
  await expect(cardB).toHaveAttribute("data-density", "stub", { timeout: 5_000 });

  // Body / snippet / actions collapse in stub; the wrapper persists so the pip
  // is clickable (stub ≠ display:none).
  await expect(cardA.locator(".aca-body")).toBeHidden();
  await expect(cardA.locator("[data-testid^='accept-btn-']")).toBeHidden();
  // The header's type row goes too, and it needs its own assertion rather than
  // riding on the two above. `.ach-type` is the last selector in a
  // comma-separated group in AnnotationCard.svelte, so a change that unhides
  // only IT leaves every other member of that group hiding correctly. Since the
  // type badge became an icon it is the widest thing in that row, and the stub
  // track is where width is scarcest — the scrollWidth gate below is measured
  // on a pip that fits comfortably, so it will not reliably catch the spill.
  await expect(cardA.locator(".ach-type")).toBeHidden();
  await expect(cardA.locator(".ach-edited")).toHaveCount(1);
  await expect(cardA.locator(".ach-edited")).toBeHidden();

  // THE ACCEPTANCE GATE (advisor): the stub card must FIT inside its column —
  // no horizontal spill past the column edge (the clipping bug the continuum
  // exposed). `scrollWidth > clientWidth` is precisely the overflow signature;
  // a 1px tolerance absorbs sub-pixel rounding.
  const fit = await cardA.evaluate((el) => {
    const e = el as HTMLElement;
    return { scrollWidth: e.scrollWidth, clientWidth: e.clientWidth };
  });
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth + 1);

  // The card's rendered box must also sit within its column wrapper.
  const within = await bubbleA.evaluate((wrapper) => {
    const card = wrapper.querySelector("[data-testid^='annotation-card-']") as HTMLElement | null;
    if (!card) return false;
    const w = wrapper.getBoundingClientRect();
    const c = card.getBoundingClientRect();
    return c.right <= w.right + 1 && c.left >= w.left - 1;
  });
  expect(within).toBe(true);

  // A stub stays a pip even when it's the ACTIVE review target — the 28px stub
  // track has no room to expand in place. Selection no longer auto-loads (empty
  // is the resting state since the dedicated review mode was removed), so make a
  // card active by clicking the comment's anchor span in the EDITOR: a click on
  // the pip itself opens the Annotations panel over the column (#928, below). The density code path is identical regardless of how the
  // card became active.
  await page.locator(".tandem-editor [data-annotation-id]").first().click();
  const activeStub = page.locator(
    "[data-testid='margin-column-right'] .tandem-annotation-card.is-review-target",
  );
  await expect(activeStub).toHaveAttribute("data-density", "stub", { timeout: 5_000 });
  await expect(activeStub.locator(".aca-body")).toBeHidden();
});

/**
 * #928 — a dot has no room to open in place, so it opens its card in the
 * Annotations panel. Every dot must be reachable, including several on one line.
 */
test("a margin dot opens its card in the panel, and Escape returns to the dot", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  // Three on the title's one line, "# Test Document".
  for (const [from, to, text] of [
    [2, 6, "First word"],
    [7, 15, "Second word"],
    [2, 15, "Whole title"],
  ] as const) {
    await mcp.callTool("tandem_comment", { from, to, text });
  }
  await page.setViewportSize({ width: 750, height: 900 }); // stub band
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await setMarginView(page, true);

  const dots = page.locator(
    "[data-testid='margin-column-right'] .tandem-annotation-card[data-density='stub']",
  );
  await expect(dots).toHaveCount(3);
  const panel = page.locator("[data-testid='rail-float-right']");
  const seen = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const dot = dots.nth(i);
    const testId = (await dot.getAttribute("data-testid")) as string;
    seen.add(testId);
    // A real mouse click fails here if another dot covers this one's centre.
    if (i < 2) await dot.click();
    else {
      await dot.focus();
      await page.keyboard.press("Enter");
    }
    const card = panel.getByTestId(testId);
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport({ ratio: 1 });
    // Tiptap focuses the editor a frame late; the card must still have it.
    await page.waitForTimeout(500);
    await expect(card).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(dot).toBeFocused();
  }
  expect(seen.size).toBe(3);

  // Escape in the reply box cancels the reply and leaves the panel open.
  await dots.first().click();
  await panel.getByRole("button", { name: "Reply" }).first().click();
  await panel.locator("textarea").first().press("Escape");
  await expect(panel.locator(".tandem-annotation-card textarea")).toHaveCount(0);
  await expect(panel).toBeVisible();
});

/**
 * Stage C-2 — the ACTIVE-FULL-AT-NARROW fit guard (advisor). The stub-band
 * scrollWidth gate above runs on a pip that trivially fits; the case that can
 * still clip is the *active/full* card at narrow=160, where a richer card type
 * renders its full body inside the slimmest non-stub track. SuggestionCard is
 * the worst offender: its diff box (`suggestion-diff-{id}`) holds a
 * strikethrough-old → new pair of padded, background-filled spans whose
 * min-content is wider than the plain comment we measured for the stub
 * diagnosis. Clicking the suggestion's editor anchor makes it the active review
 * target → `full` in the narrow band, so a single suggestion exercises exactly
 * this path. The acceptance gate is the same one the stub spec uses, one band
 * over and one card type richer: the card root must not spill past its column.
 */
test("C-2: an active suggestion at narrow fits its column (no diff-box spill)", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  const created = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "tighten the heading",
    // A realistic multi-word replacement — the diff box must wrap it inside the
    // 160px narrow track, not push the card wider than the column.
    suggestedText: "Comprehensive Project Title",
    textSnapshot: TITLE_TEXT,
  })) as { error: false; data: { annotationId: string } } | { error: true };
  if (created.error !== false) throw new Error("tandem_comment (suggestion) failed");
  const id = created.data.annotationId;

  await page.setViewportSize({ width: 950, height: 900 }); // narrow band
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);

  const bubble = page.locator(`[data-testid='margin-bubble-${id}']`);
  const card = bubble.locator(`[data-testid='annotation-card-${id}']`);
  await expect(card).toBeVisible({ timeout: 5_000 });

  // Selection no longer auto-loads (empty is the resting state since the
  // dedicated review mode was removed), so click the suggestion's editor anchor
  // to make it the active review target — only then does it render `full`
  // (active) rather than the clamped resting density. Clicking the center-column
  // anchor routes through handleEditorClick → selects this annotation.
  await page.locator(".tandem-editor [data-annotation-id]").first().click();

  // Active suggestion → full at narrow. The diff box must actually render (this
  // is the body that the stub band hides and the clamped band collapses — here
  // it's the full, unclamped suggestion).
  await expect(card).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(card.locator(`[data-testid='suggestion-diff-${id}']`)).toBeVisible({
    timeout: 5_000,
  });

  // THE ACCEPTANCE GATE: the full suggestion card must FIT its narrow column —
  // the diff-box spans must wrap, not spill horizontally past the card edge.
  // `scrollWidth > clientWidth` is the overflow signature; 1px absorbs rounding.
  const fit = await card.evaluate((el) => {
    const e = el as HTMLElement;
    return { scrollWidth: e.scrollWidth, clientWidth: e.clientWidth };
  });
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth + 1);

  // And the rendered box sits within its column wrapper (catches a spill that a
  // card-internal `overflow:clip` would hide from scrollWidth but still paint
  // past the column edge).
  const within = await bubble.evaluate((wrapper) => {
    const c = wrapper.querySelector("[data-testid^='annotation-card-']") as HTMLElement | null;
    if (!c) return false;
    const w = wrapper.getBoundingClientRect();
    const r = c.getBoundingClientRect();
    return r.right <= w.right + 1 && r.left >= w.left - 1;
  });
  expect(within).toBe(true);
});

test("C-2: density sweep full→narrow→stub→full emits no console errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  const { idA, idB } = await seedTwoComments();
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });

  await setMarginView(page, true);
  // Scope through `margin-bubble-{id}` — the card testid is also present in the
  // always-mounted (display:none) side panel.
  const cardA = page.locator(
    `[data-testid='margin-bubble-${idA}'] [data-testid='annotation-card-${idA}']`,
  );
  const cardB = page.locator(
    `[data-testid='margin-bubble-${idB}'] [data-testid='annotation-card-${idB}']`,
  );
  await expect(cardA).toBeVisible({ timeout: 5_000 });

  // Fix A active so B is deterministically inactive — B then steps through every
  // density as the viewport sweeps the bands (an active card would stay `full`
  // in the narrow band and never exercise `clamped`).
  await cardA.click();
  await expect(cardA).toHaveClass(/is-review-target/, { timeout: 5_000 });

  // compact (full band, crowded) → clamped (narrow) → stub → back to compact,
  // with a frame settle between each so the density `$effect` (overlay-close
  // guard) actually runs. A retry storm from a missing last-value guard would
  // surface as console errors here.
  //
  // B is `compact`, not `full`, at the 1200 full band: `seedTwoComments` anchors
  // BOTH comments inside the title line (TITLE_FROM..+4 and TITLE_FROM+5..
  // TITLE_TO), so they share a raw anchor top and the vertical-pressure pass
  // minimizes the inactive one. That is the crowd-minimize feature working, not
  // a regression — `seedTwoDistantComments` below covers the uncrowded
  // "full band → full density" contract this line used to carry.
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });
  await page.setViewportSize({ width: 950, height: 900 });
  await expect(cardB).toHaveAttribute("data-density", "clamped", { timeout: 5_000 });
  await page.setViewportSize({ width: 750, height: 900 });
  await expect(cardB).toHaveAttribute("data-density", "stub", { timeout: 5_000 });
  await page.setViewportSize({ width: 1200, height: 900 });
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });
  await nextFrames(page);

  // Filter to app/effect errors — ignore benign Y.js "Invalid access" stderr
  // noise documented in CLAUDE.md (it can surface as a console error in dev).
  const appErrors = errors.filter((e) => !/Invalid access|favicon/i.test(e));
  expect(appErrors, `unexpected console errors: ${appErrors.join("\n")}`).toEqual([]);
});

/* ───────────── Vertical pressure + elastic width (#917) ─────────────
 *
 * Two independent density pressures now exist. WIDTH drives `MarginMode`
 * (full/narrow/stub/off) and renders `clamped`; HEIGHT drives the crowding
 * verdict and renders `compact` — a one-line teaser that KEEPS the action row,
 * so a minimized card stays actionable. `seedTwoComments` above anchors both
 * comments inside the title line, which makes it a crowded fixture by
 * construction; `seedTwoDistantComments` is the uncrowded counterpart.
 */

// Offsets into the shared `sample.md` fixture (flat coordinates INCLUDE heading
// prefixes — Critical Rule #4's coordinate system). "Another" opens the last
// paragraph, ~10 rendered lines below the title, so two short cards anchored at
// the title and here cannot collide.
const LAST_PARA_FROM = 172;
const LAST_PARA_TO = 179;
const LAST_PARA_TEXT = "Another";

/** Two comments far enough apart vertically that no card pushes the other. */
async function seedTwoDistantComments(): Promise<{ idTop: string; idBottom: string }> {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  const a = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: "short top note",
    textSnapshot: TITLE_TEXT.slice(0, 4),
  })) as { error: false; data: { annotationId: string } } | { error: true };
  const b = (await mcp.callTool("tandem_comment", {
    from: LAST_PARA_FROM,
    to: LAST_PARA_TO,
    text: "short bottom note",
    textSnapshot: LAST_PARA_TEXT,
  })) as { error: false; data: { annotationId: string } } | { error: true };
  if (a.error !== false || b.error !== false) throw new Error("tandem_comment failed");
  return { idTop: a.data.annotationId, idBottom: b.data.annotationId };
}

/** Long enough to force several wrapped body lines at every C-1 column width. */
const LONG_COMMENT_TEXT =
  "This is a deliberately long annotation body written to force the card's " +
  "content to wrap across several lines at any realistic margin column width, " +
  "so the estimateHeightPx calibration guard exercises the body-wrap term " +
  "(bodyLines * BODY_LINE_PX) instead of only ever seeing the single-line " +
  "floor that every other fixture in this file happens to hit.";

/**
 * Same shape as `seedTwoDistantComments`, but the top comment's body is long
 * enough to wrap multiple lines. Kept far from the bottom comment so neither
 * crowds the other — density stays `full`, isolating the body-wrap term.
 */
async function seedLongAndDistantComment(): Promise<{ idTop: string; idBottom: string }> {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  const a = (await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_FROM + 4,
    text: LONG_COMMENT_TEXT,
    textSnapshot: TITLE_TEXT.slice(0, 4),
  })) as { error: false; data: { annotationId: string } } | { error: true };
  const b = (await mcp.callTool("tandem_comment", {
    from: LAST_PARA_FROM,
    to: LAST_PARA_TO,
    text: "short bottom note",
    textSnapshot: LAST_PARA_TEXT,
  })) as { error: false; data: { annotationId: string } } | { error: true };
  if (a.error !== false || b.error !== false) throw new Error("tandem_comment failed");
  return { idTop: a.data.annotationId, idBottom: b.data.annotationId };
}

/** Open the doc at a wide viewport with margin view on and both rails closed. */
async function openWideWithMargins(page: Page, width = 1600): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await expect(page.locator("[data-annotation-id]").first()).toBeVisible({ timeout: 15_000 });
  await setMarginView(page, true);
}

const marginCard = (page: Page, id: string) =>
  page.locator(`[data-testid='margin-bubble-${id}'] [data-testid='annotation-card-${id}']`);

/**
 * Seed the crowded fixture, open it wide with margins on, and return both cards.
 * `seedTwoComments` anchors both comments inside the title line, so they share a
 * raw anchor top — crowded by construction at every band.
 */
async function crowdedPair(page: Page): Promise<{
  idA: string;
  idB: string;
  cardA: ReturnType<typeof marginCard>;
  cardB: ReturnType<typeof marginCard>;
}> {
  const { idA, idB } = await seedTwoComments();
  await openWideWithMargins(page);
  const cardA = marginCard(page, idA);
  const cardB = marginCard(page, idB);
  await expect(cardA).toBeVisible({ timeout: 5_000 });
  return { idA, idB, cardA, cardB };
}

test("pressure: uncrowded cards at the full band stay full (no false positives)", async ({
  page,
}) => {
  const { idTop, idBottom } = await seedTwoDistantComments();
  await openWideWithMargins(page);

  const top = marginCard(page, idTop);
  const bottom = marginCard(page, idBottom);
  await expect(top).toBeVisible({ timeout: 5_000 });
  await expect(bottom).toBeVisible({ timeout: 5_000 });

  // Neither card pushes the other, so vertical pressure must not fire. This is
  // the coverage the density-sweep test used to carry before its fixture became
  // a crowded one.
  await expect(top).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(bottom).toHaveAttribute("data-density", "full", { timeout: 5_000 });
});

test("pressure: crowded cards minimize to compact and keep their action row", async ({ page }) => {
  const { cardA, cardB } = await crowdedPair(page);

  // Both comments share the title line, so the inactive one minimizes even at
  // the widest band — width is not the constraint here, height is.
  await cardA.click();
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });

  // The whole reason `compact` exists rather than reusing `clamped`: accept /
  // dismiss stay reachable without first expanding the card.
  await expect(cardB.locator("[data-testid^='accept-btn-']")).toBeVisible({ timeout: 5_000 });
  await expect(cardB.locator("[data-testid^='dismiss-btn-']")).toBeVisible();
  // ...while the space-consuming parts are gone.
  await expect(cardB.locator("[data-testid^='annotation-snippet-']")).toBeHidden();
});

test("pressure: minimizing keeps each bubble near its anchor dot", async ({ page }) => {
  await crowdedPair(page);

  // The actual user-visible goal: a card and the text it annotates stay on
  // screen together. Compare each bubble's top against its own anchor dot's cy,
  // polling so the collision sweep and the density pass both settle first.
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const bubbles = Array.from(
            document.querySelectorAll<HTMLElement>("[data-testid^='margin-bubble-']"),
          );
          let worst = 0;
          for (const b of bubbles) {
            const id = b.getAttribute("data-testid")!.replace("margin-bubble-", "");
            const dot = document.querySelector(
              `circle[data-testid='margin-anchor-dot'][data-annotation-id='${id}']`,
            );
            if (!dot) continue;
            const drift = Math.abs(b.getBoundingClientRect().top - dot.getBoundingClientRect().top);
            worst = Math.max(worst, drift);
          }
          return Math.round(worst);
        }),
      {
        timeout: 8_000,
        message: "every margin bubble should sit close to its own anchor dot",
      },
    )
    // Two cards on ONE line cannot both sit at zero drift — the lower one is at
    // least a compact card's height away. This bound is what the feature buys:
    // without minimizing, a full card pushes the second ~200px down.
    .toBeLessThan(160);
});

test("pressure: clicking a minimized card expands it; the other re-minimizes", async ({ page }) => {
  const { cardA, cardB } = await crowdedPair(page);

  await cardA.click();
  await expect(cardA).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });

  // Focus follows the click, so expansion moves with it — one card open at a
  // time unless pinned (next test).
  await cardB.click();
  await expect(cardB).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(cardA).toHaveAttribute("data-density", "compact", { timeout: 5_000 });
});

test("pressure: the chevron pins a card open across a focus change", async ({ page }) => {
  const { idB, cardA, cardB } = await crowdedPair(page);

  await cardA.click();
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });

  const pinB = page.locator(`[data-testid='margin-pin-btn-${idB}']`);
  await expect(pinB).toHaveAttribute("aria-expanded", "false");
  await pinB.click();
  await expect(cardB).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(pinB).toHaveAttribute("aria-expanded", "true");

  // The distinction from plain click-to-expand: focus moves away and B STAYS
  // open. Also proves the pin's `stopPropagation` worked — had the click fallen
  // through to the card root it would have focused B instead of leaving A active.
  await cardA.click();
  await expect(cardA).toHaveAttribute("data-density", "full", { timeout: 5_000 });
  await expect(cardB).toHaveAttribute("data-density", "full", { timeout: 5_000 });

  // Un-pinning returns it to the pressure verdict.
  await pinB.click();
  await expect(pinB).toHaveAttribute("aria-expanded", "false");
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });
});

test("pressure: the height estimate tracks the real rendered card height", async ({ page }) => {
  // `estimateHeightPx` mirrors card anatomy (padding, header, snippet, body line
  // height, action row) in TS constants. That duplication across the JS/CSS
  // boundary is deliberate — the estimate must not read measured heights, or the
  // density→height→collision→density cycle reopens — but nothing else would
  // DETECT it drifting. Retune a spacing token, add a header row, or change the
  // body font and the only symptom is cards drifting off anchor: the exact bug
  // this feature exists to fix, silently reappearing. This is the tripwire.
  const { idTop } = await seedTwoDistantComments();
  await openWideWithMargins(page);

  const bubble = page.locator(`[data-testid='margin-bubble-${idTop}']`);
  await expect(bubble).toBeVisible({ timeout: 5_000 });
  await expect(marginCard(page, idTop)).toHaveAttribute("data-density", "full", { timeout: 5_000 });

  const measured = await bubble.evaluate((el) => el.getBoundingClientRect().height);
  const columnWidth = await page
    .locator("[data-testid='margin-column-right']")
    .evaluate((el) => el.clientWidth);

  // Same model the component builds for this annotation: "short bottom note" /
  // "short top note" content, snippet present (textSnapshot was passed), no
  // suggestion, no replies, actions shown (pending comment).
  const estimate = estimateHeightPx(
    {
      contentLength: "short top note".length,
      hasSnippet: true,
      hasSuggestion: false,
      replyCount: 0,
      hasActions: true,
    },
    "full",
    columnWidth,
  );

  // Bound the RELATIVE error rather than pinning a number: the estimate is a
  // heuristic and font metrics vary by platform. A 35% band still catches a
  // structural change — a whole extra or missing row is ~15-30% of a short card.
  const error = Math.abs(estimate - measured) / measured;
  expect(
    error,
    `estimateHeightPx drifted from the real card: estimate ${estimate}px vs measured ${measured}px ` +
      `at column ${columnWidth}px. Card anatomy changed — retune the constants in marginPressure.ts.`,
  ).toBeLessThan(0.35);
});

test("pressure: the height estimate tracks a wrapped multi-line body", async ({ page }) => {
  // The existing calibration test above only ever exercises the single-line
  // floor (`Math.max(1, ...)` in `estimateHeightPx`) because every other
  // fixture's comment body is short enough to fit on one line at every C-1
  // column width. `BODY_CHAR_PX` — the glyph-advance estimate that drives
  // `bodyLines` — is the single most load-bearing/fragile constant in the
  // module (it scales with content length, unlike the fixed per-row terms)
  // and had zero calibration coverage. This seeds a body long enough to wrap
  // several lines and checks the same relative-error band.
  const { idTop } = await seedLongAndDistantComment();
  await openWideWithMargins(page);

  const bubble = page.locator(`[data-testid='margin-bubble-${idTop}']`);
  await expect(bubble).toBeVisible({ timeout: 5_000 });
  await expect(marginCard(page, idTop)).toHaveAttribute("data-density", "full", { timeout: 5_000 });

  const measured = await bubble.evaluate((el) => el.getBoundingClientRect().height);
  const columnWidth = await page
    .locator("[data-testid='margin-column-right']")
    .evaluate((el) => el.clientWidth);

  const estimate = estimateHeightPx(
    {
      contentLength: LONG_COMMENT_TEXT.length,
      hasSnippet: true,
      hasSuggestion: false,
      replyCount: 0,
      hasActions: true,
    },
    "full",
    columnWidth,
  );

  const error = Math.abs(estimate - measured) / measured;
  expect(
    error,
    `estimateHeightPx drifted from the real wrapped card: estimate ${estimate}px vs measured ` +
      `${measured}px at column ${columnWidth}px. BODY_CHAR_PX or BODY_LINE_PX in marginPressure.ts ` +
      "likely needs retuning.",
  ).toBeLessThan(0.35);
});

test("pressure: the height estimate tracks a compact-density card", async ({ page }) => {
  // The existing calibration coverage only ever measured `full` density —
  // `compact`'s own estimate (one clamped body line + optional action row,
  // a DIFFERENT code path than `full`'s wrap-based estimate) had zero
  // calibration coverage. Reuses the crowded-pair fixture, whose inactive
  // card (`cardB`) minimizes to `compact` once the active card is focused.
  const { idB, cardA, cardB } = await crowdedPair(page);
  await cardA.click();
  await expect(cardB).toHaveAttribute("data-density", "compact", { timeout: 5_000 });

  const bubble = page.locator(`[data-testid='margin-bubble-${idB}']`);
  const measured = await bubble.evaluate((el) => el.getBoundingClientRect().height);
  const columnWidth = await page
    .locator("[data-testid='margin-column-right']")
    .evaluate((el) => el.clientWidth);

  // Matches idB's model from `seedTwoComments`: snippet present, no
  // suggestion, no replies, actions shown (pending comment) — content length
  // is irrelevant to the compact estimate (clamped to one line regardless).
  const estimate = estimateHeightPx(
    {
      contentLength: 0,
      hasSnippet: true,
      hasSuggestion: false,
      replyCount: 0,
      hasActions: true,
    },
    "compact",
    columnWidth,
  );

  const error = Math.abs(estimate - measured) / measured;
  expect(
    error,
    `estimateHeightPx drifted from the real compact card: estimate ${estimate}px vs measured ` +
      `${measured}px at column ${columnWidth}px. The compact branch in marginPressure.ts likely ` +
      "needs retuning.",
  ).toBeLessThan(0.35);
});

test("elastic width: a wide viewport with rails closed grows the margin track past its base", async ({
  page,
}) => {
  await seedTwoComments();
  await openWideWithMargins(page, 1600);
  await expect(page.locator("[data-testid='margin-column-right']")).toHaveCount(1);

  /** Resolved grid track widths, in template order [gutter, L, content, R, gutter]. */
  const tracks = async (): Promise<number[]> =>
    page.evaluate(() => {
      const stage = document.querySelector("[data-testid='editor-stage']") as HTMLElement;
      return getComputedStyle(stage)
        .gridTemplateColumns.split(/\s+/)
        .map((v) => Number.parseFloat(v));
    });

  // The right side carries the comments, so its track is the elastic one. Base
  // reserve is 272px (240 column + 8 inset + 24 gap); the ceiling is 432.
  await expect
    .poll(async () => (await tracks())[3], {
      timeout: 8_000,
      message: "right margin track should claim surplus gutter at a wide viewport",
    })
    .toBeGreaterThan(272);

  const grown = await tracks();
  expect(grown[3]).toBeLessThanOrEqual(432);
  // Content must NOT have been squeezed to pay for it — that is the exact
  // failure a plain `minmax(base, max)` produces (measured: 556px → 236px).
  // With both rails closed at 1600px there is genuine surplus, so the content
  // track keeps its full reading measure.
  expect(grown[2]).toBeGreaterThan(400);

  // The bubble inherits the elastic width via `calc(100% - inset - gap)`.
  const bubbleWidth = await page
    .locator("[data-testid^='margin-bubble-']")
    .first()
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(bubbleWidth).toBeGreaterThan(240);

  // Re-opening a rail takes the surplus back, so the track returns toward base.
  // The LEFT rail (outline): the pinned right rail would hide both margins
  // outright (`hideMarginWithRightPanel`, on by default), and then this would
  // pass by proving the track went to 0 rather than that it shrank.
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect
    .poll(async () => (await tracks())[3], {
      timeout: 8_000,
      message: "opening a rail should shrink the margin track back toward its base",
    })
    .toBeLessThan(grown[3]);
  expect((await tracks())[3]).toBeGreaterThanOrEqual(272);
});

test("a bubble says when a reload took its text away", async ({ page }) => {
  const filePath = path.join(tmpDir, "sample.md");
  await mcp.callTool("tandem_open", { filePath });
  await mcp.callTool("tandem_comment", {
    from: TITLE_FROM,
    to: TITLE_TO,
    text: "About the title",
    textSnapshot: TITLE_TEXT,
  });
  await page.goto("/");
  await expect(page.locator(".tiptap")).toContainText(TITLE_TEXT, { timeout: 10_000 });
  await setMarginView(page, true);
  const bubble = page.locator(
    "[data-testid='margin-column-right'] [data-testid^='margin-bubble-']",
  );
  await expect(bubble).toHaveCount(1);
  await expect(bubble.getByTestId(/^anchor-gone-/)).toHaveCount(0);
  const line = page.locator("[data-testid='margin-leaders-right'] [data-annotation-id]");
  await expect(line).not.toHaveCount(0);

  const text = fs.readFileSync(filePath, "utf-8");
  fs.writeFileSync(filePath, text.replace(TITLE_TEXT, "Another name"));
  await expect(page.locator(".tiptap")).toContainText("Another name", { timeout: 10_000 });
  await expect(bubble.getByTestId(/^anchor-gone-/)).toBeVisible();
  // Any line would lead to other text.
  await expect(line).toHaveCount(0);
  await bubble.hover();
  await expect(page.getByTestId("margin-leader-lit")).toHaveCount(0);

  // A dot in the narrowest band, like any other.
  await page.setViewportSize({ width: 750, height: 800 });
  await expect(bubble.locator(".is-density-stub")).toBeVisible();
  await expect(bubble.getByTestId(/^anchor-gone-/)).toHaveCount(1);
  await expect(bubble.getByTestId(/^anchor-gone-/)).toBeHidden();
});

test("the first click in the text after selecting a card moves the caret there", async ({
  page,
}) => {
  const filePath = path.join(tmpDir, "sample.md");
  fs.writeFileSync(filePath, `# ${TITLE_TEXT}\n\nFirst one here.\n\nSecond one here.\n`);
  await mcp.callTool("tandem_open", { filePath });
  const made = (await mcp.callTool("tandem_comment", {
    from: 16,
    to: 21,
    text: "About the first",
    textSnapshot: "First",
  })) as { data: { annotationId: string } };
  await openWideWithMargins(page);
  const card = marginCard(page, made.data.annotationId);
  const text = page.locator(".tiptap p");
  await expect(card).toBeVisible();
  // Down and up at once: the browser reports the new selection a frame later.
  await card.click({ position: { x: 60, y: 40 } });
  await expect(page.locator(".tiptap")).toBeFocused();
  await text.nth(1).click({ position: { x: 2, y: 10 } });
  await page.keyboard.type("Now ");
  await expect(text.nth(1)).toHaveText("Now Second one here.");
  await expect(text.nth(0)).toHaveText("First one here.");
});

test("a heading's collapse arrow can be clicked beside cards in the left margin", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: TITLE_FROM, to: TITLE_TO, text: "On the right" });
  await openWideWithMargins(page);
  await seedNoteViaPopup(page, "A note on the left");
  await expect(page.getByTestId("margin-column-left")).toBeAttached();
  const heading = page.locator(".tiptap h1").first();
  await heading.hover();
  // Not `force`: the click fails when something else is on top.
  await heading.getByTestId("heading-chevron").click({ timeout: 3_000 });
  await expect(page.locator(".tandem-heading-collapsed-hidden")).not.toHaveCount(0);
});
