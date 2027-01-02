/**
 * The caret around a form field at the end of a line, and a letter typed right
 * before one, through the real save.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

let mcp: McpTestClient;
let tmpDir: string;
let filePath: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir();
  filePath = path.join(tmpDir, "form.pmd");
  fs.copyFileSync(path.join(import.meta.dirname, "../fixtures/pmd/form.pmd"), filePath);
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test.setTimeout(60_000);

/** The file's last paragraph (not the whole file, whose fonts would fill a failure's message). */
const lastLine = () => /^Tell us what.*$/m.exec(fs.readFileSync(filePath, "utf-8"))?.[0];
const line = (page: Page) => page.locator(".tiptap p").filter({ hasText: "Tell us what" }).first();

async function open(page: Page) {
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(line(page)).toBeVisible({ timeout: 15_000 });
  await line(page).click({ position: { x: 20, y: 8 } });
}

test("End goes past a field that ends the line", async ({ page }) => {
  await open(page);
  await page.keyboard.press("End");
  await page.keyboard.type(" Thanks");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(lastLine).toBe("Tell us what we should know: :field{name=notes .wide} Thanks");
});

test("a letter typed right before a field leaves it a field", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Tell us what we should know: ".length; i++) {
    await page.keyboard.press("ArrowRight");
  }
  await page.keyboard.type("here:");
  await page.keyboard.press("ControlOrMeta+s");
  await expect
    .poll(lastLine)
    .toBe("Tell us what we should know: here&#x3A;:field{name=notes .wide}");
});

/**
 * The browser says that the caret moved up to a frame after a key moved it. What a
 * `.pmd`'s style and form say arrives on its own time, and drawing it in between
 * put the caret back. The reply here moves the caret as it arrives, so that the two
 * always meet.
 */
test("the caret stays where a key just put it when the page data arrives", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Home");
  const caret = () => page.evaluate(() => getSelection()?.anchorOffset);
  await expect.poll(caret).toBe(0);
  await page.evaluate(() => {
    const real = window.fetch;
    window.fetch = async (...args) => {
      const res = await real(...args);
      if (!String(args[0]).includes("/api/pmd/view")) return res;
      const data = await res.json();
      data.form["full-name"] = "Arrived";
      const json = async () => {
        for (let i = 0; i < 5; i++) getSelection()?.modify("move", "forward", "character");
        return data;
      };
      return { ok: true, json } as Response;
    };
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.locator('[data-pmd-field="full-name"]')).toHaveText("Arrived");
  expect(await caret()).toBe(5);
});
