/**
 * A `.pmd` with an edited body, as the source view needs it: the file the text
 * belongs in, and what the layout engine first has to say of the two together.
 * No Y.Doc and no server import: the pages worker runs this.
 */

import type { SourceCheck } from "../../../shared/pmd/source-check.js";
import {
  bodyText,
  getSection,
  type PmdContainer,
  parseContainer,
  reservedLineAt,
  serializeContainer,
  withSection,
} from "./container.js";
import { type FormAnswer, saveAnswers } from "./form-answers.js";
import type { PmdLayoutProblem } from "./layout-engine.js";

/** The window shows the first and says how many there are. */
const MAX_PROBLEMS = 100;

/**
 * `diskText` with `body` as its body, or null when that is no `.pmd`: a line
 * starting with `%PMD:` would end the body, and a lone CR would be no line end.
 */
export function withBody(
  diskText: string,
  body: string,
  kept?: readonly FormAnswer[],
): string | null {
  const disk = parseContainer(diskText);
  if (!disk.ok) return null;
  const lines = body === "" ? [] : body.split("\n");
  if (reservedLineAt(lines) >= 0) return null;
  const next = withSection(disk.container, "body", lines);
  if (!kept) return serializeContainer(next);
  // As a save would leave the sections that name places in the body, each of
  // which stops the layout when its place is gone: an answer with no field is
  // taken out, and a comment moves with its text. No page shows a comment.
  const bodies = { old: bodyText(disk.container), new: body };
  const fitted = saveAnswers(next, bodies, kept).container;
  return serializeContainer(withSection(fitted, "comments", null));
}

/** What stops `c` from having pages, each at its line in the body (0: elsewhere in the file). */
export function stoppersInBody(
  c: PmdContainer,
  problems: readonly PmdLayoutProblem[],
): SourceCheck["problems"] {
  const body = getSection(c, "body");
  const marker = body?.line ?? 0;
  const count = body?.lines.length ?? 0;
  return problems
    .filter((p) => !p.warning)
    .slice(0, MAX_PROBLEMS)
    .map(({ code, message, line: at }) => {
      const line = at - marker;
      return { code, message, line: line >= 1 && line <= count ? line : 0 };
    });
}
