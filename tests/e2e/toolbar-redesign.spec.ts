import { expect, type Page, test } from "@playwright/test";
import path from "path";
import { SELECTION_POPUP_HEIGHT_RESERVE } from "../../src/client/editor/toolbar/selection-toolbar";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openAnnotatePopup,
  selectTextStable,
  submitAnnotation,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * E2E smoke for the post-PR-#474 (ADR-027) toolbar redesign. Acts as a
 * regression net for #480 — the "Note button creates an empty annotation
 * on click" bug — and locks in toolbar control enumeration so future
 * refactors don't silently drop a button.
 *
 * Reference: `.pipeline-state/issue-484/plan.md`. Selection goes through
 * `selectTextStable()` rather than a bare `selectText()` — see that helper for
 * why a one-shot programmatic selection loses a race here.
 *
 * Negative-assertion strategy: tests that assert "no annotation was created"
 * dual-assert — `tandem_getAnnotations` is the authoritative server-side
 * snapshot (Hocuspocus latency can mask a slow-to-render card and produce
 * false-pass DOM checks); `toHaveCount(0)` with a 2s window is a UI sanity
 * layer.
 */

let mcp: McpTestClient;
let tmpDir: string;

type AnnotationRecord = { type?: string; audience?: string; content?: string };
type AnnotationsResponse = {
  data?: { annotations?: AnnotationRecord[]; privateExcluded?: number };
};

async function getAnnotationCount(): Promise<number> {
  const res = (await mcp.callTool("tandem_getAnnotations", {})) as AnnotationsResponse;
  return res?.data?.annotations?.length ?? 0;
}

/**
 * How many records this read WITHHELD as user-private (#1619/#1710).
 *
 * The counterpart to {@link getAnnotationCount}, and the reason the highlight
 * specs below assert both. Since #1619 every Claude-facing read filters on
 * `audience` as well as `type`, and a user's highlight is always stamped
 * `private` — so `tandem_getAnnotations` returns none of them and discloses the
 * count instead. Asserting only the returned length would make "the highlight
 * was never created" and "the highlight was created and correctly withheld"
 * indistinguishable, which is exactly the pair those specs exist to tell apart.
 *
 * Omitted from the response when zero, hence the `?? 0`.
 */
async function getPrivateExcluded(): Promise<number> {
  const res = (await mcp.callTool("tandem_getAnnotations", {})) as AnnotationsResponse;
  return res?.data?.privateExcluded ?? 0;
}

/** First annotation as the server sees it — used for seam-level type/audience
 * assertions (the authoritative privacy-boundary check). */
async function firstAnnotation(): Promise<AnnotationRecord | undefined> {
  const res = (await mcp.callTool("tandem_getAnnotations", {})) as AnnotationsResponse;
  return res?.data?.annotations?.[0];
}

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  // Avoid `sample/welcome.md` — its tutorial annotations would contaminate
  // the side-panel card count and break the negative assertions below.
  tmpDir = createFixtureDir("sample.md");
});

test.afterEach(async () => {
  // Each test must leave: no annotations, no open tabs, no localStorage drift.
  // cleanupAllOpenDocuments closes every tab the server thinks is open, which
  // also drops in-memory annotations for those docs. The temp fixture dir is
  // unique per test, so disk state is isolated.
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("toolbar renders all expected controls", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await expect(page.locator("[data-testid='toolbar-highlight-btn']")).toBeVisible();
  await expect(page.locator("[data-testid='titlebar-brand-menu']")).toBeVisible();
  // Authorship is no longer a standalone toggle — it lives inside the
  // Decorations split button in the formatting bar (eye = mute, caret = rows).
  await expect(page.locator("[data-testid='decorations-menu']")).toBeVisible();
});

test("highlight quick-action is disabled with no selection", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  // No selection → highlight button (the only selection-gated static control) is disabled.
  await expect(page.locator("[data-testid='toolbar-highlight-btn']")).toBeDisabled();
});

test("selection lights up annotation entry-points", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  await expect(page.locator("[data-testid='toolbar-highlight-btn']")).toBeEnabled({
    timeout: 3_000,
  });
  // Wave M: selection opens the action surface; Annotate reveals the textarea.
  await openAnnotatePopup(page);
  await expect(page.locator("[data-testid='popup-note-submit']")).toBeVisible();
});

test("floating selection toolbar stays within a short viewport", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.setViewportSize({ width: 1024, height: 360 });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Wait for the toolbar to mount before measuring its position — on a short
  // viewport the toolbar can lag the selection event by a frame or two under CI.
  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  // Confirm interactive state before reading boundingBox(). The Annotate
  // button lives on the action surface that mounts on selection (Wave M).
  await expect(page.locator("[data-testid='popup-annotate-btn']")).toBeVisible({
    timeout: 5_000,
  });

  const box = await toolbar.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(48);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height);
});

