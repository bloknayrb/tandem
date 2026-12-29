import { SvelteMap, SvelteSet } from "svelte/reactivity";

/**
 * Each open `.pmd`'s Text/Pages choice (pmd-render page-layout plan), kept
 * across tab switches, and whether its pages show beside the text (a wide
 * column) or over it. App hides the format bar while
 * Pages cover the editor (`PmdPages` tells it, through `overText`), since its buttons would act on text the user cannot
 * see; beside the text the bar stays.
 */
/** "edit": the text drawn on its pages and edited there (plan step 4; offered only where checked). */
export type PmdViewMode = "text" | "pages" | "edit";

const modes = new SvelteMap<string, PmdViewMode>();
const beside = new SvelteSet<string>();

export function pmdPagesMode(documentId: string | undefined): PmdViewMode {
  return (documentId && modes.get(documentId)) || "text";
}

export function setPmdPagesMode(documentId: string, mode: PmdViewMode): void {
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

/**
 * Each open `.pmd`'s left-rail tab: its outline, or its pages as thumbnails
 * (pmd-render pages-tab plan, item 2). Other files have only the outline.
 */
const railTabs = new SvelteMap<string, "outline" | "pages">();

export function leftRailTab(documentId: string | undefined): "outline" | "pages" {
  return (documentId && railTabs.get(documentId)) || "outline";
}

export function setLeftRailTab(documentId: string, tab: "outline" | "pages"): void {
  railTabs.set(documentId, tab);
}

/**
 * Find was asked for in a `.pmd`: its matches are in the text, so pages
 * covering the text give way to it, and when the search goes to the left
 * rail (`inRail`) the rail shows the outline, which holds the search box.
 */
export function showPmdForFind(documentId: string, inRail: boolean): void {
  if (pmdPagesCover(documentId)) setPmdPagesMode(documentId, "text");
  if (inRail) setLeftRailTab(documentId, "outline");
}
