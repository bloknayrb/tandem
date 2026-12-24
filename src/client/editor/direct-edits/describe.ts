/** What the review bar says about one edit. */

import { plainText } from "../../../shared/direct-edits/record";
import type { ReviewItem } from "./put-back";

export interface EditDescription {
  /** The line above the earlier text, or on its own. */
  label: string;
  /** The text that was there before, when there was any. */
  before?: string;
  /** Why it can't be put back. */
  blocked?: string;
}

export function describeEdit({ record, range }: ReviewItem): EditDescription {
  if (record.before === null) {
    return {
      label: "The AI changed a lot of text here.",
      blocked: "This edit is too large to put back.",
    };
  }
  const before = plainText(record.before);
  const after = plainText(record.after);
  const blocked = range
    ? undefined
    : "This text changed since the AI's edit, so it can't be put back automatically.";
  if (before === after) return { label: "The AI changed only the formatting here.", blocked };
  if (before.trim() === "") return { label: "The AI added this text.", blocked };
  return { label: after === "" ? "The AI removed:" : "Before the AI's edit:", before, blocked };
}

export const editCount = (count: number): string => (count === 1 ? "1 edit" : `${count} edits`);

/** The same in one sentence, for a screen reader after a step. */
export function announceEdit(item: ReviewItem, position: number, total: number): string {
  const { label, before, blocked } = describeEdit(item);
  const text = before && (before.length > 200 ? `${before.slice(0, 200)}…` : before);
  return [`AI edit ${position} of ${total}.`, label, text, blocked].filter(Boolean).join(" ");
}