/**
 * #1385 regression net for SELECTION_POPUP_HEIGHT_RESERVE.
 *
 * That constant is the ONLY way height reaches the placement math — the live
 * measurement path feeds `rect.width` alone. So it is a numeric contract
 * between `selection-toolbar.ts` and a card whose real height is entirely CSS,
 * and until this test nothing tied the two together. #1385 broke it silently by
 * adding an eyebrow row and a divider: the composer grew past the reserve, and
 * because `below` is top-anchored, `fitsBelow` kept admitting a placement whose
 * bottom is off-screen. Nothing failed; the submit buttons just left the
 * viewport.
 *
 * Asserting the HEIGHT rather than viewport slack is deliberate. On the
 * neither-fits branch the pin is `viewportHeight - RESERVE - EDGE_GAP`, so
 * overflow reduces to `realHeight > RESERVE + EDGE_GAP` — independent of
 * viewport size, which makes this a stable bound instead of a geometry puzzle.
 * It also covers the `above` half, where an under-estimate overruns MIN_TOP
 * into the fixed chrome rather than clipping.
 *
 * Seeded `spacious` because only `--tandem-space-*` is density-scoped, so
 * spacious is the binding case. The assertion discriminates at cozy too, but
 * seeding keeps it honest about which case it guards.
 */
