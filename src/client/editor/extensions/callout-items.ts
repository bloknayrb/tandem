import { type CalloutLook, calloutOf } from "../../../shared/callout";
import { isPlainRun, isRaw } from "./markdown-html";
import { kept, moved } from "./text-spans";

/** A quote that is a callout (`callout-view.ts` draws it). Every number is a position. */
export interface CalloutItem {
  /** The quote. */
  quoteFrom: number;
  quoteTo: number;
  /** Its `[!kind]` with the spaces after it. */
  from: number;
  to: number;
  /** As in any `EndsSpan`: of the marker, nothing stays. */
  shownFrom: number;
  shownTo: number;
  bracket: number;
  /** Where the first line ends. */
  titleTo: number;
  /** Where its first paragraph ends. */
  paragraphTo: number;
  look: CalloutLook;
  /** What stands there for a title when it has none. */
  name: string;
}

/** Without a title, its kind's name stands there. */
export const isTitled = (c: CalloutItem) => c.titleTo > c.to;

/** A quote's callout, if its first paragraph starts one in plain text. From the quote's start. */
export const calloutOfQuote = kept<CalloutItem>((quote) => {
  const block = quote.firstChild;
  if (block?.type.name !== "paragraph" || isRaw(block)) return [];
  const first = block.firstChild;
  if (!first?.text?.startsWith("[!") || !isPlainRun(first)) return [];
  const callout = calloutOf(block.textBetween(0, block.content.size, null, "\n"));
  if (!callout || callout.bracket >= first.nodeSize) return [];
  const at = 2;
  const to = at + callout.markerTo;
  return [
    {
      quoteFrom: 0,
      quoteTo: quote.nodeSize,
      from: at,
      to,
      shownFrom: to,
      shownTo: to,
      bracket: at + callout.bracket,
      titleTo: at + callout.titleTo,
      paragraphTo: at + block.content.size,
      look: callout.look,
      name: callout.name,
    },
  ];
});

/** Every callout of a document, in order, one in another after it. */
export const callouts = kept<CalloutItem>((doc) => {
  const found: CalloutItem[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "blockquote")
      found.push(...calloutOfQuote(node).map((c) => moved(c, pos)));
    return !node.isTextblock;
  });
  return found;
});
