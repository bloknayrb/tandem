/** A `.pmd` save refused because the edit cannot be written to read back the same. */
export class PmdSaveError extends Error {
  /** `removedDefinition`: an edited link names a definition the edit removed. */
  constructor(readonly removedDefinition = false) {
    super(
      "The edited document could not be written as Portable Markdown that reads back the same.",
    );
    this.name = "PmdSaveError";
  }
}
