import { expect, test } from "@playwright/test";
import path from "path";
import { E2E_MCP_PORT } from "../../scripts/test-ports";
import { TANDEM_MODE_KEY, TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openAnnotatePopup,
  openSettingsViaBrandMenu,
  selectTextStable,
  submitAnnotation,
  switchToAnnotationsTab,
} from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  // sample2.md is here for the #1772 document-switch cases below; every other
  // test in this file only ever opens sample.md.
  tmpDir = createFixtureDir("sample.md", "sample2.md");
});

test.afterEach(async ({ page }) => {
  // Explicitly close any test-scoped EventSource before tearing down the
  // page. Playwright creates fresh pages per test by default, so in
  // practice this guards against fixture-sharing regressions and leaves
  // a clean slate if anyone ever converts this file to a shared-page
  // fixture layout. Wrapped in try/catch because the page may already
  // be closed on failure paths.
  try {
    await page.evaluate(() => {
      const w = window as unknown as {
        __tandemEventSource?: EventSource;
        __tandemEvents?: unknown[];
      };
      // Most tests in this file never open an EventSource — short-circuit
      // the teardown so we don't pay a round-trip on every test.
      if (!w.__tandemEventSource && !w.__tandemEvents) return;
      w.__tandemEventSource?.close();
      w.__tandemEventSource = undefined;
      w.__tandemEvents = undefined;
    });
  } catch {
    // Page already closed — nothing to tear down.
  }
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("settings modal opens via brand menu and exposes dwell slider", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await openSettingsViaBrandMenu(page);

  // Modal mounts with its own testid
  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).toBeVisible({ timeout: 2_000 });
  await expect(page.locator("[data-testid='settings-modal-tab-general']")).toHaveAttribute(
    "aria-current",
    "page",
  );

  await page.locator("[data-testid='settings-modal-tab-claude-code']").click();
  // Dwell slider is present and adjustable — proves the new slider and its
  // testid are wired up. The actual broadcast into CTRL_ROOM is covered by
  // the event-queue-dwell unit test; here we just verify the UI surface.
  const dwellSlider = modal.locator("[data-testid='settings-modal-dwell-time-slider']");
  await expect(dwellSlider).toBeVisible();
  await expect(dwellSlider).toHaveAttribute("type", "range");

  await page.locator("[data-testid='settings-modal-tab-editor']").click();
  // Reading-measure preset control (Phase 3.5 Stage B; replaced the % slider).
  await expect(modal.locator("[data-testid='editor-measure-comfortable']")).toBeVisible();
});

test("editor-measure presets thread through to the stage's --editor-measure CSS var", async ({
  page,
}) => {
  // Stage B headline invariant: clicking a preset changes the grid content
  // track width via the `--editor-measure` custom property on the stage. A
  // regression where the segmented control writes the setting but the stage
  // stops subscribing (or EDITOR_MEASURE_CH lookup breaks) would slip through
  // a visibility-only assertion. it-each-style equivalence-class coverage per
  // `feedback_iteach_equivalence_classes`.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  const stage = page.locator("[data-testid='editor-stage']");
  await expect(stage).toBeVisible({ timeout: 5_000 });

  const readMeasureVar = () =>
    stage.evaluate((el) => getComputedStyle(el).getPropertyValue("--editor-measure").trim());

  // Pre-assert the stage carries `--editor-measure` AT ALL before walking the
  // matrix. If a Stage C/D refactor relocates the var onto a child grid cell
  // (e.g. per-side `--editor-measure-left/-right`), this baseline check fails
  // informatively ("stage no longer carries --editor-measure") instead of the
  // matrix below silently timing out with `"" !== "calc(58 *"` × 4 = 12s wasted.
  expect(await readMeasureVar(), "stage must carry --editor-measure").not.toBe("");

  const cases: Array<{ preset: "narrow" | "comfortable" | "wide" | "full"; expected: string }> = [
    { preset: "narrow", expected: "calc(58 *" },
    { preset: "wide", expected: "calc(82 *" },
    { preset: "full", expected: "100%" },
    { preset: "comfortable", expected: "calc(68 *" },
  ];

  const modal = page.locator("[data-testid='settings-modal']");
  for (const { preset, expected } of cases) {
    await openSettingsViaBrandMenu(page);
    await expect(modal).toBeVisible({ timeout: 2_000 });
    await page.locator("[data-testid='settings-modal-tab-editor']").click();
    await modal.locator(`[data-testid='editor-measure-${preset}']`).click();
    // Dismiss the modal and gate the next iteration's reopen on the
    // modal ACTUALLY unmounting — without `toHaveCount(0)` the next
    // `openSettingsViaBrandMenu` can race the Svelte exit transition on slow CI
    // (the old node lingers a frame, the open click misses).
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0, { timeout: 2_000 });
    await expect.poll(readMeasureVar, { timeout: 3_000 }).toContain(expected);
  }
});

