/**
 * "Edit on pages" (ADR-063 rule 7), per browser engine, all dark. An engine is
 * turned on only once the fidelity check's end-to-end leg for it (6b) runs as
 * a required CI leg (#2864 Chromium, #2865 Edge, #2866 WebKit);
 * `tests/shared/pmd-edit-on-pages.test.ts` fails if an engine is on while
 * `scripts/pmd-fidelity/constants.ts`' `REQUIRED_LEGS` does not list it.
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
