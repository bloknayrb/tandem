import { expect, type Page, test } from "@playwright/test";
import { API_ACP_MANAGED_AGENT } from "../../src/shared/acp/contract";
import { openSettingsViaBrandMenu } from "./helpers";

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
});