test("settings dialog sections and About panel reflect the redesign closeout", async ({ page }) => {
  await page.route("**/api/info", async (route) => {
    // The client bootstraps its collaboration layer from this route too: it
    // pins the REAL server's generationId as the Hocuspocus auth token, so
    // the mock must pass that through — a fixture-only body would leave the
    // app polling forever (no tabs, no editor). Only display fields are faked.
    const real = await (await route.fetch()).json();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        version: "9.9.9",
        toolCount: 31,
        mcpSdkVersion: "1.17.0",
        transport: "http",
        storagePath: "C:\\Users\\test\\AppData\\Local\\tandem\\Data\\sessions",
        tokenRotatedAt: 1_700_000_000_000,
        changelogPath: "C:\\repo\\CHANGELOG.md",
        generationId: real.generationId,
      }),
    });
  });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await openSettingsViaBrandMenu(page);
  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).toBeVisible({ timeout: 2_000 });

  for (const id of [
    "general",
    "appearance",
    "editor",
    "collaboration",
    "accessibility",
    "notifications",
    "shortcuts",
    "claude-code",
    "models",
    "network",
    "license",
    "about",
  ]) {
    await expect(page.locator(`[data-testid='settings-modal-tab-${id}']`)).toBeVisible();
  }

  await page.locator("[data-testid='settings-modal-tab-shortcuts']").click();
  await expect(modal.locator("[data-testid='settings-modal-shortcuts-list']")).toContainText(
    "Ctrl+,",
  );

  await page.locator("[data-testid='settings-modal-tab-about']").click();
  const about = modal.locator("[data-testid='settings-modal-app-info-footer']");
  await expect(about).toContainText("Tandem v9.9.9");
  await expect(about).toContainText("31 tools");
  await expect(about).toContainText("MCP SDK 1.17.0");
  await expect(about).toContainText("HTTP");
  await expect(about).toContainText("sessions");
  await expect(about).toContainText("Token rotated");
  await expect(modal.locator("[data-testid='settings-modal-view-changelog-btn']")).toBeVisible();
  // The href is upgraded in place once the hover-primed diagnostics prefetch
  // lands. Assert only what holds in BOTH states — a `body=` assertion would
  // depend on a real `runDoctor` (npm ls -g, port probes) finishing in time and
  // would flake on a loaded runner. The prefill itself is unit-tested in
  // tests/client/bug-report-url.test.ts.
  const reportBug = page.getByRole("link", { name: "Report a bug" });
  await expect(reportBug).toBeVisible();
  await expect(reportBug).toHaveAttribute("href", /\/issues\/new/);
});

test("selection toolbar toggle persists and drives toolbar visibility", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  const editor = page.locator(".tiptap");
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });

  async function selectFirstParagraph(): Promise<void> {
    await editor.click();
    await selectTextStable(editor.locator("p").first());
  }

  const toolbar = page.getByRole("toolbar", { name: "Selection tools" });

  await openSettingsViaBrandMenu(page);
  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).toBeVisible({ timeout: 2_000 });
  await page.locator("[data-testid='settings-modal-tab-editor']").click();

  const toggle = modal.locator("[data-testid='settings-modal-selection-toolbar-toggle'] input");
  if (await toggle.isChecked()) {
    await toggle.uncheck();
  }
  await expect(toggle).not.toBeChecked();
  const disabledToolbarSaved = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { selectionToolbar?: boolean }).selectionToolbar : null;
  }, TANDEM_SETTINGS_KEY);
  expect(disabledToolbarSaved).toBe(false);

  await page.keyboard.press("Escape");

  await page.reload();
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await selectFirstParagraph();
  await expect(toolbar).toHaveCount(0, { timeout: 2_000 });

  await openSettingsViaBrandMenu(page);
  const reopenedModal = page.locator("[data-testid='settings-modal']");
  await reopenedModal.locator("[data-testid='settings-modal-tab-editor']").click();
  const reopenedToggle = reopenedModal.locator(
    "[data-testid='settings-modal-selection-toolbar-toggle'] input",
  );
  if (!(await reopenedToggle.isChecked())) {
    await reopenedToggle.check();
  }
  await expect(reopenedToggle).toBeChecked();
  const enabledToolbarSaved = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { selectionToolbar?: boolean }).selectionToolbar : null;
  }, TANDEM_SETTINGS_KEY);
  expect(enabledToolbarSaved).toBe(true);

  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  await expect(editor.locator("p").first()).toContainText("first paragraph", {
    timeout: 10_000,
  });
  await selectFirstParagraph();
  await expect(toolbar).toBeVisible({ timeout: 5_000 });
});

test("Ctrl+, opens the Settings modal", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).not.toBeVisible();

  // Playwright maps "Control+," to the Comma key with Ctrl held — matches
  // the hook's `e.code === "Comma" && e.ctrlKey` gate.
  await page.keyboard.press("Control+Comma");

  await expect(modal).toBeVisible({ timeout: 2_000 });
});

test("bulk-confirm resets when a filter changes (issue #199 regression)", async ({ page }) => {
  // Need 2+ pending annotations to show the "Acknowledge All" button
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  // Two annotations within the title so both definitely target valid
  // ranges. "Test Document" spans offsets 2–14; split into "Test" [2,6]
  // and "Document" [7,15].
  await mcp.callTool("tandem_comment", {
    from: 2,
    to: 6,
    text: "First",
  });
  await mcp.callTool("tandem_comment", {
    from: 7,
    to: 15,
    text: "Second",
  });
  // Sanity check: confirm both annotations exist before navigating.
  const annotations = (await mcp.callTool("tandem_getAnnotations", {})) as {
    data?: { annotations?: unknown[] };
  };
  expect(annotations?.data?.annotations?.length ?? 0).toBeGreaterThanOrEqual(2);

  await page.goto("/");
  await switchToAnnotationsTab(page);
  // Wait for the bulk-accept button directly — it only mounts when
  // pending.length > 1, which implicitly waits for both annotations
  // to sync over Hocuspocus.
  const bulkAccept = page.locator("[data-testid='bulk-accept-btn']");
  await expect(bulkAccept).toBeVisible({ timeout: 15_000 });
  await bulkAccept.click();

  const confirm = page.locator("[data-testid='bulk-confirm-btn']");
  await expect(confirm).toBeVisible({ timeout: 2_000 });

  // Change the author filter — this is the exact bug class from issue #199.
  // The pre-fix code only reset on `pending.length` changes, so changing a
  // filter (which doesn't necessarily change the length) would leave the
  // confirm dialog pointing at a stale set of annotations.
  await page.getByTestId("filter-author-claude").click();

  // Confirm must be dismissed — this is the pinned regression behavior.
  await expect(confirm).not.toBeVisible({ timeout: 2_000 });
  // And the Acknowledge All button must be back in its default state (or
  // absent if the filter emptied the pending set — both are acceptable
  // post-fix outcomes; the bug was the confirm persisting, which is gone).
});

