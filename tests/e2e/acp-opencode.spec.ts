import { expect, type Page, test } from "@playwright/test";
import path from "path";
import {
  type AcpPermissionField,
  API_ACP_MANAGED_AGENT,
  API_ACP_PERMISSIONS_STREAM,
} from "../../src/shared/acp/contract";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  openAnnotatePopup,
  openSettingsViaBrandMenu,
  selectTextStable,
} from "./helpers";

/**
 * Choosing the OpenCode that Tandem runs (ADR-060). No OpenCode is installed
 * here, so these cover the choice and what the user is told, not a real turn;
 * `tests/server/acp/` runs turns against a stand-in agent.
 */

async function openAgentSettings(page: Page): Promise<void> {
  await page.goto("/");
  await openSettingsViaBrandMenu(page);
  await page.getByTestId("settings-modal-tab-claude-code").click();
  await expect(page.getByTestId("settings-managed-agent-section")).toBeVisible();
}

async function pick(page: Page, agent: "claude" | "opencode"): Promise<void> {
  const saved = page.waitForResponse(
    (r) => r.url().endsWith(API_ACP_MANAGED_AGENT) && r.request().method() === "POST",
  );
  await page.getByTestId(`managed-agent-option-${agent}`).click();
  expect((await saved).ok()).toBe(true);
}

/** Put a card on screen, as the server's stream would. */
async function serveCard(page: Page, newText: string): Promise<void> {
  const fields: AcpPermissionField[] = [
    { name: "replaces", value: "Hello" },
    { name: "from", value: "0" },
    { name: "to", value: "5" },
    { name: "newText", value: newText },
    { name: "textSnapshot", value: "Hello" },
  ];
  const card = {
    requestId: "card-1",
    tool: "tandem_edit",
    target: { name: "plan.md", detail: "C:\\Users\\someone\\Documents\\plan.md" },
    fields,
    agentTitle: "tandem_edit",
    digest: "d1",
    options: [
      { optionId: "once", kind: "allow_once" },
      { optionId: "no", kind: "reject_once" },
    ],
    createdAt: Date.now(),
    expiresAt: Date.now() + 120_000,
  };
  await page.route(`**${API_ACP_PERMISSIONS_STREAM}*`, (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      headers: { "Access-Control-Allow-Origin": new URL(page.url()).origin },
      body: `retry: 60000\nevent: permissions\ndata: ${JSON.stringify({ pending: [card], waiting: 0 })}\n\n`,
    }),
  );
  await page.goto("/");
  // It arrives behind the Annotations tab, where it has no height and nobody
  // can read it.
  await expect(page.getByTestId("acp-permission-card")).toBeAttached();
  await expect(page.getByTestId("acp-permission-card")).toBeHidden();
  await page.getByTestId("chat-tab").click();
  await expect(page.getByTestId("acp-permission-card")).toBeVisible();
}

test.describe("OpenCode as the agent Tandem runs (ADR-060)", () => {
  // The choice is kept on disk, and the other specs expect Claude.
  test.afterEach(async ({ page }) => {
    await openAgentSettings(page);
    await pick(page, "claude");
    await expect(page.getByTestId("settings-opencode-acp-controls")).toHaveCount(0);
  });

  test("the choice shows OpenCode's settings and its chat strip", async ({ page }) => {
    await openAgentSettings(page);
    await expect(page.getByTestId("settings-opencode-acp-controls")).toHaveCount(0);
    await pick(page, "opencode");
    await expect(page.getByTestId("settings-opencode-acp-controls")).toBeVisible();

    await page.goto("/");
    await page.getByTestId("chat-tab").click();
    await expect(page.getByTestId("acp-chat-bar")).toBeVisible();
    await expect(page.getByTestId("acp-chat-status")).toBeVisible();
  });

  // Real layout: happy-dom has none, so only here can text end up out of sight.
  test("a one-word change fits on its card, and a long one says to scroll", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openAgentSettings(page);
    await pick(page, "opencode");
    const allow = page.getByTestId("acp-permission-btn-allow");
    const more = page.getByTestId("acp-permission-more");
    const body = page.getByRole("group", { name: "What OpenCode wants to do" });
    const hiddenSideways = () => body.evaluate((el) => el.scrollWidth - el.clientWidth);

    await serveCard(page, "HOWDY");
    expect(await body.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
    await expect(allow).toBeEnabled();
    await expect(more).toHaveCount(0);
    expect(await hiddenSideways()).toBe(0);
    await page.unroute(`**${API_ACP_PERMISSIONS_STREAM}*`);

    // One long word too: a row that ran off to the side would count as read.
    await serveCard(page, `${"unbroken".repeat(60)} ${"and more words ".repeat(40)}`);
    await expect(more).toBeVisible();
    await expect(allow).toHaveAccessibleDescription("Scroll to the end to turn on Allow once.");
    // Past the moment a card needs on screen, it is the reading that is missing.
    await page.waitForTimeout(1_000);
    await expect(allow).toBeDisabled();
    expect(await hiddenSideways()).toBe(0);
    await body.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(allow).toBeEnabled();
    await expect(more).toHaveCount(0);
  });

  test("the comment box says the comment goes to OpenCode", async ({ page }) => {
    const mcp = new McpTestClient();
    const dir = createFixtureDir("sample.md");
    try {
      await mcp.connect();
      await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
      await openAgentSettings(page);
      await pick(page, "opencode");
      await page.goto("/");
      await selectTextStable(page.locator(".tandem-editor p").first());
      await openAnnotatePopup(page);

      const segment = page.getByTestId("popup-comment-submit");
      await expect(segment).toHaveText("OpenCode");
      await expect(segment).toHaveAttribute("title", "Send to OpenCode as an outbound comment");
      await expect(page.getByTestId("popup-annotation-submit")).toHaveAccessibleName(
        "Add — send to OpenCode (Ctrl+Enter)",
      );
    } finally {
      await cleanupAllOpenDocuments(mcp);
      await mcp.close();
      cleanupFixtureDir(dir);
    }
  });
});
