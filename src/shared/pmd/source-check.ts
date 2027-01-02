/** What `POST /api/pmd/source/check` answers of a `.pmd`'s source text. */
export interface SourceCheck {
  /**
   * What stops a document with this text from having pages; none when nothing
   * does. `message` is the layout engine's and can quote the text, so it is for
   * `pagesProblem` to read, never for a log or to be shown as it is.
   */
  problems: {
    /** Its line in the text, counted from 1; 0 when it is elsewhere in the file. */
    line: number;
    code: string;
    message: string;
  }[];
  /** As `PmdPages.carriesFonts`. */
  carriesFonts: boolean;
  /** Applying the text corrects the first problem, and nothing else would stop the pages. */
  mended?: true;
  /** The check could not be made, so `problems` says nothing. */
  unchecked?: true;
}

/**
 * The problems an apply can correct: a box or code block never closed is given
 * an end, and a stray `:::` is left out. Every other one stays in the document.
 */
export const MENDABLE = ["unclosed-directive", "unclosed-fence", "bad-directive"] as const;
export type Mendable = (typeof MENDABLE)[number];

/** The `code` of a line only the file's own sections may have; Tandem's, not the engine's. */
export const RESERVED_LINE = "reserved-line";