for (const theme of ["light", "console"]) {
  test(`the annotate composer never exceeds its placement reserve (${theme})`, async ({ page }) => {
    await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

    await page.addInitScript(
      ([key, density, theme]) => {
        localStorage.setItem("tandem:console-unlocked", "1");
        const raw = window.localStorage.getItem(key);
        const parsed = raw ? JSON.parse(raw) : {};
        window.localStorage.setItem(key, JSON.stringify({ ...parsed, density, theme }));
      },
      [TANDEM_SETTINGS_KEY, "spacious", theme] as const,
    );

    await page.goto("/");
    const editor = page.locator(".tiptap");
    await expect(editor).toBeVisible({ timeout: 10_000 });
    await expect(editor.locator("p").first()).toContainText("first paragraph", {
      timeout: 10_000,
    });
    await expect(page.locator("html")).toHaveAttribute("data-density", "spacious", {
      timeout: 5_000,
    });

    await editor.click();
    await selectTextStable(editor.locator("p").first());
    await openAnnotatePopup(page);

    // Overfill so `field-sizing: content` pins the textarea at its max-height —
    // the worst case the reserve has to cover. Fewer lines would measure a card
    // that has not finished growing and pass against a too-small reserve.
    const input = page.locator("[data-testid='popup-annotation-input']");
    await input.fill(Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n"));
    await expect(page.locator("[data-testid='popup-comment-submit']")).toBeVisible();

    const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
    const composerBox = await toolbar.boundingBox();
    expect(composerBox).not.toBeNull();
    expect(composerBox!.height).toBeLessThanOrEqual(SELECTION_POPUP_HEIGHT_RESERVE);
  });
}

/**
 * A sibling panel scrolling must not dismiss the selection popup; the editor
 * scrolling still must.
 *
 * The scroll-dismiss guard used to fire on ANY scroll outside the popup. The
 * chat panel smooth-scrolls its message list (and until #2331, through
 * `scrollIntoView`, the right rail) whenever a message lands or its pickup row
 * changes, so an AI reply
 * arriving while text was selected unmounted the popup and left the selection
 * painted with nothing attached — and nothing re-arms the popup until the
 * selection changes. That was the intermittent `openAnnotatePopup` timeout in
 * "the annotate composer never exceeds its placement reserve": earlier specs
 * leave unanswered chat messages behind, and the panel was still scrolling when
 * the dwell mounted the popup (measured: mounted, then unmounted 4ms later by a
 * scroll on `.rail-full-right`; the list's own scroll is the same sibling case).
 *
 * Synthetic events, like the a8-fidelity draft test: the guard is a
 * capture-phase listener on `document`, so a non-bubbling dispatch reaches it
 * exactly as a real inner scroll does, without depending on the panel having
 * enough content to overflow.
 */
test("a chat-panel scroll keeps the selection popup; an editor scroll dismisses it", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  await editor.click();
  await selectTextStable(editor.locator("p").first());
  const annotateBtn = page.locator("[data-testid='popup-annotate-btn']");
  await expect(annotateBtn).toBeVisible({ timeout: 3_000 });

  // Wait out the entrance before dispatching. Every new `selectionPosition`
  // (the width clamp can move `left` while the popup unrolls) re-runs the
  // listener's effect, which disarms the guard for one frame — a dispatch in
  // that frame is ignored by the old code too, and this half would pass
  // without testing anything. A box unchanged across two frames means the
  // position has settled and the guard is armed.
  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect
    .poll(
      () =>
        toolbar.evaluate(async (el) => {
          const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
          const a = el.getBoundingClientRect();
          await frame();
          await frame();
          const b = el.getBoundingClientRect();
          return a.left === b.left && a.top === b.top && a.width === b.width;
        }),
      { timeout: 5_000 },
    )
    .toBe(true);

  await page.locator("[data-testid='chat-panel']").evaluate((el) => {
    el.dispatchEvent(new Event("scroll"));
  });
  // Not a bare isVisible(): the dismiss is synchronous, but let a frame pass so
  // a regression has the chance to unmount before this reads.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await expect(annotateBtn, "a chat-panel scroll dismissed the selection popup").toBeVisible();

  // The other half: scrolling the editor's real scroller — an ancestor of
  // `.tiptap`, not `.tiptap` itself — moves the selection out from under a
  // fixed-position popup, so that one must still dismiss.
  await page.locator("[data-testid='editor-scroll-container']").evaluate((el) => {
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(annotateBtn).toHaveCount(0, { timeout: 3_000 });
});

test("floating selection toolbar exposes first-pass formatting actions", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  await editor.click();
  await selectTextStable(editor.locator("p").first());

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  // 1.11: the popup is now the FULL format set (mirrors the formatting bar) over
  // the annotate pill. The format pill reuses FormattingToolbar (variant=popup),
  // so Strike/Code/Link — previously removed from the popup — are now present.
  // Undo/Redo are intentionally omitted in popup mode (they stay on the bar).
  await expect(toolbar.getByRole("button", { name: "Bold", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Italic", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Strikethrough", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Link" })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Bullet list" })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: /Highlight / })).toHaveCount(4);
  await expect(toolbar.getByRole("button", { name: "Undo" })).toHaveCount(0);
  // The Decorations control is mirrored into the popup so it stays reachable
  // when the formatting bar is hidden (one component, two mount points).
  await expect(toolbar.locator("[data-testid='decorations-menu']")).toBeVisible();
  // Annotate mode swaps the pills for the note popover.
  await openAnnotatePopup(page);
  // The composer commits through ONE button whose accessible name follows the
  // audience toggle, not through two buttons named after the two audiences.
  //
  // #438 still applies to the outbound name: it must name the active model
  // ("Send to Claude", "Send to GPT", "Send to Assistant" when none is
  // configured), so match the agent-agnostic shape rather than a brand. The
  // composer opens on the outbound audience, so that is the resting name.
  // WCAG 2.5.3: the name must START with the visible label "Add". Anchoring on
  // /^Add/ is the half of this regex that guards the Label-in-Name fix; the
  // rest keeps #438's agent-agnostic shape.
  const commit = toolbar.getByRole("button", { name: /^Add — send to .+ \(Ctrl\+Enter\)$/ });
  await expect(commit).toBeVisible();

  // Flipping the toggle must re-label the commit button. This is the assertion
  // that would catch the real regression here — a toggle wired to the submit
  // handler but not to the accessible name leaves a screen-reader user being
  // told they are sending to the agent while the click files a private note.
  await expect(toolbar.getByRole("group", { name: "Annotation audience" })).toBeVisible();
  await page.locator("[data-testid='popup-note-submit']").click();
  await expect(
    toolbar.getByRole("button", { name: "Add private note (Ctrl+Enter)" }),
  ).toBeVisible();
  await expect(commit).toHaveCount(0);
});

