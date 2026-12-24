import { expect, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openSettingsViaBrandMenu,
} from "./helpers";

// A hand-wrapped Markdown paragraph draws joined, and shows its line ends with
// Settings > Editor > "Show line breaks inside paragraphs". Typing beside a
// line end keeps it in the file: the browser alone would write a space there.

const LINES = "wrapped by hand\nat a narrow\ncolumn";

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

test("hand-wrapped lines join, or show with the setting, and stay in the file", async ({
  page,
}) => {
  const filePath = path.join(tmpDir, "wrapped.md");
  fs.writeFileSync(filePath, `${LINES}\n`);
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  const paragraph = page.locator(".tandem-editor p").first();
  await expect(paragraph).toHaveText(LINES, { useInnerText: false });
  const height = async () => (await paragraph.boundingBox())?.height ?? 0;
  const joined = await height();

  await openSettingsViaBrandMenu(page);
  await page.locator("[data-testid='settings-modal-tab-editor']").click();
  const toggle = page.locator("[data-testid='editor-show-soft-breaks'] input");
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect.poll(height).toBeCloseTo(joined * 3, 0);
  await toggle.uncheck();
  await expect.poll(height).toBeCloseTo(joined, 0);
  await page.locator("[data-testid='settings-modal-close-btn']").click();

  // The caret just after the first line end, set as a click there would.
  await paragraph.click();
  await paragraph.evaluate((el) => {
    const mark = el.querySelector(".tandem-soft-wrap") as Element;
    getSelection()?.collapse(mark.nextSibling, 0);
  });
  await page.keyboard.type("X  Y ", { delay: 20 });
  await expect
    .poll(() => paragraph.evaluate((el) => el.textContent))
    .toBe("wrapped by hand\nX  Y at a narrow\ncolumn");
  await mcp.callTool("tandem_save", {});
  expect(fs.readFileSync(filePath, "utf-8")).toBe("wrapped by hand\nX  Y at a narrow\ncolumn\n");
});
