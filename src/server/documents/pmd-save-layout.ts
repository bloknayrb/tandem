/**
 * Keep a `.pmd`'s recorded page layout across a save that changed its text.
 *
 * The merge takes a stale layout out (LAYOUT 10.3); this puts a fresh one in.
 * It can fail (no engine, a glyph the file's fonts lack, no time), and a
 * layout is a copy of a result, never content, so a failure costs the layout
 * and never the save. A failure that may pass is not for good either: the file
 * Tandem wrote without its layout is remembered, and the next edited save of
 * that same file tries again.
 */
import { createHash } from "node:crypto";
import type { PmdSavePayload } from "../file-io/md-parse-worker.js";
import { layoutSpan } from "../file-io/pmd/container.js";
import { LAYOUT_VERSION_LINE } from "../file-io/pmd/record-layout.js";
import { type RecordOutcome, recordPmdLayout } from "../file-io/pmd-record.js";

type Failure = Extract<RecordOutcome, { ok: false }>["reason"] | "other-version";

const MAX_OWED = 100;
/** By path, the hash of the file as Tandem last wrote it without its layout. */
const owed = new Map<string, string>();

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

const GONE = "The file's page layout was removed because the text changed";

/** What to say of a lost layout, and whether the next edited save tries again. */
interface Loss {
  text: string;
  retry: boolean;
}
const TOO_MUCH: Loss = {
  text: `${GONE}, and the file is too large or complex for Tandem to lay out again.`,
  retry: false,
};
const NOT_NOW: Loss = {
  text: `${GONE}, and Tandem couldn't lay the pages out again just now. The next save with a change tries again.`,
  retry: true,
};
const NOT_THIS_FILE: Loss = {
  text: `${GONE}, and something in the file, such as a character its fonts don't have, keeps Tandem from laying it out again. Once that is fixed, a later save puts the layout back.`,
  retry: true,
};
const LOSS: Record<Failure, Loss> = {
  "other-version": {
    text: `${GONE}; it was made for another version of the layout rules, which Tandem can't write.`,
    retry: false,
  },
  time: TOO_MUCH,
  trap: TOO_MUCH,
  "too-large": TOO_MUCH,
  invalid: NOT_THIS_FILE,
  refused: NOT_THIS_FILE,
  "not-pmd": NOT_THIS_FILE,
  "cannot-merge": NOT_THIS_FILE,
  "bad-output": NOT_THIS_FILE,
  // Only a PDF export answers `links`; a recorded layout never does.
  links: NOT_THIS_FILE,
  // Only a page drawn without some blocks answers `unknown-block`.
  "unknown-block": NOT_NOW,
  // Only making a new file from Markdown answers these two.
  "too-deep": NOT_THIS_FILE,
  empty: NOT_THIS_FILE,
  busy: NOT_NOW,
  crashed: NOT_NOW,
  unavailable: NOT_NOW,
  gone: NOT_NOW,
};

export interface LaidOutSave {
  text: string;
  /** What to tell the user, when the layout was lost. */
  notice?: string;
  /** Call once `text` is on disk. */
  written(): void;
}

/** The merged file with its layout recorded again, if the file had one to keep. */
export async function keepLayout(
  filePath: string,
  diskText: string,
  payload: Pick<PmdSavePayload, "text" | "notices">,
): Promise<LaidOutSave> {
  const had = payload.notices.some((n) => n.kind === "layout-dropped");
  const { text } = payload;
  const forget = () => void owed.delete(filePath);
  const due = owed.get(filePath);
  if (!had && (due === undefined || due !== hashOf(diskText))) return { text, written: forget };

  const outcome =
    had && layoutSpan(diskText)?.firstLine !== LAYOUT_VERSION_LINE
      ? ({ ok: false, reason: "other-version" } as const)
      : await recordPmdLayout(text);
  if (outcome.ok) return { text: outcome.text, written: forget };
  const loss = LOSS[outcome.reason];
  return {
    text,
    // Said once: a retry that fails again is no news.
    ...(had ? { notice: loss.text } : {}),
    written: loss.retry ? () => remember(filePath, hashOf(text)) : forget,
  };
}

function remember(filePath: string, hash: string): void {
  owed.delete(filePath);
  owed.set(filePath, hash);
  if (owed.size > MAX_OWED) owed.delete(owed.keys().next().value as string);
}