test("bulk-confirm resets when filter-type changes", async ({ page }) => {
  // Seed 3 annotations so `pending.length > 1` still holds after the filter
  // change — otherwise the bulk-actions row unmounts entirely and the
  // confirm button disappears as a side effect of the parent unmounting,
  // NOT because the `setBulkConfirm(null)` effect ran. That would let
  // `filterType` be silently dropped from the effect's deps and still pass.
  //
  // Layout: 2 comments + 1 highlight. Filter to "comment" → 2 pending
  // remain → bulk row stays mounted → confirm must be cleared by the
  // filter-change effect specifically.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "First" });
  await mcp.callTool("tandem_comment", { from: 7, to: 15, text: "Second" });
  await mcp.callTool("tandem_comment", { from: 16, to: 24, text: "Third" });
  const annotations = (await mcp.callTool("tandem_getAnnotations", {})) as {
    data?: { annotations?: unknown[] };
  };
  expect(annotations?.data?.annotations?.length ?? 0).toBeGreaterThanOrEqual(3);

  await page.goto("/");
  await switchToAnnotationsTab(page);
  const bulkDismiss = page.locator("[data-testid='bulk-dismiss-btn']");
  await expect(bulkDismiss).toBeVisible({ timeout: 15_000 });
  await bulkDismiss.click();
  const confirm = page.locator("[data-testid='bulk-confirm-btn']");
  await expect(confirm).toBeVisible({ timeout: 2_000 });

  // Change type filter — comment filter leaves 2 pending comments, so the
  // bulk actions row remains mounted and the confirm must be dismissed by
  // the filter-change effect specifically (not by parent unmount).
  await page.getByTestId("filter-type-comment").click();
  // Sanity check: the bulk row must still be mounted — otherwise this test
  // regresses to the same false-positive it was written to avoid.
  await expect(bulkDismiss).toBeVisible({ timeout: 2_000 });
  await expect(confirm).not.toBeVisible({ timeout: 2_000 });
});

test("bulk-confirm resets when filter-status changes", async ({ page }) => {
  // Third axis of the filter-change deps guard. All annotations start as
  // pending so filter-status "pending" keeps all 3 pending visible — the
  // bulk row stays mounted and the confirm reset must fire specifically
  // because the `filterStatus` dep fired, not as a parent-unmount artifact.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "First" });
  await mcp.callTool("tandem_comment", { from: 7, to: 15, text: "Second" });
  await mcp.callTool("tandem_comment", { from: 16, to: 24, text: "Third" });

  await page.goto("/");
  await switchToAnnotationsTab(page);
  const bulkAccept = page.locator("[data-testid='bulk-accept-btn']");
  await expect(bulkAccept).toBeVisible({ timeout: 15_000 });
  await bulkAccept.click();
  const confirm = page.locator("[data-testid='bulk-confirm-btn']");
  await expect(confirm).toBeVisible({ timeout: 2_000 });

  // Filter to "pending" — all 3 annotations are still pending so the bulk
  // row stays mounted; the confirm reset can only come from the filter-
  // change effect firing on the `filterStatus` dep.
  await page.getByTestId("filter-status-pending").click();
  await expect(bulkAccept).toBeVisible({ timeout: 2_000 });
  await expect(confirm).not.toBeVisible({ timeout: 2_000 });
});

/** Locate a tab (role='tab') by its visible filename — tab-scroll-memory.spec.ts:36. */
function tabByName(page: import("@playwright/test").Page, name: string) {
  return page.locator("[data-testid^='tab-'][role='tab']").filter({ hasText: name });
}

/** Statuses of a document's annotations, in the order the tool returns them. */
async function statusesFor(documentId: string): Promise<string[]> {
  const resp = (await mcp.callTool("tandem_getAnnotations", { documentId })) as {
    data?: { annotations?: Array<{ status?: string }> };
  };
  return (resp?.data?.annotations ?? []).map((a) => a.status ?? "");
}

