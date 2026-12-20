import { expect, type Page, test } from "@playwright/test";

/**
 * The Console theme easter egg, end to end: seven clicks on the brand mark
 * reveal the Console swatch, choosing it applies `data-theme="console"`, and
 * the choice survives a reload. Unit specs cover the counter's edges
 * (tests/client/console-unlock.svelte.test.ts); this is the only place the
 * real title bar, the brand menu's outside-click dismissal and the theme
 * effect run together.
 *
 * Every click from the second on closes the menu (mousedown outside the
 * popover) and reopens it, so the menu is open after any number of clicks.
 * Nothing here asserts an open/closed parity.
 */

test.describe.configure({ timeout: 90_000 });

const BRAND = "[data-testid='titlebar-brand-menu']";
const CONSOLE_SWATCH = "[data-testid='brand-menu-theme-console']";

async function boot(page: Page) {
  await page.goto("/");
  await page.locator(BRAND).waitFor({ state: "visible", timeout: 15_000 });
}

test("seven brand-mark clicks unlock Console, and choosing it applies the theme", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(() => {
    localStorage.removeItem("tandem:console-unlocked");
  });

  await page.locator(BRAND).click();
  await expect(page.locator(CONSOLE_SWATCH)).toHaveCount(0);
  await page.keyboard.press("Escape");

  for (let i = 0; i < 7; i++) await page.locator(BRAND).click();

  // The toast and its live-region announcement both carry the text.
  await expect(page.getByText("Console theme unlocked.", { exact: false }).first()).toBeVisible();
  await expect(page.locator(CONSOLE_SWATCH)).toBeVisible();
  await page.locator(CONSOLE_SWATCH).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "console");

  await page.reload();
  await page.locator(BRAND).waitFor({ state: "visible", timeout: 15_000 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "console");
  await page.locator(BRAND).click();
  await expect(page.locator(CONSOLE_SWATCH)).toHaveAttribute("aria-checked", "true");
});
