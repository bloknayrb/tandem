import { expect, test } from "@playwright/test";
import type { ToolResponse } from "../../src/shared/types";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createImportedNotesFixture,
  McpTestClient,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * E2E coverage for AR5-T4 (#945) — imported-note batch-promote.
 *
 * Imported reviewer comments are stored as **private notes**
 * (`author: "import"`, `type: "note"`, `audience: "private"`) that Claude
 * cannot see; the user selects them in the rail and promotes them to
 * Claude-visible comments via `BatchPromoteBar`. This spec drives that flow
 * through a real browser, over a document whose stored annotation file already
 * holds two such notes (`createImportedNotesFixture`).
 *
 * Privacy boundary asserted (ADR-027): before promotion the imports are NOT in
 * `tandem_getAnnotations` and are reported under `notesExcluded`. After
 * promotion they appear as `type: "comment"`, `audience: "outbound"`,
 * Claude-visible.
 */

test.setTimeout(60_000);

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

/** Shape of the `tandem_getAnnotations` success payload we assert on. */
type GetAnnotationsData = {
  annotations: Array<{
    id: string;
    author: string;
    type: string;
    audience?: string;
  }>;
  count: number;
  notesExcluded?: number;
};

async function getAnnotations(documentId?: string): Promise<GetAnnotationsData> {
  const resp = (await mcp.callTool(
    "tandem_getAnnotations",
    documentId ? { documentId } : {},
  )) as ToolResponse<GetAnnotationsData>;
  if (resp.error !== false) throw new Error("tandem_getAnnotations returned an error envelope");
  return resp.data;
}

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  ({ dir: tmpDir, filePath } = createImportedNotesFixture());
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("imported private notes batch-promote to Claude-visible comments", async ({ page }) => {
  const checkboxes = page.locator("[data-testid^='annotation-select-checkbox-']");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await switchToAnnotationsTab(page);
  await expect(checkboxes).toHaveCount(2, { timeout: 15_000 });

  // The imported reviewer attribution byline should render on each card.
  const bylines = page.locator("[data-testid^='annotation-import-byline-']");
  await expect(bylines).toHaveCount(2);
  await expect(bylines.first()).toContainText("Reviewer1");

  // --- Privacy boundary (ADR-027): imports are private notes, hidden from Claude.
  const before = await getAnnotations();
  // No imported comment is visible to Claude yet — they are all notes.
  expect(before.annotations.some((a) => a.author === "import")).toBe(false);
  expect(before.annotations.filter((a) => a.type === "comment").length).toBe(0);
  // notesExcluded reports the two not-yet-promoted imports.
  expect(before.notesExcluded ?? 0).toBe(2);

  // --- Select both imported notes via the per-card checkboxes.
  const count = await checkboxes.count();
  for (let i = 0; i < count; i++) {
    await checkboxes.nth(i).check();
  }

  // The batch-promote bar appears and reflects the selection count.
  const bar = page.locator("[data-testid='batch-promote-bar']");
  await expect(bar).toBeVisible();
  await expect(page.locator("[data-testid='batch-promote-count']")).toContainText("2 selected");
  const confirm = page.locator("[data-testid='batch-promote-confirm']");
  // Agent-agnostic label (#438): the button reads "Send N to {agentLabel.family}"
  // (e.g. "Assistant" fallback), not a hardcoded "Claude".
  await expect(confirm).toContainText("Send 2 to");

  // --- Promote. Two steps since #1444: this action rewrites the author of
  // imported comments to the user and has no undo, so it is gated like the
  // reversible bulk actions next to it. Assert the warning copy, not just the
  // button — the sentence naming the consequence IS the gate, and a refactor
  // that dropped it would otherwise still pass.
  await confirm.click();
  await expect(bar).toContainText("This cannot be undone");
  // The confirm replaces the whole row rather than appending to it — the count
  // and Clear are gone while it is up, which is what keeps the row inside a
  // 200px rail. Cancel is the exit back to them.
  await expect(page.locator("[data-testid='batch-promote-clear']")).toHaveCount(0);
  await expect(page.locator("[data-testid='batch-promote-count']")).toHaveCount(0);

  // --- The confirm must not outlive the selection that requested it.
  // Regression: the confirm flag was gated only by a `$derived` term on the
  // selection size, which MASKS a stale `true` while the bar is unmounted
  // rather than clearing it. So emptying the selection and then re-checking a
  // single import re-mounted the bar directly into the confirm branch — warning
  // copy shown and focus stolen to the commit button — with nothing requested.
  // Unchecking is the reachable path to that state now that Clear is hidden
  // here; it drives the same invariant through `toggleImportSelection`.
  for (let i = 0; i < 2; i++) await checkboxes.nth(i).uncheck();
  await expect(bar).toHaveCount(0);
  await checkboxes.first().check();
  await expect(bar).toBeVisible();
  await expect(page.locator("[data-testid='batch-promote-commit']")).toHaveCount(0);
  await expect(confirm).toBeVisible();

  // Re-request on the full selection and commit for real.
  await checkboxes.nth(1).check();
  await expect(confirm).toContainText("Send 2 to");
  await confirm.click();
  await expect(bar).toContainText("This cannot be undone");
  await page.locator("[data-testid='batch-promote-commit']").click();

  // The bar clears once the selection is promoted.
  await expect(bar).toHaveCount(0, { timeout: 5_000 });

  // --- Verify via MCP: the promoted annotations are now Claude-visible comments.
  await expect
    .poll(
      async () => {
        const data = await getAnnotations();
        return data.annotations.filter(
          (a) => a.type === "comment" && a.author === "user" && a.audience === "outbound",
        ).length;
      },
      { timeout: 10_000 },
    )
    .toBe(2);

  const after = await getAnnotations();
  // No notes remain excluded — both imports were promoted.
  expect(after.notesExcluded ?? 0).toBe(0);
  // And the promoted comments are present in Claude's view.
  expect(after.count).toBe(2);

  // --- #1714: promotion rewrites `author` so the USER can act on the record,
  // and must not rewrite whose words those are. The MCP assertions directly
  // above still read `author: "user"` — that is the point, and their staying
  // green unchanged is what makes this a display-only fix.
  //
  // Before it, the card left `ImportedCard` the instant the author flipped: the
  // reviewer byline vanished and the shared header painted the "You" dot over a
  // colleague's unedited sentence. This is the only check that watches the DOM
  // through a real promotion.
  await expect(bylines).toHaveCount(2);
  await expect(bylines.first()).toContainText("Reviewer1");
  await expect(page.locator("[data-testid^='annotation-author-dot-']")).toHaveCount(0);

  // The author FILTER follows the same rule, and this is the assertion for a
  // decision rather than a bug: the chip is labelled "Imported" and carries the
  // import pip, so a promoted import hiding from it while its own card reads
  // "From: Reviewer1" would be the same contradiction one surface over.
  await page.getByTestId("filter-author-import").click();
  await expect(page.locator("[data-testid^='annotation-import-byline-']")).toHaveCount(2);
});
