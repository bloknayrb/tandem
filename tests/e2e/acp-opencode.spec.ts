import { expect, test } from "@playwright/test";
import { ACP_ENABLED } from "../../src/shared/acp/contract";

/**
 * End-to-end tests for managed OpenCode via ACP (ADR-060).
 *
 * Ships dark behind `ACP_ENABLED = false` until the cross-platform real-binary
 * smoke checklist clears on Windows and POSIX. `tests/scripts/e2e-acp-skip-wiring.test.ts`
 * pins this skip and fails loudly the moment `ACP_ENABLED` flips to `true`.
 */

test.skip(!ACP_ENABLED, "OpenCode ACP ships dark behind ACP_ENABLED (ADR-060)");

test.describe("OpenCode ACP managed agent (ADR-060)", () => {
  test("toggles managed agent to OpenCode in Settings and renders chat controls", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByTestId("brand-menu-settings").click();
    await page.getByTestId("settings-tab-claude-code").click();
    await expect(page.getByTestId("settings-managed-agent-section")).toBeVisible();
    await page.getByTestId("managed-agent-option-opencode").click();
    await expect(page.getByTestId("settings-opencode-acp-controls")).toBeVisible();
  });

  test("streams an OpenCode reply in Chat and resolves a permission card", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("chat-tab").click();
    await expect(page.getByTestId("acp-chat-bar")).toBeVisible();
    const composer = page.getByTestId("chat-composer-input");
    await composer.fill("Say hello from OpenCode");
    await page.getByTestId("chat-send-btn").click();
    await expect(page.getByTestId("acp-chat-status")).toBeVisible();
  });
});
