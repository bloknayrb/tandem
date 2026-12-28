/**
 * "Edit on pages" (ADR-063 rule 7), per browser engine, all dark. An engine is
 * turned on only once both its CI legs are required: the fidelity check (6a,
 * `REQUIRED_LEGS`) and the end-to-end check (6b, `REQUIRED_6B_LEGS`), both in
 * `scripts/pmd-fidelity/constants.ts` (#2864 Chromium, #2865 Edge, #2866
 * WebKit); `tests/shared/pmd-edit-on-pages.test.ts` fails if an engine is on
 * while either list leaves it out.
 * WebKitGTK, Firefox and any engine not named here are never offered it.
 */
export const PMD_EDIT_ON_PAGES = {
  chromium: false,
  msedge: false,
  webkit: false,
} as const satisfies Record<string, boolean>;

export type PmdPagesEngine = keyof typeof PMD_EDIT_ON_PAGES;

/** Whether any engine is on; the server answers no fonts at all until one is. */
export function editOnPagesAnywhere(flags: Record<PmdPagesEngine, boolean> = PMD_EDIT_ON_PAGES) {
  return Object.values(flags).some(Boolean);
}

/** A rebuilt face's family name: `pmd-` and 59 hex digits of its source's sha256. */
export const PMD_FACE_FAMILY = /^pmd-[0-9a-f]{59}$/;
