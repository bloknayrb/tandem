import { expect, type Page, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import { E2E_MCP_PORT } from "../../scripts/test-ports";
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

/** What each message's pushed event says is selected, by message text. */
async function collectPushed(page: Page): Promise<() => Promise<Record<string, string | null>>> {
  await page.evaluate(
    (url) =>
      new Promise<void>((resolve) => {
        const pushed: Record<string, string | null> = {};
        (window as unknown as { __pushed: typeof pushed }).__pushed = pushed;
        const source = new EventSource(url);
        source.onopen = () => resolve();
        source.onmessage = (e: MessageEvent) => {
          const event = JSON.parse(e.data);
          if (event.type !== "chat:message") return;
          pushed[event.payload.text] = event.payload.selection?.selectedText ?? null;
        };
      }),
    `http://127.0.0.1:${E2E_MCP_PORT}/api/events`,
  );
  return () =>
    page.evaluate(
      () => (window as unknown as { __pushed: Record<string, string | null> }).__pushed,
    );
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
  const pushed = await collectPushed(page);
  await composer(page).fill("about this?");
  await selectTextStable(page.locator(".tiptap p").nth(0));
  await page.getByTestId("chat-send-btn").click();
  await expect(composer(page)).toHaveValue("");

  await selectTextStable(page.locator(".tiptap p").nth(1));
  await composer(page).click();
  // Long enough for the server to have noted the selection itself.
  await page.waitForTimeout(1_500);
  await page.getByTestId("chat-quote-remove").click();
  await expect(page.getByTestId("chat-quote")).toHaveCount(0);
  await send(page, "never mind");

  await expect.poll(quotes).toEqual({ "about this?": "Short passage here.", "never mind": null });
  expect(await pushed()).toEqual({ "about this?": "Short passage here.", "never mind": null });
});

test("a selection made after the quote was taken is still there to ask about", async ({ page }) => {
  await page.getByTestId("chat-tab").click();
  await selectTextStable(page.locator(".tiptap p").nth(0));
  await composer(page).click();
  await composer(page).fill("one");
  await selectTextStable(page.locator(".tiptap p").nth(1));
  await page.getByTestId("chat-send-btn").click();
  await expect(composer(page)).toHaveValue("");
  await composer(page).click();
  await expect(page.getByTestId("chat-quote")).toContainText("Sentence number 1");
  await send(page, "two");
  await send(page, "three");
  await expect.poll(quotes).toEqual({ one: "Short passage here.", two: PARAGRAPH, three: null });
});
