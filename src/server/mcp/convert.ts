import { openFromDisk } from "../documents/open.js";
import { writeBeside } from "../file-io/new-file-beside.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { extractMarkdown } from "./document-model.js";
import { getCurrentDoc } from "./document-service.js";

export interface ConvertResult {
  outputPath: string;
  documentId: string;
  fileName: string;
}

/**
 * The editor's Save As for a `.pmd` (`POST /api/convert`): write its body as
 * Markdown beside the file and open the copy as a new tab. A `.pmd` saves only
 * on Save, and a save that refuses (the file changed into something Tandem can't
 * merge into) would otherwise leave its edits with nowhere to go. The
 * destination is derived, never caller-named, and never overwrites (#1654).
 */
export async function convertToMarkdown(documentId?: string): Promise<ConvertResult> {
  const docState = getCurrentDoc(documentId);
  if (!docState) {
    throw Object.assign(
      new Error("No document is open, or documentId names a document that is not open."),
      { code: "NO_DOCUMENT" },
    );
  }
  if (docState.format !== "pmd") {
    throw Object.assign(new Error("Only .pmd documents can be converted to Markdown."), {
      code: "UNSUPPORTED_FORMAT",
    });
  }

  // Uploaded files don't have a real disk path
  if (docState.source === "upload") {
    throw Object.assign(
      new Error("Uploaded files cannot be converted — no disk location to write the .md file."),
      { code: "INVALID_PATH" },
    );
  }

  const doc = getOrCreateDocument(docState.id);
  const markdown = extractMarkdown(doc);

  // Guard against empty conversion (an empty document or unpopulated Y.Doc)
  if (!markdown.trim()) {
    throw Object.assign(
      new Error(
        "Conversion produced empty output — the document may not contain extractable text.",
      ),
      { code: "EMPTY_CONVERSION" },
    );
  }

  const resolvedOutput = await writeBeside(docState.filePath, ".md", markdown);

  // Open the new file in Tandem — include outputPath in error if this fails
  try {
    const openResult = await openFromDisk(resolvedOutput);
    return {
      outputPath: resolvedOutput,
      documentId: openResult.documentId,
      fileName: openResult.fileName,
    };
  } catch (err) {
    throw Object.assign(
      new Error(
        `Markdown written to ${resolvedOutput} but failed to open: ${(err as Error).message}`,
      ),
      { code: "OPEN_FAILED" },
    );
  }
}
