import type { Editor } from "@tiptap/core";
import type * as Y from "yjs";
import { USER_NAME_DEFAULT } from "../../shared/constants";
import type { Annotation, AnnotationReply } from "../../shared/types";
import { createAgentLabel } from "../hooks/useAgentLabel.svelte";
import { readStoredName } from "../hooks/useUserName";
import type { CommentsExportSnapshot } from "./comments-export";
import { collectExportItems, editorShows } from "./comments-export-quote";

export interface CaptureInput {
  documentId: string;
  fileName: string;
  editor: Editor | null;
  ydoc: Y.Doc | null;
  annotations: readonly Annotation[];
  repliesById: ReadonlyMap<string, readonly AnnotationReply[]>;
}

function localDate(now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/**
 * Freeze what the export will say. Null while the editor does not show this
 * document yet (one mount after a tab switch): its quotes would come from the
 * other document's text.
 *
 * `$state.snapshot`-free on purpose: records and replies are replaced, never
 * mutated, on every rebuild, so holding these arrays holds these values.
 */
export function captureCommentsExport(input: CaptureInput): CommentsExportSnapshot | null {
  const { editor, ydoc } = input;
  if (!ydoc || !editorShows(editor, ydoc)) return null;
  const name = readStoredName();
  return {
    documentId: input.documentId,
    fileName: input.fileName,
    items: collectExportItems(input.annotations, input.repliesById, editor.state.doc, ydoc),
    userName: name === USER_NAME_DEFAULT ? null : name,
    agentFamily: createAgentLabel().family,
    date: localDate(new Date()),
  };
}