// #1772 — the fourth axis of the bulk-confirm reset guard: the DOCUMENT.
//
// Two things worth knowing before editing either of these cases:
//
// 1. A tab switch moves `documentId` and the `annotations` array together, so
//    this case cannot on its own isolate which axis the reset keys on. The
//    case after it is what discriminates that, by moving `annotations` with
//    `documentId` held fixed.
// 2. The closing `tandem_getAnnotations` values are byte-identical to the
//    recorded broken-build output (docs/reviews/2026-09-02-v1-review/raw/
//    verify-client.txt:3, "DOC A STATUSES pending,pending; DOC B STATUSES
//    accepted,accepted"). They are here so the flow executes a real
//    `handleBulk`, not because they distinguish a fixed build from a broken
//    one — the disarm pair below does that.
test("bulk-confirm resets when the active document changes (#1772)", async ({ page }) => {
  // TWO pending comments per document is mandatory: BulkActions renders only
  // when pendingCount > 1 (BulkActions.svelte:42), so with fewer than two on
  // the second document the bar unmounts and hides the bug entirely.
  const docA = (await mcp.callTool("tandem_open", {
    filePath: path.join(tmpDir, "sample.md"),
  })) as { data?: { documentId?: string } };
  const docAId = docA?.data?.documentId as string;
  await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "Test", documentId: docAId });
  await mcp.callTool("tandem_comment", { from: 7, to: 15, text: "Document", documentId: docAId });

  // "# Second Document": [2,8] is "Second", [9,17] is "Document" — both inside
  // the heading TEXT, so neither overlaps the "# " markup (Critical Rule 6).
  const docB = (await mcp.callTool("tandem_open", {
    filePath: path.join(tmpDir, "sample2.md"),
  })) as { data?: { documentId?: string } };
  const docBId = docB?.data?.documentId as string;
  await mcp.callTool("tandem_comment", { from: 2, to: 8, text: "Second", documentId: docBId });
  await mcp.callTool("tandem_comment", { from: 9, to: 17, text: "Document", documentId: docBId });

  await page.goto("/");
  await switchToAnnotationsTab(page);

  const sampleTab = tabByName(page, "sample.md");
  await expect(sampleTab).toBeVisible({ timeout: 15_000 });
  await sampleTab.click();

  const bulkAccept = page.locator("[data-testid='bulk-accept-btn']");
  const bulkDismiss = page.locator("[data-testid='bulk-dismiss-btn']");
  const confirm = page.locator("[data-testid='bulk-confirm-btn']");
  await expect(bulkAccept).toBeVisible({ timeout: 15_000 });
  await bulkAccept.click();
  await expect(confirm).toBeVisible({ timeout: 2_000 });

  // Switch documents with the confirm armed.
  await tabByName(page, "sample2.md").click();

  // Both assertions together are the whole discriminator. Without the first,
  // the test passes on a bar that simply vanished; `bulk-dismiss-btn` is the
  // right mount indicator because it renders only in the bar's REST branch
  // (BulkActions.svelte:73-84), which is exactly what "disarmed" means.
  await expect(bulkDismiss).toBeVisible({ timeout: 5_000 });
  await expect(confirm).not.toBeVisible({ timeout: 2_000 });

  // Carry it through to the harm: re-arm on sample2.md and confirm for real,
  // so the flow reaches `handleBulk` rather than stopping at a visibility check.
  await bulkAccept.click();
  await expect(confirm).toBeVisible({ timeout: 2_000 });
  await confirm.click();

  await expect
    .poll(async () => (await statusesFor(docBId)).join(","), { timeout: 10_000 })
    .toBe("accepted,accepted");
  expect((await statusesFor(docAId)).join(",")).toBe("pending,pending");
});

// #1772 — the axis the switch case cannot isolate.
//
// A reset keyed on `annotations` (or on array identity) disarms on EVERY store
// change, therefore also disarms on a tab switch, therefore satisfies every
// assertion in the case above — while silently cancelling the user's armed
// confirm each time Claude posts a comment on the document they are reviewing.
// This case is what makes that build fail.
//
// PanelSlot mounts SidePanel once (PanelSlot.svelte:51, a display toggle) and
// App.svelte passes `annotations` and `documentId` as separate props, so the
// two move independently inside a single document. No tab switch anywhere here:
// `documentId` is constant, so `annotations` is the only dependency that moves.
test("an armed bulk-confirm survives a new annotation on the same document (#1772)", async ({
  page,
}) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "Test" });
  await mcp.callTool("tandem_comment", { from: 7, to: 15, text: "Document" });

  await page.goto("/");
  await switchToAnnotationsTab(page);

  const bulkAccept = page.locator("[data-testid='bulk-accept-btn']");
  await expect(bulkAccept).toBeVisible({ timeout: 15_000 });
  await bulkAccept.click();

  const confirm = page.locator("[data-testid='bulk-confirm-btn']");
  await expect(confirm).toBeVisible({ timeout: 2_000 });
  // BulkActions.svelte:33-36 renders `${pendingCount} annotations?` whenever
  // pendingCount === allPendingCount, which holds under the default all/all/all
  // filters. The count is what makes the arrival observable below.
  const confirmRow = page.locator("[data-testid='bulk-confirm-btn']").locator("..");
  await expect(confirmRow).toContainText("2 annotations?", { timeout: 2_000 });

  // Third comment on the SAME document, with the confirm still armed.
  await mcp.callTool("tandem_comment", { from: 16, to: 24, text: "Third" });

  // The discriminating assertion: fails on an `annotations`- or identity-keyed
  // reset, passes on a documentId-keyed one.
  await expect(confirm).toBeVisible({ timeout: 5_000 });
  // ...and proof the new annotation actually reached the panel, so the
  // assertion above cannot pass because the comment never arrived.
  await expect(confirmRow).toContainText("3 annotations?", { timeout: 5_000 });
});

