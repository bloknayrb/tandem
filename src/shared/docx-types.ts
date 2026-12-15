// `.docx`-only shapes, split out of `shared/types.ts` (file-size ratchet);
// re-exported there so every importer is unchanged.

/**
 * Per-document docx fidelity report (#1145, `.docx` only) — the "honesty layer".
 * Tells the user what won't round-trip BEFORE they invest edits. Stored under
 * Y_MAP_DOCUMENT_META at Y_MAP_FIDELITY_REPORT; server write-only, client reads
 * it to render a calm, self-erasing notice (hidden while both lists are empty).
 */
export interface FidelityReport {
  /**
   * Word features the import couldn't bring in — the round-trip ceiling. Set at
   * open and re-set on every re-import (force-reload, file-watcher reload).
   *
   * Three sources, because mammoth only warns about one of them: its own
   * messages (custom styles etc., deduped + redacted by
   * `summarizeMammothMessages`), `footnoteLossLines` (footnotes/endnotes), and
   * `lostFeatureLossLines` (tracked changes, moves, headers/footers). The latter
   * two read the `.docx` package directly because mammoth is SILENT about those
   * families — see lesson 85.
   *
   * USER-FACING ONLY, deliberately: no MCP tool returns these lines. They are
   * finer-grained than anything else the user surfaces carry (a tracked-deletion
   * count describes text that is not in the Y.Doc at all), so routing them into
   * a tool result would make them a content oracle. `tandem_save` carries only
   * the capped category COUNT (`unpreservedImports`).
   */
  importLosses: string[];
  /**
   * How many of `importLosses` describe STRUCTURAL loss — content or page
   * furniture that is gone (tracked changes, moves, headers/footers, footnotes)
   * — rather than mammoth's style-level long tail (#1142 G3). Optional for
   * forward-compat: pre-#1142 reports lack it, so every reader uses `?? 0`.
   *
   * Drives the save-time overwrite warning. Gating that on `importLosses.length`
   * would make it ambient — nearly every real `.docx` trips one unrecognized
   * style — which is exactly the fatigue that trains users to dismiss warnings.
   */
  structuralLosses?: number;
  /**
   * How many body pictures the import DROPPED (#1755). Not a display count and
   * not a subset of `structuralLosses`' role: a non-zero value REFUSES the
   * binary save, because `exportYDocToDocx` regenerates the file from a Y.Doc
   * that never received those images and would overwrite them away. Optional
   * for forward-compat: pre-#1755 reports lack it, so every reader uses `?? 0`.
   */
  droppedImages?: number;
  /**
   * Content the export downgraded on the most recent save (unsupported blocks,
   * non-`data:` images, flattened comment reply threads). Refreshed each binary
   * save; reset by a re-import. These are ANNOUNCED, expected downgrades —
   * rendered as a calm/info notice.
   *
   * A SUPERSET of `SaveResult.fidelityWarnings`, which drives the save toast:
   * the flattened-reply line is persistent-only. Imported Word reply threads
   * round-trip by design (#1000), so nearly every reviewed `.docx` has them, and
   * the reply TEXT is still written — toasting a non-loss on every save would
   * be the fatigue that makes the toasts that DO matter get dismissed unread.
   */
  exportDowngrades: string[];
  /**
   * Post-write verification advisories (#1123 Phase 0e). Distinct from
   * `exportDowngrades`: these flag content the save may have lost UNEXPECTEDLY
   * (a comment or footnote body that didn't survive a verify reimport, a
   * gross-but-not-blocking text-retention shortfall) — a louder, warning-level
   * signal with a restore affordance, never folded into the "N features
   * simplified" count. CONTENT-FREE by construction: fixed strings + counts
   * only, never document text (the advisory is also Claude-visible via the
   * `tandem_save` MCP result). Optional for forward-compat: pre-0e reports lack
   * it, so every reader uses `?? []`. Refreshed each binary save; reset by a
   * re-import.
   */
  integrityWarnings?: string[];
  /** ms epoch of the last update. */
  updatedAt: number;
}

/**
 * A reconstructed Word footnote body (#1123 Tier-A #3 PR 2). Captured from
 * `word/footnotes.xml` on import, stored off-fragment under
 * Y_MAP_DOCUMENT_META at Y_MAP_FOOTNOTE_BODIES (keyed by the OOXML footnote id,
 * the same id mammoth puts in its `#footnote-N` href), and re-emitted as a real
 * `<w:footnote>` on export. Server write-only, opaque to the client and Claude.
 */
export interface FootnoteBody {
  /**
   * Plain body text. Rich body formatting (bold/italic, multi-paragraph) is
   * deliberately flattened to plain text in PR 2 and reported honestly via
   * `hadFormatting`; rich-body fidelity is a deferred fast-follow.
   */
  text: string;
  /**
   * Whether the source OOXML body carried formatting we drop on import
   * (`<w:b>`/`<w:i>`/`<w:u>`/`<w:hyperlink>` or >1 `<w:p>`). Drives a count-only
   * honesty line — NEVER thread the body text through the loss-line path (it
   * bypasses the mammoth-message redaction; see `footnoteLossLines`).
   */
  hadFormatting: boolean;
}
