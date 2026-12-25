/** The marks PMD writes as delimiter runs, which can only stand in some places (SPEC 3.3). */
export type MarkType = "emphasis" | "strong" | "delete";

/**
 * What stops a block from being written, found by trying the remedy
 * (`locate.ts`) on the paragraph with that mark alone. Where marks overlap, the
 * rest can still refuse the next save, which then names what is left:
 *
 *  - `before` / `after` / `around`: the mark can't start / end / do either
 *    straight against the text beside it; a space there, or taking the mark
 *    off, lets the block save.
 *  - `clash`: the mark can't be written together with the others there;
 *    taking it off lets the block save.
 *  - `block`: this block can't be written, for a reason not found.
 */
export type SpotCause = "before" | "after" | "around" | "clash" | "block";

/** A place in the edited tree. */
export interface TreePlace {
  /** Child indexes from the root of the edited tree to the block, row or cell. */
  path: number[];
  /**
   * Characters of its text (a hard break is one), `length` being all of it;
   * absent for the whole block.
   */
  range?: { from: number; to: number; length: number };
}

/** The first place in the edited tree that a refused save could not write. */
export interface PmdSaveSpot extends TreePlace {
  cause: SpotCause;
  /** The mark at fault; absent for `block`. */
  mark?: MarkType;
  /** How many such places were found, this one included. */
  count: number;
  /** The search ran out of time, so there may be more. */
  partial?: true;
}

/** A `.pmd` save refused because the edit cannot be written to read back the same. */
export class PmdSaveError extends Error {
  /**
   * `removedDefinition`: an edited link names a definition the edit removed.
   * `spot`: where the edit could not be written, when that was found. It holds
   * places and counts only, never document text, since it reaches Claude.
   */
  constructor(
    readonly removedDefinition = false,
    readonly spot?: PmdSaveSpot,
  ) {
    super(
      "The edited document could not be written as Portable Markdown that reads back the same.",
    );
    this.name = "PmdSaveError";
  }
}