// #1772 review — the axis neither case above reaches: the bar's own UNMOUNT.
//
// BulkActions renders nothing below two pending review targets, so an arm can
// outlive its bar without any document switch and without any filter change.
// A reset keyed only on documentId + filters leaves the flag set through that
// gap, and the next comment re-mounts the bar straight into the confirm branch
// — `bind:confirmRef` re-binds, the focus effect fires, and Enter is parked on
// "accept every pending annotation" that nobody armed. The `bulkConfirm`
// derived's `reviewPending.length > 1` term is what masks it, mirroring
// promoteConfirm's `size > 0` (#1444).
test("an armed bulk-confirm does not survive the bar unmounting (#1772)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: 2, to: 6, text: "Test" });
  await mcp.callTool("tandem_comment", { from: 7, to: 15, text: "Document" });

  await page.goto("/");
  await switchToAnnotationsTab(page);

  const bulkAccept = page.locator("[data-testid='bulk-accept-btn']");
  const bulkDismiss = page.locator("[data-testid='bulk-dismiss-btn']");
  const confirm = page.locator("[data-testid='bulk-confirm-btn']");
  await expect(bulkAccept).toBeVisible({ timeout: 15_000 });
  await bulkAccept.click();
  await expect(confirm).toBeVisible({ timeout: 2_000 });

  // Drop the count to 1 the way Claude would — resolving one comment, not a
  // filter change. The whole bar unmounts, taking the confirm row with it.
  //
  // DISMISS, not accept (#1770): accepting is now the user's decision, so an
  // MCP accept on Claude's own comment answers ACCEPT_REFUSED and the count
  // never moves — which this spec would report as the #1772 bug it is watching
  // for, because an armed bar hides `bulk-dismiss-btn` too. Dismiss is the
  // transition Claude is still permitted, and drops the count identically.
  const annotations = (await mcp.callTool("tandem_getAnnotations", {})) as {
    data?: { annotations?: Array<{ id?: string }> };
  };
  const firstId = annotations?.data?.annotations?.[0]?.id as string;
  expect(firstId).toBeTruthy();
  const resolved = (await mcp.callTool("tandem_resolveAnnotation", {
    id: firstId,
    action: "dismiss",
  })) as { error?: boolean };
  // Assert the call landed. Without this the spec's own precondition is
  // invisible: a refused resolve leaves two pending and reads as the bug.
  expect(resolved?.error).toBeFalsy();
  await expect(bulkDismiss).not.toBeVisible({ timeout: 5_000 });
  await expect(confirm).not.toBeVisible({ timeout: 2_000 });

  // Back over the threshold: the bar must return in its REST branch.
  await mcp.callTool("tandem_comment", { from: 16, to: 24, text: "Third" });

  // The discriminating pair: `bulk-dismiss-btn` renders ONLY in the rest branch
  // (BulkActions.svelte:73-84), so its visibility is what "disarmed" means here
  // — a bare `confirm` check would pass on a bar that never came back.
  await expect(bulkDismiss).toBeVisible({ timeout: 10_000 });
  await expect(confirm).not.toBeVisible({ timeout: 2_000 });
});

test("Solo/Tandem mode toggle switches via toolbar (Wave M: fade-not-hide)", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  // Seed a pending annotation — Wave M keeps it visible (faded) in solo mode.
  await mcp.callTool("tandem_comment", {
    from: 2,
    to: 6,
    text: "pending note",
    textSnapshot: "Test",
  });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  await switchToAnnotationsTab(page);
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 10_000,
  });

  const soloBtn = page.locator("[data-testid='mode-solo-btn']");
  const tandemBtn = page.locator("[data-testid='mode-tandem-btn']");
  await expect(soloBtn).toBeVisible({ timeout: 5_000 });
  await expect(tandemBtn).toBeVisible();

  // Default is tandem.
  await expect(tandemBtn).toHaveAttribute("aria-pressed", "true");
  await expect(soloBtn).toHaveAttribute("aria-pressed", "false");

  // No held affordance in any mode — Wave M replaces held-hiding with a
  // CSS opacity fade. sb-held is permanently absent.
  const heldButton = page.getByTestId("sb-held");
  await expect(heldButton).toHaveCount(0);

  // Switch to solo. Assert via localStorage (race-free) + aria-pressed.
  await soloBtn.click();
  await expect(soloBtn).toHaveAttribute("aria-pressed", "true");
  await expect(tandemBtn).toHaveAttribute("aria-pressed", "false");
  const soloSaved = await page.evaluate((key) => localStorage.getItem(key), TANDEM_MODE_KEY);
  expect(soloSaved).toBe("solo");

  // Wave M: annotation is visible (not held). The CSS fade is at 0.45 opacity
  // but the card is still in the DOM — count must remain 1.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 2_000,
  });
  // No held bucket — sb-held never renders.
  await expect(heldButton).toHaveCount(0);

  // Switch back via the toggle. Wave M's toggle is two distinct buttons —
  // each sets the mode unconditionally, so re-clicking solo would no-op.
  await tandemBtn.click();
  await expect(tandemBtn).toHaveAttribute("aria-pressed", "true");
  await expect(soloBtn).toHaveAttribute("aria-pressed", "false");
  const tandemSaved = await page.evaluate((key) => localStorage.getItem(key), TANDEM_MODE_KEY);
  expect(tandemSaved).toBe("tandem");

  // Still no held affordance in Tandem.
  await expect(heldButton).toHaveCount(0);
});

