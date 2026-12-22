import { SvelteMap } from "svelte/reactivity";

/**
 * Each open `.pmd`'s Text/Pages choice (pmd-render page-layout plan, PR 2),
 * kept across tab switches. App reads it to hide the format bar while Pages
 * cover the editor, since its buttons would act on text the user cannot see.
 */
const modes = new SvelteMap<string, "text" | "pages">();

export function pmdPagesMode(documentId: string | undefined): "text" | "pages" {
  return (documentId && modes.get(documentId)) || "text";
}

export function setPmdPagesMode(documentId: string, mode: "text" | "pages"): void {
  modes.set(documentId, mode);
}
