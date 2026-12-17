# Engine-free tools for the .docx engine evaluation

These tools support the December 2026 re-evaluation of SuperDoc as Tandem's `.docx` engine (ADR-052). They never import, run or inspect any engine. They read only the `.docx` files given to them.

- `zip.mjs`: a minimal ZIP reader and writer with no dependencies. It handles stored and deflated entries and refuses ZIP64.
- `ooxml-compare.mjs`: a byte-exact, outside-in comparison of an original `.docx` and a saved copy.
  - It reports parts that are missing, added or changed.
  - It allows only timestamps in `docProps`. Under the `edit` exceptions it also allows certain additions: rsids, numbering entries, rels, content types and styles.
  - It aligns `w:body` children by an LCS. It goes inside tables, `w:sdt` and `customXml` down to paragraphs, so a change in one table cell can't hide damage in another.
  - It gives detail inside a paragraph: `pPr`, `paraId`, whether the changed block is contiguous, markers, and new run properties.
  - It also reports new duplicate `w14:paraId`/`textId` values.
- `scrub.mjs`: replaces every letter and digit of visible text, author names, alt text and external link targets with placeholders. It keeps structure, runs and text lengths, and replaces PNG and JPEG media. Media and embedded files whose names aren't shaped like Word's own (`image1.png`) are renamed, with their relationship targets and content types. Comments, CDATA and stray processing instructions are rewritten to plain text first, and spacing around `=` is removed, so no pattern can miss text hidden that way. Chart number formats keep their codes; only quoted and escaped literals are scrubbed. It prints counts, plus the names of parts it flags (media names are already generic by then). If its leak check finds a real letter or digit anywhere it scrubs (text, field codes, attributes, external links), or a binary it can't scrub, it exits 2 and writes no output file. The leak check fails closed: text in any element it doesn't know as structural counts, whatever its prefix or part. Known exceptions, kept so documents still work: bookmark, document-variable, style, `SEQ` and custom-property names, an `ADDIN` field's type when it is a plain identifier (such as `ZOTERO_ITEM`), field keywords and switches, `true`/`false` values, and in `=` formula fields any word shaped like a cell reference (one or two letters and digits, such as `A1` or `PO42`).
- `controls.test.mjs`: positive and negative controls for all of the above. Run it by hand with `node --test scripts/spikes/superdoc-eval/controls.test.mjs` before each use of the tools. Neither `npm test` nor CI runs it: these are throwaway spike tools, kept out of the product's suite.

**Results never go in this repo.** Under the engine's licence (§1.3, §5), test results are confidential, so they stay in `private/superdoc-eval/`, which is gitignored.