// The commit button is colour-coded by destination, in the same two authorship
// families as the toggle's markers. Asserting "the colour changed" alone would
// pass on any two arbitrary colours, so this pins each state to the specific
// token it is supposed to be wearing.
//
// Both sides of the comparison are read as a COMPUTED `background-color`: the
// probe carries `var(--tandem-author-claude-bg)` and the button carries it via
// a class, so the two strings go through the same used-value serialization.
// Comparing the button's computed colour against the *custom property's* value
// would not work — `getPropertyValue('--tandem-author-claude-bg')` returns the
// unresolved `color-mix(...)` text, not a colour. (token-contrast.spec.ts hits
// the neighbouring version of this trap and documents it at length: Chromium
// serialises `oklch()` as `color(srgb …)`, and reading those 0-1 floats as
// 0-255 silently reports near-black for everything.)
test("the commit button wears the destination's authorship colour", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  await openAnnotatePopup(page);

  /** Computed colour of a token, serialized the way the button's own will be. */
  const token = (name: string) =>
    page.evaluate((n) => {
      const probe = document.createElement("div");
      probe.style.backgroundColor = `var(${n})`;
      document.body.appendChild(probe);
      const value = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return value;
    }, name);

  const commit = page.locator("[data-testid='popup-annotation-submit']");
  /** Poll rather than read once — the 120ms tween would otherwise be raced. */
  const settlesTo = async (prop: "backgroundColor" | "borderTopColor", expected: string) =>
    expect
      .poll(async () => commit.evaluate((el, p) => getComputedStyle(el)[p], prop), {
        timeout: 3_000,
      })
      .toBe(expected);

  const claudeBg = await token("--tandem-author-claude-bg");
  const claudeLine = await token("--tandem-author-claude");
  const userBg = await token("--tandem-author-user-bg");
  const userLine = await token("--tandem-author-user");

  // Guards the degenerate pass: if both families resolved to the same colour
  // (a botched token edit, or forced-colors, where both DO collapse to Canvas)
  // every assertion below would hold while the button conveyed nothing.
  expect(claudeBg).not.toBe(userBg);
  expect(claudeLine).not.toBe(userLine);

  // The composer opens outbound — defaultAnnotationIntent(null) === "comment".
  await settlesTo("backgroundColor", claudeBg);
  await settlesTo("borderTopColor", claudeLine);

  await page.locator("[data-testid='popup-note-submit']").click();
  await expect(page.locator("[data-testid='popup-note-submit']")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await settlesTo("backgroundColor", userBg);
  await settlesTo("borderTopColor", userLine);
});

// The regression this pins is invisible: nothing throws, nothing looks wrong,
// and the draft is simply gone one scroll later. Clicking an audience segment
// must NOT move DOM focus off the textarea, because five separate guards in
// Toolbar.svelte key on `document.activeElement === textareaEl` — including
// the scroll-dismiss guard, whose dismissPopup() sets `annotationText = ""`.
// Every sibling control in the popup carries `onmousedown` preventDefault for
// this reason; the segments were added without it.
test("choosing an audience keeps focus in the composer and keeps Ctrl+Enter live", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  await openAnnotatePopup(page);

  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("draft that must survive");

  // A real pointer press — `.click()` dispatches the trusted mousedown whose
  // default action is what moves focus. `.dispatchEvent` would not.
  await page.locator("[data-testid='popup-note-submit']").click();
  await expect(page.locator("[data-testid='popup-note-submit']")).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // 1. Focus never left the textarea.
  await expect(input).toBeFocused();

  // 2. So the scroll-dismiss guard still holds and the draft survives. Without
  //    the mousedown fix this scroll destroys it.
  await page.mouse.wheel(0, 400);
  await expect(input).toHaveValue("draft that must survive");

  // 3. And Ctrl+Enter — which the commit button's aria-label advertises —
  //    still submits, to the audience the toggle now names.
  await input.press("ControlOrMeta+Enter");
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  await expect(page.locator("[data-testid^='annotation-card-']").first()).toContainText(
    "draft that must survive",
  );
});

// Split into two single-selection tests: re-selecting the same range within one
// test (collapse → re-select) races the popup's coordsAtPos retry path on a slow
// CI runner (see Toolbar.svelte's MAX_AFFORDANCE_RETRIES note). Every reliable
// test in this file opens the popup with exactly one selection episode.
test("selection popup bar-toggle reads as Hide while the formatting bar is shown", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await expect(page.locator("[data-testid='formatting-bar']")).toBeVisible({ timeout: 10_000 });

  await editor.click();
  await selectTextStable(editor.locator("p").first());
  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  // A8 (#798): the bar-toggle is always present and toggles both ways (the
  // both-ways replacement for the old show-only affordance — Toolbar.svelte
  // comment at the testid). While the bar is already shown it must read as
  // "Hide" — a redundant *show* affordance would be the bug.
  const barToggle = toolbar.locator("[data-testid='popup-show-formatbar-btn']");
  await expect(barToggle).toBeVisible();
  await expect(barToggle).toHaveAttribute("aria-label", "Hide formatting bar");
});

test("hidden formatting bar can be restored from the selection popup", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  const bar = page.locator("[data-testid='formatting-bar']");
  await expect(bar).toBeVisible({ timeout: 10_000 });

  // Hide the persistent bar first (no selection needed), so the popup opens via a
  // single fresh selection rather than a fragile re-selection.
  await page.locator("[data-testid='formatbar-hide-btn']").click();
  await expect(bar).toBeHidden({ timeout: 3_000 });

  await editor.click();
  await selectTextStable(editor.locator("p").first());
  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  const restore = toolbar.locator("[data-testid='popup-show-formatbar-btn']");
  await expect(restore).toBeVisible({ timeout: 3_000 });

  // Clicking it brings the persistent bar back.
  await restore.click();
  await expect(bar).toBeVisible({ timeout: 3_000 });
});

