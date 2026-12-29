/** The user, in the real editor. */
import type { Page } from "@playwright/test";
import {
  openAnnotatePopup,
  openChat,
  selectTextStable,
  submitAnnotation,
} from "../../tests/e2e/helpers.js";

export async function commentOn(page: Page, paragraph: string, text: string): Promise<void> {
  await selectTextStable(page.locator(".tiptap p", { hasText: paragraph }).first());
  await openAnnotatePopup(page);
  await page.locator("[data-testid='popup-annotation-input']").fill(text);
  await submitAnnotation(page, "comment");
}

export async function chat(page: Page, text: string): Promise<void> {
  await openChat(page);
  const box = page.locator("[data-testid='chat-composer-input']");
  await box.fill(text);
  await box.press("Enter");
}
