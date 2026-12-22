import { SvelteMap, SvelteSet } from "svelte/reactivity";

/**
 * Each open `.pmd`'s Text/Pages choice (pmd-render page-layout plan), kept
 * across tab switches, and whether its pages show beside the text (a wide
 * column) or over it. App reads `pmdPagesCover` to hide the format bar while
 * Pages cover the editor, since its buttons would act on text the user cannot
 * see; beside the text the bar stays.
 */
const modes = new SvelteMap<string, "text" | "pages">();
const beside = new SvelteSet<string>();

export function pmdPagesMode(documentId: string | undefined): "text" | "pages" {
  return (documentId && modes.get(documentId)) || "text";
}

export function setPmdPagesMode(documentId: string, mode: "text" | "pages"): void {
  modes.set(documentId, mode);
}

export function setPmdPagesBeside(documentId: string, isBeside: boolean): void {
  if (isBeside) beside.add(documentId);
  else beside.delete(documentId);
}

/** Pages show over the editor, hiding it. */
export function pmdPagesCover(documentId: string | undefined): boolean {
  return pmdPagesMode(documentId) === "pages" && !(documentId && beside.has(documentId));
}
