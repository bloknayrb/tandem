/** The user, in the real editor. */
import type { Page } from "@playwright/test";
import {
  openAnnotatePopup,
  openChat,
  selectTextStable,
  setRailVisible,
  submitAnnotation,
  switchToAnnotationsTab,
} from "../../tests/e2e/helpers.js";

const paragraph = (page: Page, text: string) =>
  page.locator(".tiptap p", { hasText: text }).first();

export async function commentOn(page: Page, inParagraph: string, text: string): Promise<void> {
  // A card from an earlier comment can still be settling, which drops the selection.
  for (let tries = 1; ; tries++) {
    await selectTextStable(paragraph(page, inParagraph));
    const opened = await openAnnotatePopup(page).then(
      () => true,
      (err: unknown) => {
        if (tries === 3) throw err;
        return false;
      },
    );
    if (opened) break;
    await paragraph(page, inParagraph).click();
  }
  await page.locator("[data-testid='popup-annotation-input']").fill(text);
  await submitAnnotation(page, "comment");
}

export async function chat(page: Page, text: string): Promise<void> {
  await openChat(page);
  const box = page.locator("[data-testid='chat-composer-input']");
  await box.fill(text);
  await box.press("Enter");
}

export async function replyInThread(page: Page, commentId: string, text: string): Promise<void> {
  await switchToAnnotationsTab(page);
  await page.locator(`[data-testid='reply-btn-${commentId}']`).click();
  await page.locator(`[data-testid='reply-input-${commentId}']`).fill(text);
  await page.locator(`[data-testid='reply-send-btn-${commentId}']`).click();
}

/** Accept Claude's suggestion. False if it left none. */
export async function acceptSuggestion(page: Page): Promise<boolean> {
  await switchToAnnotationsTab(page);
  const button = page.locator("[data-testid^='accept-btn-'], [data-testid^='accept-reply-btn-']");
  const there = await button
    .first()
    .waitFor({ timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
  if (there) await button.first().click();
  return there;
}

export async function goSolo(page: Page): Promise<void> {
  await page.locator("[data-testid='mode-solo-btn']").click();
  // Solo folds the side panels away, and the chat box with them.
  await page.waitForTimeout(1_000);
  await setRailVisible(page, "right", true);
}

export async function putCaret(page: Page, inParagraph: string, at: "Home" | "End") {
  await paragraph(page, inParagraph).click();
  await page.keyboard.press(at);
}
