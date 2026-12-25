/**
 * Copy and paste in a real browser, down to the saved file.
 *
 * The unit tests read the same payloads through happy-dom, which has its own HTML
 * parser and no clipboard. This is the check that the browser agrees.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { CLIPBOARD_PAYLOADS, type ClipboardPayload } from "../helpers/clipboard-payloads";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

let mcp: McpTestClient;
let dir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = createFixtureDir();
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

async function open(page: Page, name: string, content: string, first: string): Promise<string> {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  await mcp.callTool("tandem_open", { filePath: file });
  if (page.url() === "about:blank") await page.goto("/");
  await expect(page.locator(".tandem-editor:visible")).toContainText(first);
  return file;
}

/** The file once saved; polls because an edit reaches the server on its own time. */
const savedFile = (file: string) => async (): Promise<string> => {
  await mcp.callTool("tandem_save", {});
  return fs.readFileSync(file, "utf-8");
};

function pasteEvent(el: Element, { into, at, html, text, other }: ClipboardPayload): void {
  // biome-ignore lint/suspicious/noExplicitAny: Tiptap leaves the editor on its element
  const { editor } = el as any;
  editor.commands.setContent(into ?? "<p></p>");
  editor.commands.setTextSelection(at ?? editor.state.doc.content.size - 1);
  const data = new DataTransfer();
  if (html) data.setData("text/html", html);
  if (text) data.setData("text/plain", text);
  for (const [type, value] of Object.entries(other ?? {})) data.setData(type, value);
  el.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
  );
}

/**
 * Tauri puts a nonce in the desktop app's `style-src`, and with one there browsers
 * ignore its `'unsafe-inline'`: a `style` attribute in parsed HTML has no effect.
 */
async function useDesktopPolicy(page: Page): Promise<void> {
  await page.evaluate(() => {
    const meta = document.createElement("meta");
    meta.httpEquiv = "Content-Security-Policy";
    meta.content = "style-src-attr 'none'";
    document.head.append(meta);
    const probe = document.createElement("div");
    probe.innerHTML = '<i style="color: red"></i>';
    if (probe.querySelector("i")?.style.color) throw new Error("the policy is not in force");
  });
}

for (const desktop of [false, true]) {
  test(`what other programs put on the clipboard saves as clean Markdown${desktop ? " under the desktop app's policy" : ""}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const file = await open(page, "paste.md", "start\n", "start");
    if (desktop) await useDesktopPolicy(page);
    for (const payload of CLIPBOARD_PAYLOADS) {
      await page.locator(".tandem-editor:visible").evaluate(pasteEvent, payload);
      await expect.soft
        .poll(savedFile(file), { message: payload.name, intervals: [50, 100, 200], timeout: 4000 })
        .toBe(payload.md);
    }
  });
}

test("HTML that only a browser's parser lets through still pastes, and soon", async ({ page }) => {
  const file = await open(page, "odd.md", "start\n", "start");
  const editor = page.locator(".tandem-editor:visible");
  await editor.evaluate(pasteEvent, {
    name: "",
    html: "<table><tr><td =x>a</td><td>b</td></tr></table>",
    text: "a b",
    md: "",
  });
  await expect.poll(savedFile(file)).toBe("| a | b |\n| - | - |\n");

  // Each took from 4 to more than 20 seconds before the passes were bounded.
  const floods = [
    `<p>${"<span>".repeat(400)}${"a<br><br>".repeat(2000)}</p>`,
    `<p>${"<img src=x.png> ".repeat(4000)}t</p>`,
    `<p>a${"<br> ".repeat(16_000)}</p>`,
    `<p>a${"<br> ".repeat(16_000)}<img src=x.png>${"<br> ".repeat(16_000)}b</p>`,
    `<ul><li aria-level=1>a</li></ul>${"<br> ".repeat(16_000)}<ul><li aria-level=2>b</li></ul>`,
    Array.from({ length: 4000 }, (_, i) => `<ul><li aria-level=${i + 1}>x</li></ul>`).join(""),
    Array.from({ length: 4000 }, (_, i) => `<p style='mso-list:l0 level${i} lfo1'>x</p>`).join(""),
  ];
  for (const [i, html] of floods.entries()) {
    const started = Date.now();
    await editor.evaluate(pasteEvent, { name: "", html, md: "" });
    expect.soft(Date.now() - started, `flood ${i}`).toBeLessThan(3000);
  }
});

const FILE = `---
title: T
---

# Title

Text with note[^1] and <kbd>K</kbd>.

- [ ] todo
- [x] done

<details>
<summary>S</summary>
</details>

| A | B |
| :- | -: |
| 1 | 2 |

[^1]: The note.
`;

test("Ctrl+C and Ctrl+V carry a file into another tab unchanged", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, "from.md", FILE, "The note.");
  const editor = page.locator(".tandem-editor:visible");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("- [ ] todo\n- [x] done\n");
  expect(text).toContain("A\tB\n1\t2");

  const file = await open(page, "to.md", "old words\n", "old words");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(savedFile(file)).toBe(FILE);

  // Into a plain-text file the same copy goes as text, line for line.
  const plain = await open(page, "to.txt", "old text\n", "old text");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(savedFile(plain)).toContain("- [ ] todo\n- [x] done\n");
});
