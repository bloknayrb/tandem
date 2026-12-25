import path from "node:path";
import { expect, test } from "@playwright/test";
import { E2E_WS_PORT } from "../../scripts/test-ports";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openAnnotatePopup,
  selectTextStable,
  submitAnnotation,
  switchToAnnotationsTab,
} from "./helpers";

/** #1134: a comment written while Tandem's server can't be reached. */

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

test("says it isn't saved, asks before a reload, and is sent once the server is back", async ({
  page,
}) => {
  test.setTimeout(90_000); // the reconnect backs off to 30 s
  const open = new Set<{ close: () => Promise<void> }>();
  let reachable = true;
  await page.routeWebSocket(new RegExp(`:${E2E_WS_PORT}`), async (ws) => {
    if (!reachable) return ws.close();
    ws.connectToServer();
    open.add(ws);
  });
  await page.goto("/");
  const editor = page.locator(".tandem-editor");
  await expect(editor).toContainText("first paragraph", { timeout: 15_000 });
  await switchToAnnotationsTab(page);

  reachable = false;
  await Promise.all([...open].map((ws) => ws.close()));

  await selectTextStable(editor.locator("p").first());
  await openAnnotatePopup(page);
  await page.getByTestId("popup-annotation-input").fill("Written while down");
  await submitAnnotation(page, "comment");
  const pill = page.locator("[data-testid^='annotation-unsaved-pill-']").first();
  await expect(pill).toBeVisible();

  // Asked of the page, not by reloading: Playwright stays stuck on a reload the
  // dialog refused.
  const asksFirst = () =>
    page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  expect(await asksFirst()).toBe(true);

  reachable = true;
  await expect(pill).toHaveCount(0, { timeout: 45_000 });
  expect(await asksFirst()).toBe(false);
  const answer = (await mcp.callTool("tandem_getAnnotations", {})) as {
    data: { annotations: { content: string }[] };
  };
  expect(answer.data.annotations.map((a) => a.content)).toEqual(["Written while down"]);
});
