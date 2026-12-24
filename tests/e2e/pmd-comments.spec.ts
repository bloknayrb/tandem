/**
 * A Portable Markdown file's own comments in the margin: they show with their
 * thread, stay hidden once hidden, and follow the file when it changes.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { cleanupAllOpenDocuments, cleanupFixtureDir, McpTestClient } from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pmd-comments-"));
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const comment = (attrs: string, text: string) => `::: comment {${attrs}}\n${text}\n:::\n`;
const file = (question: string) =>
  [
    "%PMD-0.1",
    "%PMD:meta",
    "title: Plan",
    "%PMD:body",
    "# The plan",
    "",
    "We ship on Friday.",
    "",
    "Then we rest.",
    "%PMD:comments",
    comment('#q at=3 quote="Friday" by="Sam Quill" date=2026-10-06', question),
    comment('re=q by="Jane Doe" date=2026-10-07', "The tests are green."),
    comment('#all by="Sam Quill" date=2026-10-08', "Reads well."),
    "%PMD:end",
    "",
  ].join("\n");

test("a file's comments show in the margin, and follow the file", async ({ page }) => {
  const filePath = path.join(tmpDir, "plan.pmd");
  fs.writeFileSync(filePath, file("Is Friday safe?"), "utf-8");
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const card = (text: string) =>
    page.locator('[data-testid^="annotation-card-"]').filter({ hasText: text });
  const question = card("Is Friday safe?");
  await expect(question).toHaveCount(1, { timeout: 15_000 });
  await expect(question).toContainText("Sam Quill");
  await expect(card("Reads well.")).toContainText("On the whole document");
  await question.click();
  await question.locator('[data-testid^="reply-toggle-"]').click();
  await expect(question).toContainText("The tests are green.");
  await expect(question.locator('[data-testid^="accept-btn-"]')).toHaveCount(0);

  // The whole document's one is hidden, in the closed "resolved" list, and
  // stays there; the other's text changes.
  await card("Reads well.").click();
  await card("Reads well.").locator('[data-testid^="dismiss-btn-"]').click();
  // Its card is there twice while it animates out.
  await expect(card("Reads well.")).toHaveCount(1);
  const inClosedList = page.getByLabel("Resolved annotations").getByText("Reads well.");
  await expect(inClosedList).toHaveCount(1);
  await expect(card("Reads well.")).toBeHidden();
  fs.writeFileSync(filePath, file("Is Friday really safe?"), "utf-8");
  await expect(card("Is Friday really safe?")).toHaveCount(1, { timeout: 15_000 });
  await expect(question).toHaveCount(0);
  await expect(inClosedList).toHaveCount(1);
  await expect(card("Reads well.")).toBeHidden();
});
