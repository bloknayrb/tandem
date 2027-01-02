import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { E2E_APP_DATA_DIR } from "../../scripts/e2e-paths";
import { E2E_MCP_PORT, E2E_WS_PORT } from "../../scripts/test-ports";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openChat,
  selectTextStable,
} from "./helpers";

/** Typing while a document is not there yet, or while the server restarts under it. */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

const WS = new RegExp(`:${E2E_WS_PORT}`);
/** As long as a real generation id, so it can stand in for one inside a frame. */
const OTHER_RUN = "00000000-0000-4000-8000-000000000000";

/**
 * A restart as the window sees one: it was given another run's generation id, and
 * the harness's server refuses it from `restart()` on. Until then the frames that
 * carry it are given the real one.
 */
async function serverThatRestarts(page: Page): Promise<{ restart: () => Promise<void> }> {
  const info = (await (await fetch(`http://127.0.0.1:${E2E_MCP_PORT}/api/info`)).json()) as {
    generationId: string;
  };
  let restarted = false;
  const open = new Set<{ close: () => Promise<void> }>();
  await page.route("**/api/info", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (!restarted) body.generationId = OTHER_RUN;
    await route.fulfill({ response, json: body });
  });
  await page.routeWebSocket(WS, (ws) => {
    open.add(ws);
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (restarted || typeof message === "string") return server.send(message);
      const at = message.indexOf(OTHER_RUN);
      if (at >= 0) message.write(info.generationId, at, "latin1");
      server.send(message);
    });
    // As far away as a server on this computer gets, and slow enough to type into.
    server.onMessage((message) => {
      setTimeout(() => ws.send(message), 60);
    });
  });
  return {
    restart: async () => {
      restarted = true;
      const old = [...open];
      open.clear();
      await Promise.all(old.map((ws) => ws.close()));
    },
  };
}

/** Every "unsaved edits" copy in Version history, other tests' included. */
function keptCopies(): string[] {
  return fs
    .readdirSync(E2E_APP_DATA_DIR, { recursive: true, encoding: "utf-8" })
    .filter((name) => name.endsWith("-unsaved.md"));
}

test("what is typed before a document has arrived does not get into it", async ({ page }) => {
  let sockets = 0;
  await page.routeWebSocket(WS, (ws) => {
    const server = ws.connectToServer();
    const delay = sockets++ === 0 ? 0 : 2000; // the control room's comes first
    server.onMessage((message) => {
      setTimeout(() => ws.send(message), delay);
    });
  });
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toBeFocused({ timeout: 15_000 });
  await page.keyboard.type("TYPED EARLY");
  await expect(editor).toHaveText("");
  await expect(editor).toContainText("first paragraph", { timeout: 15_000 });
  await page.keyboard.type("After. ");
  await expect(editor).toContainText("After. Test Document");
  await expect(editor).not.toContainText("TYPED EARLY");
});

test("what is typed at once into a new scratchpad is kept", async ({ page }) => {
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("first paragraph", { timeout: 15_000 });
  await page.routeWebSocket(WS, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      setTimeout(() => ws.send(message), 1000);
    });
  });
  await mcp.callTool("tandem_scratchpad", {});
  await expect(editor).not.toContainText("first paragraph");
  await expect(editor).toBeFocused();
  await page.keyboard.type("One lines");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Two");
  await expect(editor.locator("p")).toHaveText(["One line", "Two"], { timeout: 10_000 });
});

test("a sentence typed through a server restart goes on where it was", async ({ page }) => {
  test.setTimeout(60_000);
  const server = await serverThatRestarts(page);
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("first paragraph", { timeout: 15_000 });
  const earlier = new Set(keptCopies());
  const blocks = await editor.locator("> *").count();
  const first = editor.locator("p").first();
  await first.click();
  await page.keyboard.press("End");
  const before = (await first.textContent()) ?? "";

  const letters = Array.from({ length: 90 }, (_, i) => `${i}`.padStart(2, "0")).join(" ");
  const typing = page.keyboard.type(letters, { delay: 25 });
  await page.waitForTimeout(700);
  await server.restart();
  await typing;

  await expect(editor).toBeFocused();
  await expect(editor.locator("> *")).toHaveCount(blocks);
  const inDocument = ((await first.textContent()) ?? "").slice(before.length);
  const added = () => keptCopies().filter((name) => !earlier.has(name));
  await expect.poll(() => added().length).toBe(1);
  const kept = fs.readFileSync(path.join(E2E_APP_DATA_DIR, added()[0]), "utf-8");
  // What the kept copy ends with is where the document takes the sentence up again.
  const typedInCopy = kept.split("\n").find((line) => line.startsWith(before)) ?? "";
  // Markdown writes a space that ends a line as `&#x20;`.
  const upToSwap = typedInCopy.slice(before.length).replace("&#x20;", " ");
  expect(letters.slice(0, upToSwap.length)).toBe(upToSwap);
  expect(upToSwap.length).toBeGreaterThan(30);
  const after = letters.slice(upToSwap.length);
  expect(after.length).toBeGreaterThan(30);
  expect(inDocument.slice(-after.length)).toBe(after);
  expect(letters.startsWith(inDocument.slice(0, -after.length))).toBe(true);
});

test("a server restart leaves the cursor and the focus where they are", async ({ page }) => {
  const server = await serverThatRestarts(page);
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("Section One", { timeout: 15_000 });
  await editor.locator("p").nth(1).click();
  await page.keyboard.press("Home");
  const swapped = page.waitForEvent("console", (m) => m.text().includes("Server restarted"));
  await server.restart();
  await swapped;
  await page.keyboard.type("Here: ");
  await expect(editor.locator("p").nth(1)).toHaveText(/^Here: Content in section one/);
});

test("a server restart does not take the focus from the chat", async ({ page }) => {
  const server = await serverThatRestarts(page);
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText("Section One", { timeout: 15_000 });
  await openChat(page);
  const chat = page.getByTestId("chat-composer-input");
  await chat.click();
  const swapped = page.waitForEvent("console", (m) => m.text().includes("Server restarted"));
  await server.restart();
  await swapped;
  await page.keyboard.type("hello");
  await expect(chat).toHaveValue("hello");
});

test("a quote waiting above the chat box stays through a server restart", async ({ page }) => {
  test.setTimeout(60_000);
  const server = await serverThatRestarts(page);
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("first paragraph", { timeout: 15_000 });
  await openChat(page);
  await selectTextStable(editor.locator("p").first());
  await page.getByTestId("chat-composer-input").click();
  await expect(page.getByTestId("chat-quote")).toContainText("first paragraph");

  const stale = await editor.elementHandle();
  await server.restart();
  await expect.poll(() => stale?.evaluate((el) => el.isConnected), { timeout: 30_000 }).toBe(false);
  await expect(editor).toContainText("first paragraph", { timeout: 15_000 });
  await expect(page.getByTestId("chat-quote")).toContainText("first paragraph");
});
