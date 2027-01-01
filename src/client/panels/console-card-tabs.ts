import type { Annotation } from "../../shared/types";

export interface CardTab {
  kind: "mark" | "replies" | "edited";
  text: string;
  title?: string;
  /** The card already says it to a screen reader. */
  echo: boolean;
}

export interface CardTabFacts {
  annotation: Pick<Annotation, "heldInSolo" | "editedAt">;
  waitingTitle: string | null;
  unsent: boolean;
  replyCount: number;
  /** The short forms leave the thread and its own toggle out. */
  threadShown: boolean;
}

export const HELD_TITLE =
  "Held while you're in Solo mode. Your AI will see this when you switch back to Tandem.";
export const UNSENT_TITLE =
  "Tandem isn't connected, so this hasn't been saved. Keep this window open until it is.";

/** The tabs on the side of a card in the Console theme, top to bottom. */
export function cardTabs(facts: CardTabFacts): CardTab[] {
  const { annotation, waitingTitle, unsent, replyCount, threadShown } = facts;
  const tabs: CardTab[] = [];
  const mark = (text: string, title: string) =>
    tabs.push({ kind: "mark", text, title, echo: true });
  if (unsent) mark("Not saved", UNSENT_TITLE);
  if (annotation.heldInSolo) mark("Held", HELD_TITLE);
  if (waitingTitle !== null) mark("Waiting", waitingTitle);
  if (annotation.editedAt) {
    const title = `Edited ${new Date(annotation.editedAt).toLocaleString()}`;
    tabs.push({ kind: "edited", text: "Edited", title, echo: true });
  }
  if (replyCount > 0 && !threadShown) {
    const text = replyCount === 1 ? "1 reply" : `${replyCount} replies`;
    tabs.push({ kind: "replies", text, echo: false });
  }
  return tabs;
}
