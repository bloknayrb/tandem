import { expect, type Page, test } from "@playwright/test";
import path from "path";
import type { ToolResponse } from "../../src/shared/types";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  switchToAnnotationsTab,
} from "./helpers";

/**
 * Auto-dismiss on deleted text, end to end: the user deletes the whole text an
 * annotation covers, the record turns dismissed with `dismissReason:
 * "text-deleted"` and the card says "text deleted"; Ctrl+Z brings the text back
 * and the record returns to pending. The unit suite
 * (`tests/client/annotation-auto-dismiss.test.ts`) covers the decision rules;
 * this proves the extension is registered in the real editor and that a real
 * keyboard deletion and undo reach it.
 */

let mcp: McpTestClient;
let tmpDir: string;

// sample.md flat text: "# Test Document\n" (16 chars) then the paragraph
// "This is the first paragraph of the test document." — "first paragraph" is
// 12 characters into it.
const TARGET = "first paragraph";
const TARGET_FROM = 16 + 12;
const TARGET_TO = TARGET_FROM + TARGET.length;

type AnnotationsData = {
  annotations: Array<{ id: string; status: string; dismissReason?: string }>;
};

async function readAnnotation(id: string) {
  const resp = (await mcp.callTool("tandem_getAnnotations", {})) as ToolResponse<AnnotationsData>;
  if (resp.error !== false) throw new Error("tandem_getAnnotations returned an error envelope");
  return resp.data.annotations.find((a) => a.id === id);
}

/** Put the DOM selection exactly over `text` inside the editor, and wait for it to hold. */
async function selectExactText(page: Page, text: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(async (needle) => {
          const root = document.querySelector(".tiptap");
          if (!root) return false;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const at = n.textContent?.indexOf(needle) ?? -1;
            if (at < 0) continue;
            const range = document.createRange();
            range.setStart(n, at);
            range.setEnd(n, at + needle.length);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            // Outlast ProseMirror's deferred flush (see selectTextStable).
            await new Promise((resolve) => setTimeout(resolve, 25));
            return window.getSelection()?.toString() === needle;
          }
          return false;
        }, text),
      { timeout: 5_000, message: `could not select "${text}" in the editor` },
    )
    .toBe(true);
}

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

test("deleting an annotation's text dismisses it, and Ctrl+Z restores it", async ({ page }) => {
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  const created = (await mcp.callTool("tandem_comment", {
    from: TARGET_FROM,
    to: TARGET_TO,
    text: "Is this the right word?",
    textSnapshot: TARGET,
  })) as ToolResponse<{ annotationId: string }>;
  if (created.error !== false) throw new Error("tandem_comment returned an error envelope");
  const id = created.data.annotationId;
  if (!id) throw new Error("tandem_comment returned no annotation id");

  await page.goto("/");
  const editor = page.locator(".tiptap");
  await expect(editor).toContainText(TARGET, { timeout: 10_000 });
  await switchToAnnotationsTab(page);
  // `:not([inert])`: a card leaving one section stays in the DOM, inert, while its exit animation runs.
  const card = page.locator(`[data-testid='annotation-card-${id}']:not([inert])`);
  await expect(card).toBeVisible({ timeout: 10_000 });

  await editor.click();
  await selectExactText(page, TARGET);
  await page.keyboard.press("Backspace");
  await expect(editor).not.toContainText(TARGET);

  await expect
    .poll(async () => readAnnotation(id), { timeout: 5_000 })
    .toMatchObject({ status: "dismissed", dismissReason: "text-deleted" });
  // A dismissed card folds into the resolved section; open it to read the label.
  const resolved = page.locator("summary", { hasText: "1 resolved" });
  await expect(resolved).toBeVisible({ timeout: 5_000 });
  await resolved.click();
  await expect(card).toContainText("text deleted");

  await editor.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toContainText(TARGET, { timeout: 5_000 });
  await expect
    .poll(async () => readAnnotation(id), { timeout: 5_000 })
    .toMatchObject({
      status: "pending",
    });
  expect((await readAnnotation(id))?.dismissReason).toBeUndefined();
  await expect(page.locator(`[data-testid='dismiss-btn-${id}']`)).toBeVisible({ timeout: 5_000 });
});
