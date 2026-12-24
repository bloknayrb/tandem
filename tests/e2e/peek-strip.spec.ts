import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  setRailVisible,
} from "./helpers";

/** #832: the strip of a closed side panel previews the whole panel. */

const SECTIONS = 24;
const COMMENTS = 14;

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

test("follows the reader through a long document and counts its open comments", async ({
  page,
}) => {
  const filePath = path.join(tmpDir, "long.md");
  const text = Array.from(
    { length: SECTIONS },
    (_, i) => `${i % 4 ? "##" : "#"} Section ${i}\n\n${"Some words to read. ".repeat(40)}\n`,
  ).join("\n");
  writeFileSync(filePath, text);
  await mcp.callTool("tandem_open", { filePath });
  for (let i = 0; i < COMMENTS; i++) {
    await mcp.callTool("tandem_comment", { from: 14 + i, to: 15 + i, text: `Comment ${i}` });
  }

  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText("Section 23", { timeout: 15_000 });
  await setRailVisible(page, "left", false);
  await setRailVisible(page, "right", false);

  const left = page.getByTestId("peek-strip-left");
  const right = page.getByTestId("peek-strip-right");
  const ticks = left.locator(".peek-tick");
  await expect(ticks).toHaveCount(12);
  await page.locator(".editor-scroll").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(ticks.nth(0)).not.toHaveClass(/active/);
  await expect(left.locator(".peek-tick.active")).toHaveCount(1);

  await expect(right.locator(".peek-dot")).toHaveCount(12);
  await expect(right.locator(".peek-count")).toHaveText(String(COMMENTS));

  // The shell shows 14px at rest; nothing in the preview may cross its edge.
  for (const side of ["left", "right"] as const) {
    const strip = page.getByTestId(`peek-strip-${side}`);
    const shell = await page.locator(`.rail-shell-${side}`).boundingBox();
    const marks = strip.locator(".peek-tick, .peek-dot, .peek-count");
    for (const mark of await marks.all()) {
      const box = await mark.boundingBox();
      expect(box && shell && box.x >= shell.x).toBe(true);
      expect(box && shell && box.x + box.width <= shell.x + shell.width).toBe(true);
    }
  }
});