test("floating selection toolbar dismisses with Escape", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  await editor.click();
  await selectTextStable(editor.locator("p").first());

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  await page.keyboard.press("Escape");
  await expect(toolbar).toBeHidden({ timeout: 3_000 });
});

// Until the composer has the caret, a key replaces the selected document text.
// Late frames stand in for a busy machine, where that gap was long enough to hit.
// Callbacks still run in order and together, as a real late frame runs them.
async function makeFramesLate(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    window.requestAnimationFrame = (cb) => {
      if (queue.size === 0) {
        setTimeout(() => {
          const due = queue;
          queue = new Map();
          for (const run of due.values()) run(performance.now());
        }, 300);
      }
      queue.set(nextId, cb);
      return nextId++;
    };
    window.cancelAnimationFrame = (id) => {
      queue.delete(id);
    };
  });
}

for (const route of ["the Annotate button", "the shortcut", "Bold and the shortcut"] as const) {
  test(`typing right after ${route} goes to the composer, not over the selection`, async ({
    page,
  }) => {
    await makeFramesLate(page);
    await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
    await page.goto("/");
    const editor = page.locator(".tiptap");
    const paragraph = editor.locator("p").first();
    await expect(paragraph).toContainText("first paragraph", { timeout: 10_000 });
    const before = await paragraph.textContent();
    await editor.click();
    await selectTextStable(paragraph);
    const annotate = page.getByTestId("popup-annotate-btn");
    await expect(annotate).toBeVisible({ timeout: 5_000 });

    if (route === "the Annotate button") {
      await annotate.click();
    } else {
      // Bold run from the popup by keyboard leaves Tiptap's own deferred focus
      // pending, which must not take the caret back from the composer.
      if (route === "Bold and the shortcut") {
        await page
          .getByRole("toolbar", { name: "Selection tools" })
          .getByRole("button", { name: /^Bold/ })
          .press("Enter");
      }
      await page.keyboard.press("ControlOrMeta+Alt+m");
    }
    // Slow enough to still be typing when the late frame lands.
    await page.keyboard.type("quick thought", { delay: 50 });

    await expect(page.getByTestId("popup-annotation-input")).toHaveValue("quick thought");
    await expect(paragraph).toHaveText(before ?? "");
  });
}

test("Comment flow creates a comment annotation", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Wave M: selection shows the action surface; click Annotate for the textarea.
  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("test comment");
  await submitAnnotation(page, "comment");

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  await expect(page.locator("[data-testid^='annotation-card-']").first()).toContainText(
    "test comment",
  );
});

test("Note flow creates a note annotation", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Wave M: selection shows the action surface; click Annotate for the textarea.
  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("test note");
  await submitAnnotation(page, "note");

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  await expect(page.locator("[data-testid^='annotation-card-']").first()).toContainText(
    "test note",
  );
});

test("#480 regression — popup appears on selection without creating an annotation", async ({
  page,
}) => {
  // AR3 redesign: the unified popup appears immediately on text selection.
  // No annotation should be created just by selecting text — the user must
  // explicitly press the commit button (or Ctrl/Alt+Enter). This replaces the old
  // invariant (click Note → input appears, no annotation yet) with the new one
  // (select text → popup appears, no annotation yet).
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Popup action surface appears — but no annotation is created just by
  // selecting text. (Wave M: textarea lives behind the Annotate button, but
  // the #480 contract is about the action surface itself appearing.)
  await expect(page.locator("[data-testid='popup-annotate-btn']")).toBeVisible({
    timeout: 3_000,
  });

  // No annotation yet — under AR3's unified popup, selecting text shows the
  // popup but never auto-creates an annotation (the original #480 contract still holds)
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 2_000,
  });
  expect(await getAnnotationCount()).toBe(0);
});

test("Comment submit is disabled when textarea is empty (no annotation created)", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Popup appears — the commit button should be disabled when textarea is empty.
  // The audience segments are NOT the guard: they are a toggle and stay live on
  // an empty draft, so the empty-guard assertion has to name the commit button.
  await openAnnotatePopup(page);
  await expect(page.locator("[data-testid='popup-annotation-submit']")).toBeDisabled({
    timeout: 2_000,
  });

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 2_000,
  });
  expect(await getAnnotationCount()).toBe(0);
});

