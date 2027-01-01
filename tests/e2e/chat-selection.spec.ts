import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  clearChat,
  createFixtureDir,
  McpTestClient,
  selectTextStable,
} from "./helpers";

/**
 * What the user selects reaches the AI whole, with the message that asks about
 * it, whether or not the chat was open when they selected it.
 */

const PARAGRAPH = Array.from(
  { length: 12 },
  (_, i) => `Sentence number ${i + 1} of the long paragraph has some words in it.`,
).join(" ");

let mcp: McpTestClient;
let dir: string;
/** Every quote a poll returned so far, by message text: a poll returns each message once. */
let seen: Record<string, string | null>;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  await clearChat("chat-selection");
  seen = {};
  dir = createFixtureDir("sample.md");
  const filePath = path.join(dir, "selection.md");
  fs.writeFileSync(filePath, `# Title\n\nShort passage here.\n\n${PARAGRAPH}\n\nLast.\n`);
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tiptap p").first()).toContainText("Short passage", {
    timeout: 10_000,
  });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

const composer = (page: Page) => page.getByTestId("chat-composer-input");

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
}

async function quotes(): Promise<Record<string, string | null>> {
  const inbox = (await mcp.callTool("tandem_checkInbox")) as {
    data: { chatMessages: Array<{ text: string; anchor?: { textSnapshot: string } }> };
  };
  for (const m of inbox.data.chatMessages) seen[m.text] = m.anchor?.textSnapshot ?? null;
  return seen;
}

test("a long selection made with the chat open goes whole, with one message", async ({ page }) => {
  await page.getByTestId("chat-tab").click();
  await selectTextStable(page.locator(".tiptap p").nth(1));
  await composer(page).click();
  await expect(page.getByTestId("chat-quote")).toContainText("Sentence number 1");

  await send(page, "about this?");
  await expect(page.getByTestId("chat-quote")).toHaveCount(0);
  await send(page, "and another thing");

  await expect.poll(quotes).toEqual({ "about this?": PARAGRAPH, "and another thing": null });
});

test("a selection made after the message was written goes along; a removed quote does not", async ({
  page,
}) => {
  await page.getByTestId("chat-tab").click();
  await composer(page).fill("about this?");
  await selectTextStable(page.locator(".tiptap p").nth(0));
  await page.getByTestId("chat-send-btn").click();
  await expect(composer(page)).toHaveValue("");

  await selectTextStable(page.locator(".tiptap p").nth(1));
  await composer(page).click();
  await page.getByTestId("chat-quote-remove").click();
  await expect(page.getByTestId("chat-quote")).toHaveCount(0);
  await send(page, "never mind");

  await expect.poll(quotes).toEqual({ "about this?": "Short passage here.", "never mind": null });
});
