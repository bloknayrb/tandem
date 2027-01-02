import path from "node:path";
import { type CDPSession, expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  EDITOR_CONTEXT_MENU_ITEMS,
  McpTestClient,
  standInForDesktopShell,
} from "./helpers";

/**
 * Long presses the browser makes itself: it selects the word, starts the drag, and asks
 * for the menu. Only a mouse turned into a finger does that from a script; held
 * `dispatchTouchEvent` and `synthesizeTapGesture` don't. This is Linux, which asks for the
 * menu while the finger is down. Windows, where Tandem draws the editor's menu, asks on
 * the lift, so the request is kept back until then.
 */

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async ({ page }) => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await standInForDesktopShell(page, {
    context_menu_items: EDITOR_CONTEXT_MENU_ITEMS,
    tab_context_menu_items: [{ type: "item", id: "ctx:tab:close", label: "Close", enabled: true }],
  });
  await page.addInitScript(() => {
    let down = false;
    let asked: MouseEvent | null = null;
    window.addEventListener("pointerdown", () => (down = true), true);
    window.addEventListener(
      "contextmenu",
      (e) => {
        if (!down) return; // where a drag was stopped first, it comes late here too
        e.stopImmediatePropagation();
        e.preventDefault();
        asked = e;
      },
      true,
    );
    window.addEventListener("pointerup", () => {
      down = false;
      const e = asked;
      asked = null;
      if (e) setTimeout(() => e.target?.dispatchEvent(new PointerEvent("contextmenu", e)));
    });
  });
  await page.goto("/");
  await expect(page.locator(".tandem-editor")).toContainText("first paragraph", {
    timeout: 15_000,
  });
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

/** Turns this page's mouse into a finger, and not back. */
async function finger(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await cdp.send("Emulation.setEmitTouchEventsForMouse", { enabled: true });
  return cdp;
}

async function longPress(page: Page, cdp: CDPSession, x: number, y: number) {
  const at = { x, y, button: "left", clickCount: 1 } as const;
  // A press that became a long one is never answered, so don't wait for an answer.
  const send = (type: "mousePressed" | "mouseReleased") =>
    void cdp.send("Input.dispatchMouseEvent", { type, ...at }).catch(() => {});
  send("mousePressed");
  await page.waitForTimeout(1000);
  send("mouseReleased");
}

const selected = (page: Page) => page.evaluate(() => getSelection()?.toString());

test("holding a finger on a word, selected or not, brings the popup and the menu", async ({
  page,
}) => {
  const p = (await page.locator(".tandem-editor p").first().boundingBox())!;
  const at = [p.x + 60, p.y + 12] as const;
  const menu = page.getByTestId("context-menu");
  const popup = page.getByTestId("selection-popup");
  const cdp = await finger(page);
  for (const press of ["unselected", "selected"]) {
    await longPress(page, cdp, ...at);
    await expect(menu, press).toBeVisible();
    await expect(menu).toHaveClass(/is-touch/);
    await expect(popup).toHaveCount(1);
    await expect(popup).toHaveClass(/is-touch/);
    expect(await selected(page)).toMatch(/^\w+ ?$/);
    const [above, below] = [(await popup.boundingBox())!, (await menu.boundingBox())!];
    expect(above.y + above.height).toBeLessThan(below.y);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
});

test("holding a finger on a tab brings its menu", async ({ page }) => {
  const tab = (await page.locator(".tab-flip").first().boundingBox())!;
  await longPress(page, await finger(page), tab.x + tab.width / 2, tab.y + tab.height / 2);
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.locator("[data-lifted='true']")).toHaveCount(0);
});