test("plain Enter in popup textarea inserts a newline and creates no annotation", async ({
  page,
}) => {
  // 1.11 keybinding override: plain Enter is a newline (no submit). Both
  // submits are modifier-gated, so a reflexive Enter can never persist anything.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("line one");
  await input.press("Enter");

  // No annotation — plain Enter does not submit.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 2_000,
  });
  expect(await getAnnotationCount()).toBe(0);
  // And the textarea gained a newline.
  expect(await input.inputValue()).toContain("\n");
});

test("Ctrl+Enter submits as Comment (outbound to Claude)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("ctrl enter comment");
  await input.press("ControlOrMeta+Enter");

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  await expect(page.locator("[data-testid^='annotation-card-']").first()).toContainText(
    "ctrl enter comment",
  );
  // Seam-level assertion: Claude sees it (comments are outbound). The comment,
  // not the note, is what crosses to Claude's MCP read.
  expect(await getAnnotationCount()).toBe(1);
  const created = await firstAnnotation();
  expect(created?.type).toBe("comment");
});

test("Alt+Enter submits as Note — visible to the user, invisible to Claude", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("alt enter note");
  await input.press("Alt+Enter");

  // The note IS created and shows in the user's own side panel…
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  await expect(page.locator("[data-testid^='annotation-card-']").first()).toContainText(
    "alt enter note",
  );
  // …but ADR-027: a private note is stripped from `tandem_getAnnotations`, so
  // Claude never sees it. This is the privacy boundary — the note never crosses.
  expect(await getAnnotationCount()).toBe(0);
});

test("empty Alt+Enter / Ctrl+Enter create nothing (guard on both submit paths)", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.press("Alt+Enter");
  await input.press("ControlOrMeta+Enter");

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 2_000,
  });
  expect(await getAnnotationCount()).toBe(0);
  // The single commit button is disabled when empty — and the audience toggle
  // is deliberately NOT, so assert that too rather than leaving it unpinned.
  // A toggle that disabled itself on an empty draft would make the private
  // path unreachable until after typing, which is the regression this guards.
  await expect(page.locator("[data-testid='popup-annotation-submit']")).toBeDisabled();
  await expect(page.locator("[data-testid='popup-note-submit']")).toBeEnabled();
  await expect(page.locator("[data-testid='popup-comment-submit']")).toBeEnabled();
});

test("formatting from the popup survives the click, then Annotate produces a correct comment", async ({
  page,
}) => {
  // crdt plan-review (MED): a format button in the popup must NOT collapse the
  // selection / dismiss the popup. And a structural command (heading) shifts
  // flat offsets by its prefix — the annotation created afterward must still
  // resolve. (The format pill and the textarea are separate modes, so the real
  // sequence is format-FIRST, then Annotate — not format-during-annotate.)
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });

  // Apply Heading 2 via the popup's format pill (open the H dropdown, pick H2).
  // A8 (#798): the trigger shows a serif "H" glyph but carries aria-label
  // "Heading" (the readout glyph is a poor screen-reader name), so match the
  // accessible name, not the glyph. The heading items are role="menuitemradio"
  // (single-select level picker with aria-checked) since the #ecf9252 a11y pass.
  await toolbar.getByRole("button", { name: "Heading", exact: true }).click();
  await toolbar.getByRole("menuitemradio", { name: "Heading 2" }).click();
  // The heading applied to the selected paragraph, and the popup did NOT
  // dismiss (selection survived the format click). Scope to the selected text —
  // the fixture already contains other h2 headings.
  await expect(editor.locator("h2", { hasText: "first paragraph" })).toBeVisible({
    timeout: 3_000,
  });
  await expect(page.locator("[data-testid='popup-annotate-btn']")).toBeVisible({ timeout: 3_000 });

  // Now annotate the (heading-prefix-shifted) selection and send to Claude.
  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("after heading");
  await input.press("ControlOrMeta+Enter");

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  expect(await getAnnotationCount()).toBe(1);
});

test("popup textarea and submit buttons are visible after Annotate click", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  // Wave M: textarea + submit buttons live behind the Annotate button.
  await openAnnotatePopup(page);
  await expect(page.locator("[data-testid='popup-note-submit']")).toBeVisible();
  await expect(page.locator("[data-testid='popup-comment-submit']")).toBeVisible();
});

test("Highlight quick-action creates a highlight annotation", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const selectionToolbar = page.getByRole("toolbar", { name: "Selection tools" });
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  await expect(selectionToolbar).toBeVisible({ timeout: 5_000 });

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 10_000 });
  const highlightBtn = page.locator("[data-testid='toolbar-highlight-btn']");
  await expect(highlightBtn).toBeEnabled({ timeout: 3_000 });
  await highlightBtn.click();

  // Highlights have no input flow; one annotation should appear.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
});

