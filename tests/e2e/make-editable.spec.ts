import { expect, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import { E2E_MCP_PORT } from "../../scripts/test-ports.js";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

/** #1590: the status bar's way out of "Review Only". */
test.setTimeout(60_000);

const MCP_BASE = `http://127.0.0.1:${E2E_MCP_PORT}`;

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("a read-only file becomes editable and its edits reach the disk", async ({ page }) => {
  const file = path.join(tmpDir, "locked.md");
  fs.writeFileSync(file, "Locked text.\n", "utf8");
  await page.goto("/");
  const opened = await page.request.post(`${MCP_BASE}/api/open`, {
    data: { filePath: file, readOnly: true },
  });
  expect(opened.ok()).toBe(true);

  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("Locked text.");
  await expect(editor).toHaveAttribute("contenteditable", "false");

  await expect(page.getByRole("button", { name: /^Bold/ }).first()).toBeDisabled();

  const button = page.getByTestId("make-editable-btn");
  await expect(button).toHaveText("Make editable");
  await button.click();
  await expect(button).toHaveCount(0);
  await expect(page.getByText("Review Only")).toHaveCount(0);
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await expect(page.locator(".toast-card")).toContainText("You can edit locked.md now.");

  await expect(page.getByRole("button", { name: /^Bold/ }).first()).toBeEnabled();
  // No click: the editor has the focus the button had.
  await page.keyboard.press("End");
  await page.keyboard.type(" Typed.");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => fs.readFileSync(file, "utf8")).toBe("Locked text. Typed.\n");
});

test("an uploaded file opens as an editable copy, and stays read-only itself", async ({ page }) => {
  await page.goto("/");
  const uploaded = await page.request.post(`${MCP_BASE}/api/upload`, {
    data: { fileName: "dropped.md", content: "Dropped text.\n" },
  });
  expect(uploaded.ok()).toBe(true);
  const id = (await uploaded.json()).data.documentId as string;

  const button = page.getByTestId("make-editable-btn");
  await expect(button).toHaveText("Edit a copy");
  await button.click();

  const editor = page.locator(".tandem-editor");
  await expect(button).toHaveCount(0);
  await expect(editor).toContainText("Dropped text.");
  await expect(editor).toHaveAttribute("contenteditable", "true");

  await page.getByTestId(`tab-${id}`).click();
  await expect(button).toHaveText("Edit a copy");
});
