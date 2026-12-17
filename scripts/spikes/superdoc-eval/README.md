# Engine-free tools for the .docx engine evaluation

These tools support the December 2026 re-evaluation of SuperDoc as Tandem's `.docx` engine (ADR-052). They never import, run or inspect any engine. They read only the `.docx` files given to them.

- `zip.mjs`: a minimal ZIP reader and writer with no dependencies. It handles stored and deflated entries and refuses ZIP64.
- `ooxml-compare.mjs`: a byte-exact, outside-in comparison of an original `.docx` and a saved copy.
  - It reports parts that are missing, added or changed.
  - It allows only timestamps in `docProps`. Under the `edit` exceptions it also allows certain additions: rsids, numbering entries, rels, content types and styles.
  - It aligns `w:body` children by an LCS. It goes inside tables, `w:sdt` and `customXml` down to paragraphs, so a change in one table cell can't hide damage in another.
  - It gives detail inside a paragraph: `pPr`, `paraId`, whether the changed block is contiguous, markers, and new run properties.
  - It also reports new duplicate `w14:paraId`/`textId` values.
- `scrub.mjs`: replaces every letter and digit of visible text, author names, alt text and external link targets with placeholders. It keeps structure, runs and text lengths, and replaces PNG and JPEG media. It prints counts only, and its leak check exits 2 if any text node still holds a real letter.
- `controls.test.mjs`: positive and negative controls for all of the above. Run it with `node --test scripts/spikes/superdoc-eval/controls.test.mjs`.

**Results never go in this repo.** Under the engine's licence (§1.3, §5), test results are confidential, so they stay in `private/superdoc-eval/`, which is gitignored.