test("Escape dismisses the popup without creating an annotation", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 10_000 });

  // Type in the popup textarea, then Escape
  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("draft");
  await input.press("Escape");

  // Popup should dismiss
  await expect(toolbar).toBeHidden({ timeout: 5_000 });

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 2_000,
  });
  expect(await getAnnotationCount()).toBe(0);
});

test("Shift+Enter inserts a newline in the textarea without submitting", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  await openAnnotatePopup(page);
  const input = page.locator("[data-testid='popup-annotation-input']");
  await input.fill("line one");
  await input.press("Shift+Enter");

  // Shift+Enter inserts a newline — no annotation should be created
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 2_000,
  });
  expect(await getAnnotationCount()).toBe(0);

  // And the textarea value should contain a newline
  const value = await input.inputValue();
  expect(value).toContain("\n");
});

test("suppressSelectionToolbar hides the popup when the find bar is open", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Wave M: the popup's action surface is what mounts on selection.
  const popup = page.locator("[data-testid='popup-annotate-btn']");
  await expect(popup).toBeVisible({ timeout: 3_000 });

  // Open the find bar — App.svelte sets suppressSelectionToolbar when findBarOpen
  await page.keyboard.press("Control+f");
  await expect(page.locator("[data-testid='find-replace-bar']")).toBeVisible({ timeout: 3_000 });
  await expect(popup).toBeHidden({ timeout: 2_000 });
});

test("popup highlight button creates a highlight annotation", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  // Wave M: highlight swatches live in the action surface (not annotate mode),
  // so we just need the popup to be mounted. The Annotate button is the
  // visibility sentinel for the action surface.
  await expect(page.locator("[data-testid='popup-annotate-btn']")).toBeVisible({
    timeout: 3_000,
  });

  // Click the yellow highlight swatch inside the popup (distinct from FormattingBar path)
  await page.locator("[data-testid='popup-highlight-yellow']").click();

  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  // Seam-level assertion, and since #1619/#1710 it is the PRIVACY one. A user's
  // highlight is stamped `audience: "private"`, so `tandem_getAnnotations`
  // returns nothing and discloses the count instead. Both halves are needed:
  // the zero alone would also pass if the swatch had created nothing at all.
  expect(await getAnnotationCount()).toBe(0);
  expect(await getPrivateExcluded()).toBe(1);
});

test("highlight same range twice removes highlight (toggle off)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await editor.click();
  await selectTextStable(editor.locator("p").first());

  const highlightBtn = page.locator("[data-testid='toolbar-highlight-btn']");
  await expect(highlightBtn).toBeEnabled({ timeout: 3_000 });
  await highlightBtn.click();

  // One annotation after first click — in the user's rail, withheld from
  // Claude's read (#1619/#1710; see `getPrivateExcluded`).
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });
  expect(await getPrivateExcluded()).toBe(1);

  // Re-select the same text and click highlight again — should toggle off.
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  await expect(highlightBtn).toBeEnabled({ timeout: 3_000 });
  await highlightBtn.click();

  // Toggle off: zero annotations. The withheld count goes back to zero too,
  // which is what distinguishes a real removal from a highlight that merely
  // stopped being returned.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(0, {
    timeout: 10_000,
  });
  expect(await getAnnotationCount()).toBe(0);
  expect(await getPrivateExcluded()).toBe(0);
});

// "highlight same range with different color replaces the highlight (recolor)" is NOT
// tested via E2E. The color-picker open flow requires clicking the toggle button, which
// causes ProseMirror to clear the text selection before the swatch panel renders —
// making `toolbar-highlight-color-blue` unreachable in headless CI regardless of
// `e.preventDefault()` on the toggle's mousedown handler.
//
// The recolor logic is fully covered by the unit test in
// `tests/client/highlight-toggle.test.ts`:
//   "same range + different color — recolors, returns 'recolored', exactly 1 annotation with new color"
// (in place, same key, since #2553), and the recolor and toggle-off racing a server write by
// `tests/server/highlight-toggle-lost-delete.test.ts`. The eraser has no E2E either; its unit
// coverage is the `clearHighlight` block of `tests/client/highlight-toggle.test.ts`.

test("highlights on different ranges produce two separate annotations", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  // Highlight first paragraph.
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  const highlightBtn = page.locator("[data-testid='toolbar-highlight-btn']");
  await expect(highlightBtn).toBeEnabled({ timeout: 3_000 });
  await highlightBtn.click();
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });

  // Highlight a different paragraph (section one content).
  const secondPara = editor.locator("p").nth(1);
  await secondPara.click();
  await selectTextStable(secondPara);
  await expect(highlightBtn).toBeEnabled({ timeout: 3_000 });
  await highlightBtn.click();

  // Two separate annotations, both withheld from Claude's read (#1619/#1710).
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(2, {
    timeout: 10_000,
  });
  expect(await getAnnotationCount()).toBe(0);
  expect(await getPrivateExcluded()).toBe(2);
});