test("side panel resets scroll to top on filter change (no active annotation)", async ({
  page,
}) => {
  // Seed enough annotations to overflow the side panel, then scroll the list
  // down, change a filter, and assert the list is back at the top. Guards
  // SidePanel.tsx's filter-change scroll-reset effect.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  // 15 comments on the title — parallel seeding over HTTP MCP.
  await Promise.all(
    Array.from({ length: 15 }, (_, i) =>
      mcp.callTool("tandem_comment", {
        from: 2,
        to: 6,
        text: `note ${i}`,
        textSnapshot: "Test",
      }),
    ),
  );

  await page.goto("/");
  await switchToAnnotationsTab(page);

  // The scroll container is the SidePanel's outer wrapper, not the inner
  // role="list" div. Production scrollTo() is wired to this element.
  const scrollContainer = page.locator("[data-testid='annotation-list-scroll-container']");
  await expect(scrollContainer).toBeVisible();
  // Wait for all 15 cards to render inside it.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(15);

  // Scroll to the bottom of the real scroll container.
  await scrollContainer.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const scrollBefore = await scrollContainer.evaluate((el) => el.scrollTop);
  expect(scrollBefore).toBeGreaterThan(0);

  // Change the type filter — effect should scroll back to 0.
  await page.getByTestId("filter-type-comment").click();
  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.scrollTop), {
      timeout: 2_000,
    })
    .toBe(0);
});

test("Clear-filters button also resets scroll to top", async ({ page }) => {
  // The Clear button is a sibling trigger for the same scroll-reset effect.
  // Guards against a regression where the effect is wired to per-chip filter
  // changes but not to the Clear path that sets all three filters at once.
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await Promise.all(
    Array.from({ length: 15 }, (_, i) =>
      mcp.callTool("tandem_comment", {
        from: 2,
        to: 6,
        text: `note ${i}`,
        textSnapshot: "Test",
      }),
    ),
  );

  await page.goto("/");
  await switchToAnnotationsTab(page);

  const scrollContainer = page.locator("[data-testid='annotation-list-scroll-container']");
  await expect(scrollContainer).toBeVisible();
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(15);

  // Set a filter so the Clear button appears.
  await page.getByTestId("filter-type-comment").click();

  // Scroll to the bottom.
  await scrollContainer.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const scrollBefore = await scrollContainer.evaluate((el) => el.scrollTop);
  expect(scrollBefore).toBeGreaterThan(0);

  // Click Clear — the filter-change effect should reset scroll to 0.
  await page.getByTestId("clear-filters-btn").click();

  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.scrollTop), {
      timeout: 2_000,
    })
    .toBe(0);
});

test("dwell-time slider value persists across reload", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await openSettingsViaBrandMenu(page);
  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).toBeVisible();
  await page.locator("[data-testid='settings-modal-tab-claude-code']").click();
  const slider = modal.locator("[data-testid='settings-modal-dwell-time-slider']");
  await expect(slider).toBeVisible({ timeout: 2_000 });

  // Set the range input value and fire a React-compatible change event.
  // React tracks controlled-input values through a native setter; calling
  // that setter before dispatching the event ensures React's onChange fires.
  await slider.evaluate((el) => {
    const input = el as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, "2000");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Sanity check: the native-setter dance must actually round-trip through
  // React's onChange. Without this, the old version of this test silently
  // passed because the input event fired but React state never updated.
  await expect(slider).toHaveValue("2000");

  const savedDwell = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { selectionDwellMs?: number }).selectionDwellMs : null;
  }, TANDEM_SETTINGS_KEY);
  expect(savedDwell).toBe(2000);

  // Reload and confirm the slider shows the saved value.
  await page.reload();
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  await openSettingsViaBrandMenu(page);
  const reloadedModal = page.locator("[data-testid='settings-modal']");
  await reloadedModal.locator("[data-testid='settings-modal-tab-claude-code']").click();
  const reloadedSlider = reloadedModal.locator("[data-testid='settings-modal-dwell-time-slider']");
  await expect(reloadedSlider).toHaveValue("2000");
});

test("settings modal stays within viewport on short screens", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });

  await page.setViewportSize({ width: 1024, height: 400 }); // 400px guarantees maxHeight overflow
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  await openSettingsViaBrandMenu(page);

  const modal = page.locator("[data-testid='settings-modal']");
  await expect(modal).toBeVisible();

  const box = await modal.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height);

  // A page long enough to overflow: General, the first one, fits. This short,
  // the page name scrolls with the page, so the whole content pane is the scroller.
  await page.locator("[data-testid='settings-modal-tab-editor']").click();
  const scrollRegion = page.locator("[data-testid='settings-modal'] .settings-modal-content");
  const { overflowed, overflowY } = await scrollRegion.evaluate((el) => ({
    overflowed: el.scrollHeight > el.clientHeight,
    overflowY: window.getComputedStyle(el).overflowY,
  }));
  expect(overflowed).toBe(true);
  expect(overflowY).toBe("auto");
  const last = page.locator("[data-testid='settings-link-default-folder']");
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
});

