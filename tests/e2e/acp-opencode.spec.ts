import { expect, type Page, test } from "@playwright/test";
import path from "path";
import { API_ACP_MANAGED_AGENT } from "../../src/shared/acp/contract";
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
