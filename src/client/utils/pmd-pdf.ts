import type * as Y from "yjs";
import { API_PMD_PDF } from "../../shared/api-paths.js";
import { readDefaultSaveDirectory } from "./default-directory";
import { API_BASE } from "./fileUpload.js";
import { saveWhereChosen } from "./native-save";
import { STILL_BEHIND, untilCaughtUp } from "./pmd-pages.js";

/**
 * Export an open `.pmd` as a PDF (pmd-render PDF export plan): the server lays
 * out the text a save would write now and checks the PDF; this side saves it.
 */

export type PmdPdfOutcome =
  | { kind: "saved"; fileName: string }
  | { kind: "downloaded" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

export interface PmdPdfRequest {
  documentId: string;
  ydoc: Y.Doc;
  /** The file name without its extension, for the suggested name. */
  stem: string;
  /** The document's own file, whose internet mark the PDF takes on Windows. */
  filePath: string | null;
  openPaths: readonly string[];
}

/** What the Pages view says about an export that ended this way. */
export function pdfOutcomeText(outcome: PmdPdfOutcome): string {
  switch (outcome.kind) {
    case "saved":
      return `Saved as ${outcome.fileName}.`;
    case "downloaded":
      return "Downloaded the PDF.";
    case "cancelled":
      return "";
    case "failed":
      return outcome.message;
  }
}

export async function exportPmdPdf(req: PmdPdfRequest): Promise<PmdPdfOutcome> {
  const made = await fetchPdf(req.documentId, req.ydoc);
  if (!(made instanceof Blob)) return { kind: "failed", message: made };
  return savePdf(made, req);
}

const NO_ANSWER = "Tandem's server didn't answer. Try again.";

/** The checked PDF, or what to tell the user. */
export async function fetchPdf(
  documentId: string,
  ydoc: Y.Doc,
  wait?: (ms: number) => Promise<void>,
): Promise<Blob | string> {
  const made = await untilCaughtUp(ydoc, (sv) => askForPdf(documentId, sv), wait);
  return made === "behind" ? STILL_BEHIND : made;
}

async function askForPdf(documentId: string, sv: string): Promise<Blob | string> {
  let res: Response;
  try {
    res = await fetch(
      `${API_BASE}${API_PMD_PDF}?documentId=${encodeURIComponent(documentId)}&sv=${sv}`,
    );
  } catch {
    return NO_ANSWER;
  }
  if (res.ok && res.headers.get("Content-Type")?.startsWith("application/pdf")) {
    const blob = await res.blob().catch(() => null);
    return blob ? new Blob([blob], { type: "application/pdf" }) : NO_ANSWER;
  }
  const body = (await res.json().catch(() => null)) as {
    behind?: unknown;
    error?: unknown;
    links?: unknown;
    reason?: unknown;
  } | null;
  if (res.ok && body?.behind === true) return "behind";
  return failureMessage(res.status, body);
}

export function failureMessage(
  status: number,
  body: { error?: unknown; links?: unknown; reason?: unknown } | null,
): string {
  const error = typeof body?.error === "string" ? body.error : "";
  if (error === "PDF_LINKS") {
    const links = Array.isArray(body?.links)
      ? body.links.filter((l): l is string => typeof l === "string").slice(0, 3)
      : [];
    const named = links.length ? ` (${links.join(", ")})` : "";
    return `This file links to places a PDF from Tandem can't link to${named}. Only web links and plain email links (with no subject, and no accented letters in the address) can go in a PDF: change or remove the others, then export again.`;
  }
  if (error === "CANNOT_MERGE")
    return "Your unsaved edits can't be written into this file, so they can't be exported either. The Pages view says why.";
  if (error === "BUSY") return "Another PDF is being made. Try again when it's done.";
  if (status === 413) return "This file is too large to export as a PDF.";
  if (error === "CANNOT_EXPORT") {
    // The engine turned the file down, for a problem the Pages view names.
    const why = body?.reason === "refused" ? " The Pages view says why." : "";
    return `Tandem couldn't lay this file out as a PDF.${why}`;
  }
  if (error === "FILE_GONE")
    return "Tandem can't find this file where it was opened from. If it was moved or renamed, open it again from its new place.";
  if (status === 404) return "Only a file saved on this computer can be exported as a PDF.";
  return "The PDF couldn't be made just now. Try again.";
}

/** The folder holding `filePath`, keeping a root's separator (`C:\\`, `/`); null if it names none. */
export function folderOf(filePath: string): string | null {
  const m = /^(.*)([\\/])[^\\/]*$/.exec(filePath);
  if (!m) return null;
  const [, head, sep] = m;
  return head === "" || /^[A-Za-z]:$/.test(head) ? head + sep : head;
}

async function savePdf(pdf: Blob, req: PmdPdfRequest): Promise<PmdPdfOutcome> {
  const saved = await saveWhereChosen({
    save: async (invoke) =>
      invoke<string | null>("save_pdf_export", {
        stem: req.stem,
        // The document's own folder, as a PDF usually sits beside its source.
        startDir: (req.filePath && folderOf(req.filePath)) || readDefaultSaveDirectory(),
        contentsB64: await base64(pdf),
        openPaths: req.openPaths,
        sourcePath: req.filePath,
      }),
    download: { content: pdf, fileName: `${req.stem}.pdf`, mime: "application/pdf" },
    unwritten: "The PDF couldn't be written there. Try another folder.",
    failed: "The PDF couldn't be saved.",
  });
  return saved.kind === "saved" ? { kind: "saved", fileName: saved.answer } : saved;
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