// Verifies that selections are buffered server-side and no longer emitted
// as standalone SSE events (#188). This E2E proves the full pipeline from
// browser selection → server awareness → SSE endpoint produces no
// selection:changed events.
test("selections are buffered, not pushed as SSE events (#188)", async ({ page }) => {
  // Verify that making a selection does NOT produce a selection:changed SSE
  // event — selections are now buffered per-document and attached to chat
  // messages instead of firing as standalone events.
  await mcp.callTool("tandem_open", {
    filePath: path.join(tmpDir, "sample.md"),
  });

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });

  // Subscribe to SSE events
  const eventsUrl = `http://127.0.0.1:${E2E_MCP_PORT}/api/events`;
  await page.evaluate((url) => {
    (window as unknown as { __tandemEvents: unknown[] }).__tandemEvents = [];
    const es = new EventSource(url);
    (window as unknown as { __tandemEventSource: EventSource }).__tandemEventSource = es;
    es.onmessage = (e: MessageEvent) => {
      try {
        (window as unknown as { __tandemEvents: unknown[] }).__tandemEvents.push(
          JSON.parse(e.data),
        );
      } catch {
        // Ignore keepalives or non-JSON comment lines.
      }
    };
  }, eventsUrl);

  // Wait for SSE subscription to be OPEN
  await page.waitForFunction(
    () =>
      (window as unknown as { __tandemEventSource?: EventSource }).__tandemEventSource
        ?.readyState === 1,
    null,
    { timeout: 5_000 },
  );

  // Make a selection in the editor
  const prose = page.locator(".tandem-editor");
  await prose.click();
  await selectTextStable(prose.locator("h1").first());

  // Wait well past the maximum dwell time. Server-side, the timer is scheduled
  // with `getDwellMs()` from awareness.ts:30-42, which reads CTRL_ROOM Y.Map.
  // Default `SELECTION_DWELL_DEFAULT_MS` is 1000ms; the slider ceiling is 3000ms.
  // 4000ms = 3000ms ceiling + 1000ms RTT headroom for the would-be SSE round-trip.
  // This is a "prove a negative" wait — no shorter signal exists for the absence
  // of an event. See ADR / issue #188 for the buffering rationale.
  await page.waitForTimeout(4000);

  // No selection:changed events should have been emitted
  const events = (await page.evaluate(
    () => (window as unknown as { __tandemEvents: unknown[] }).__tandemEvents ?? [],
  )) as Array<{ type?: string }>;
  const selectionEvents = events.filter((e) => e?.type === "selection:changed");
  expect(
    selectionEvents.length,
    "selection:changed events should no longer be emitted — selections are buffered per-document (#188)",
  ).toBe(0);
});

test("note filter shows only notes, hides comments (ADR-027 C1)", async ({ page }) => {
  // Seed one comment via MCP. Notes are user-private and cannot be created via
  // MCP tools — they must be driven through the editor toolbar (ADR-027).
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", {
    from: 2,
    to: 6,
    text: "MCP comment",
    textSnapshot: "Test",
  });

  await page.goto("/");
  await switchToAnnotationsTab(page);

  // Wait for the MCP comment card to appear before driving the toolbar.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 15_000,
  });

  // Select text in the editor so the Note button becomes enabled.
  // "Section One" appears at the top of the second heading — a stable range.
  const editor = page.locator(".tiptap");
  await editor.click();
  // Select the first-paragraph text so we have a non-empty selection.
  const firstParagraph = editor.locator("p").first();
  await selectTextStable(firstParagraph);

  // Wave M (#776): selection shows the action surface; clicking Annotate
  // reveals the textarea. Originally AR3 surfaced the textarea on selection.
  await openAnnotatePopup(page);
  const noteInput = page.locator("[data-testid='popup-annotation-input']");

  // Type note content and submit privately (audience toggle -> commit).
  await noteInput.fill("my private note");
  await submitAnnotation(page, "note");

  // Both annotations must sync over Hocuspocus before we filter.
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(2, {
    timeout: 15_000,
  });

  // Filter to "note" — only the note card should be visible.
  await page.getByTestId("filter-type-note").click();
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 3_000,
  });

  // Switch filter to "comment" — only the MCP comment should be visible.
  await page.getByTestId("filter-type-comment").click();
  await expect(page.locator("[data-testid^='annotation-card-']")).toHaveCount(1, {
    timeout: 3_000,
  });
});

// ─── Narrow-width responsive layout tests (issue #515) ───────────────────────

/** Open sample.md, navigate to the app, and open the settings dialog at the given viewport. */
async function openSettingsDialog(
  page: import("@playwright/test").Page,
  width = 600,
  height = 800,
) {
  await page.setViewportSize({ width, height });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toBeVisible({ timeout: 10_000 });
  await openSettingsViaBrandMenu(page);
  const dialog = page.locator("[data-testid='settings-modal']");
  await expect(dialog).toBeVisible({ timeout: 3_000 });
  return dialog;
}

test("settings dialog at 600x800 viewport — section nav reachable without horizontal scroll", async ({
  page,
}) => {
  const dialog = await openSettingsDialog(page);

  // Below 860px the sidebar collapses into an off-screen drawer; open it via
  // the hamburger before the nav buttons are reachable.
  await page.locator("[data-testid='settings-modal-narrow-hamburger']").click();

  // Nav buttons should all be within the dialog bounds (no horizontal overflow).
  // overflow:hidden on the dialog means scrollWidth === clientWidth, but we
  // want to confirm each button's right edge is inside the dialog, proving
  // the single-column layout is in effect and buttons are not clipped away.
  const navButtons = dialog.locator("nav[aria-label='Settings pages'] button");
  await expect(navButtons.first()).toBeVisible();

  // Collect all button rects in a single round-trip to avoid N serial calls.
  const { dialogRight, buttonRects } = await page.evaluate(() => {
    const dlg = document.querySelector("[data-testid='settings-modal']")!;
    const btns = Array.from(dlg.querySelectorAll("nav[aria-label='Settings pages'] button"));
    const dr = dlg.getBoundingClientRect();
    return {
      dialogRight: dr.x + dr.width,
      buttonRects: btns.map((b) => {
        const r = b.getBoundingClientRect();
        return { width: r.width, right: r.x + r.width };
      }),
    };
  });

  expect(buttonRects).toHaveLength(12);
  for (const btn of buttonRects) {
    expect(btn.width).toBeGreaterThan(0);
    expect(btn.right).toBeLessThanOrEqual(dialogRight + 1);
  }
});

