import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  switchToAnnotationsTab,
} from "./helpers";

/** #989: pick some of the pending comments and accept or dismiss just those. */

let mcp: McpTestClient;
let tmpDir: string;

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

test("accepts only the picked suggestions, each at its own place", async ({ page }) => {
  const filePath = path.join(tmpDir, "sample.md");
  await mcp.callTool("tandem_open", { filePath });
  const text = readFileSync(filePath, "utf8");
  expect(text.startsWith("# Test Document")).toBe(true);
  // "Test" and "Document", each made longer, so an accept moves the text after it.
  await mcp.callTool("tandem_comment", {
    from: 2,
    to: 6,
    text: "",
    suggestedText: "Thoroughly tested",
  });
  await mcp.callTool("tandem_comment", {
    from: 7,
    to: 15,
    text: "",
    suggestedText: "Manuscript text",
  });
  await mcp.callTool("tandem_comment", { from: 2, to: 15, text: "Leave me alone" });

  await page.goto("/");
  await switchToAnnotationsTab(page);
  await page.getByTestId("bulk-select-btn").click({ timeout: 15_000 });
  await expect(page.getByTestId("bulk-select-all")).toBeFocused();

  const cards = page.locator("[data-testid^='annotation-card-'][data-suggestion]");
  await expect(cards).toHaveCount(2);
  for (const card of await cards.all()) await card.getByRole("checkbox").check();
  await expect(page.getByTestId("bulk-selected-count")).toHaveText("2 of 3 selected");

  await page.getByTestId("bulk-accept-selected-btn").click();
  await page.getByTestId("bulk-confirm-btn").click();

  await expect(page.locator(".tandem-editor h1")).toContainText(
    "Thoroughly tested Manuscript text",
  );
  // The third is still pending, and nothing is picked.
  await expect(page.getByTestId("bulk-selected-count")).toHaveText("0 of 1 selected");
  await page.getByTestId("bulk-select-done-btn").click();
  await expect(page.getByText("Leave me alone")).toBeVisible();
});