// These tests verify keyboard behaviour for the floating selection popup
// (role="toolbar" aria-label="Selection tools"). 1.11: the popup is now the
// full format set (FormattingToolbar variant="popup") over the annotate pill,
// not the old 2-button mini-toolbar — so these assert surface-agnostic
// navigation (Tab stays within the toolbar; Escape closes + returns focus)
// rather than the retired Bold/Italic-specific contract. APG Toolbar Pattern
// §3 classifies roving-tabindex as MAY for transient toolbars; Tab/Shift+Tab +
// Escape-to-close is compliant. (Per-button Enter/Space activation of the
// reused FormattingToolbar controls is tracked as a separate follow-up — the
// bar component is mouse-+-shortcut-operable today; Ctrl+B etc. cover the
// keyboard workflow.)

/** Open the file, select the first paragraph, and wait for the popup format pill. */
async function openAndWaitForToolbar(page: import("@playwright/test").Page) {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", { timeout: 10_000 });
  await editor.click();
  await selectTextStable(editor.locator("p").first());
  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
  await expect(toolbar.getByRole("button", { name: "Bold", exact: true })).toBeVisible({
    timeout: 3_000,
  });
  return { editor, toolbar };
}

test("selection popup keeps Tab focus within its own controls", async ({ page }) => {
  const { toolbar } = await openAndWaitForToolbar(page);

  // Start on the Bold ("B") control, Tab once — focus must land on another
  // control and stay inside the popup (it must not escape to the document).
  await toolbar.getByRole("button", { name: "Bold", exact: true }).focus();
  await page.keyboard.press("Tab");

  const inToolbar = await page.evaluate(
    () =>
      document.activeElement?.closest('[role="toolbar"][aria-label="Selection tools"]') !== null,
  );
  expect(inToolbar).toBe(true);
});

test("Escape closes the selection popup and returns focus to the editor", async ({ page }) => {
  const { editor, toolbar } = await openAndWaitForToolbar(page);

  await toolbar.getByRole("button", { name: "Bold", exact: true }).focus();
  await page.keyboard.press("Escape");

  await expect(toolbar).toBeHidden({ timeout: 3_000 });
  await expect(editor).toBeFocused({ timeout: 2_000 });
});

// #1777 item 4: `capturedRange` freezes PM positions when the popup opens and
// re-capture is suppressed while the composer has focus, so a remote (y-sync /
// MCP) insert ABOVE the selection used to leave the annotation on shifted text.
// The range is now mapped through every doc change while the popup is open.
test("a remote insert above the selection does not shift the annotation (#1777)", async ({
  page,
}) => {
  const PHRASE = "Another section with different content for tab switching tests.";

  const open = (await mcp.callTool("tandem_open", {
    filePath: path.join(tmpDir, "sample.md"),
  })) as { data: { documentId: string } };
  const docId = open.data.documentId;

  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").last()).toContainText("Another section", { timeout: 10_000 });

  await editor.click();
  await selectTextStable(editor.locator("p").last());
  await openAnnotatePopup(page);
  await page.locator("[data-testid='popup-annotation-input']").fill("still on the right passage");

  // Insert a whole paragraph ABOVE the selection, from outside the browser.
  const before = (await mcp.callTool("tandem_getTextContent", { documentId: docId })) as {
    data: { text: string };
  };
  const at = before.data.text.indexOf("This is the first paragraph");
  expect(at).toBeGreaterThan(-1);
  await mcp.callTool("tandem_edit", {
    documentId: docId,
    from: at,
    to: at,
    newText: "A remote paragraph that shifts everything below it.\n",
  });

  // Synchronise BEFORE submitting. Without this the edit may not have landed,
  // the frozen and mapped ranges are identical, and the case passes against
  // unfixed code.
  await expect(editor).toContainText("A remote paragraph that shifts everything below it.", {
    timeout: 10_000,
  });

  await submitAnnotation(page, "comment");

  const after = (await mcp.callTool("tandem_getTextContent", { documentId: docId })) as {
    data: { text: string };
  };
  const annotations = (await mcp.callTool("tandem_getAnnotations", { documentId: docId })) as {
    data: { annotations?: Array<{ range?: { from: number; to: number } }> };
  };
  const range = annotations.data.annotations?.[0]?.range;
  expect(range).toBeTruthy();
  expect(after.data.text.slice(range!.from, range!.to)).toBe(PHRASE);
});