test("settings dialog at 600x800 viewport — Tab cycles through visible controls without dead-ends", async ({
  page,
}) => {
  const dialog = await openSettingsDialog(page);

  // Tab through the dialog at least 5 times, collecting focused elements.
  // Each Tab press must (a) keep focus inside the dialog and (b) move focus.
  const seenHandles: string[] = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    const focusedId = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el ? (el.dataset.testid ?? el.tagName + el.textContent?.slice(0, 20)) : "none";
    });
    seenHandles.push(focusedId);

    const focusInDialog = await dialog.evaluate((dlg) => dlg.contains(document.activeElement));
    expect(focusInDialog).toBe(true);
  }

  const distinct = new Set(seenHandles);
  expect(distinct.size).toBeGreaterThanOrEqual(2);
});

test("settings dialog resize from 1280 to 600 with focus inside — focus survives reflow", async ({
  page,
}) => {
  const dialog = await openSettingsDialog(page, 1280, 800);

  // A page button: the narrow window hides the list it is in.
  await dialog.getByTestId("settings-modal-tab-general").focus();

  // Guard: confirm focus is inside before triggering reflow.
  const focusInDialogBefore = await dialog.evaluate((dlg) => dlg.contains(document.activeElement));
  expect(focusInDialogBefore).toBe(true);

  await page.setViewportSize({ width: 600, height: 800 });

  // Assert BEFORE any keypress. The Tab-key trap has its own escaped-focus
  // recovery branch, so checking only after a Tab measures the repair rather
  // than the reflow — #1258 was invisible in this test for exactly that reason.
  //
  // Assert the RECOVERY TARGET, not mere containment: containment is already
  // true before the bug manifests (Blink defers the inert blur to a posted
  // task, so the pre-reflow nav button can still be `document.activeElement`
  // at first poll), which makes a `toPass` on containment structurally unable
  // to tell "focus was lost and recovered" from "focus has not been dropped
  // yet". Focus started on a sidebar nav button, so only the recovery can put
  // it on the hamburger.
  await expect(async () => {
    expect(
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid),
    ).toBe("settings-modal-narrow-hamburger");
  }).toPass({ timeout: 2_000 });

  await page.keyboard.press("Tab");
  const focusInDialogAfter = await dialog.evaluate((dlg) => dlg.contains(document.activeElement));
  expect(focusInDialogAfter).toBe(true);
});

test("a press on the page beside the open Settings drawer closes the drawer", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 800 });
  const dialog = await openSettingsDialog(page);
  const hamburger = page.getByTestId("settings-modal-narrow-hamburger");
  await hamburger.click();
  await expect(hamburger).toHaveAttribute("aria-expanded", "true");
  const box = (await dialog.boundingBox())!;
  await page.mouse.click(box.x + box.width - 60, box.y + box.height / 2);
  await expect(hamburger).toHaveAttribute("aria-expanded", "false");
  await expect(dialog).toBeVisible();
});

test("settings dialog resize from 600 to 1280 with focus on the hamburger — focus survives reflow", async ({
  page,
}) => {
  const dialog = await openSettingsDialog(page, 600, 800);

  // Park focus on the one control the wide layout `display: none`s — the other
  // half of #1258, and the direction the original test never covered.
  const hamburger = page.getByTestId("settings-modal-narrow-hamburger");
  await hamburger.focus();
  expect(await dialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);

  await page.setViewportSize({ width: 1280, height: 800 });

  // Same reasoning as the 1280→600 direction: the positive target is the only
  // assertion the pre-blur state cannot satisfy. Focus started on the
  // hamburger, so a focused `aria-current="page"` nav button means the
  // recovery ran — the wide layout's semantic successor for the control it
  // just `display: none`d.
  await expect(async () => {
    expect(
      await dialog.evaluate((dlg) => {
        const active = document.activeElement;
        const current = dlg.querySelector('nav[aria-label="Settings pages"] [aria-current="page"]');
        return active !== null && active === current;
      }),
    ).toBe(true);
  }).toPass({ timeout: 2_000 });

  await page.keyboard.press("Tab");
  expect(await dialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);
});

test("settings dialog at 600x800 viewport — section content readable, no clipped controls", async ({
  page,
}) => {
  const dialog = await openSettingsDialog(page);

  // Single-column layout at 600px means content spans the full dialog width.
  // A width under 200px indicates the two-column grid is still active and
  // content is crushed into an unusable strip.
  const contentBox = await dialog.locator("[data-testid='settings-modal-content']").boundingBox();
  expect(contentBox).not.toBeNull();
  expect(contentBox!.width).toBeGreaterThanOrEqual(200);
});

// The smallest window Tandem is checked at: the top bar and the page's name
// must leave room to read and use the page itself.
test("settings dialog at 640x360 viewport — most of the page stays in view", async ({ page }) => {
  const dialog = await openSettingsDialog(page, 640, 360);
  const body = dialog.locator(".settings-modal-content-body");
  const box = await body.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(120);

  await page.getByTestId("settings-modal-narrow-hamburger").click();
  await page.getByTestId("settings-modal-tab-about").scrollIntoViewIfNeeded();
  await page.getByTestId("settings-modal-tab-about").click();
  await expect(dialog.getByRole("heading", { level: 2, name: "Help & about" })).toBeVisible();
});
