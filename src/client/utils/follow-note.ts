import { API_DOCUMENT_FIND_NOTE } from "../../shared/api-paths.js";
import {
  type FindNoteRefusal,
  type FoundNotes,
  type NoteMatch,
  noteName,
} from "../../shared/wikilink.js";
import { API_BASE } from "./fileUpload.js";
import { openServerPath } from "./server-paths.js";

/**
 * Following a `[[link]]`: the server says which notes the name could mean
 * (`mcp/routes/find-note.ts`), and the one meant is opened as any file is. The
 * server answers in codes; the sentences for them are here.
 */

export type Lookup =
  /** The note the link means. */
  | { kind: "one"; note: NoteMatch }
  /** It could be any of these, so the user says which. */
  | { kind: "choose"; found: FoundNotes }
  | { kind: "none"; message: string };

const REFUSALS: Record<FindNoteRefusal, (name: string) => string> = {
  outside: (name) => `“${name}” isn't the name of a note in this document's folder.`,
  "no-folder": () =>
    "Save this document in a folder of your own first, so Tandem has somewhere to look.",
  unreadable: () =>
    "Tandem couldn't look in this document's folder. It may have been moved or renamed.",
  busy: () =>
    "Tandem is still waiting for a folder to answer an earlier search. Try again once it does.",
};

const NO_ANSWER = "Tandem couldn't look for the note just now. Try again.";

/** Never rejects: whatever goes wrong is said. */
export async function lookUpNote(documentId: string, target: string): Promise<Lookup> {
  const name = noteName(target);
  const none = (message: string): Lookup => ({ kind: "none", message });
  try {
    const res = await fetch(`${API_BASE}${API_DOCUMENT_FIND_NOTE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, target }),
    });
    const body: { data?: FoundNotes; reason?: unknown } | null = await res.json();
    const reason = String(body?.reason);
    if (Object.hasOwn(REFUSALS, reason)) return none(REFUSALS[reason as FindNoteRefusal](name));
    if (body?.data) return readAnswer(name, body.data);
  } catch {
    // No server, or an answer that isn't one.
  }
  return none(NO_ANSWER);
}

function readAnswer(name: string, found: FoundNotes): Lookup {
  const { matches, folder, topOnly, cut, unread } = found;
  if (matches.length > 0 && matches.every((m) => !m.opens)) {
    return { kind: "none", message: `Tandem can't open ${matches[0].shown}.` };
  }
  // A search that stopped early may have missed the one that was meant.
  if (matches.length === 1 && !cut) return { kind: "one", note: matches[0] };
  if (matches.length > 0) return { kind: "choose", found };
  const where = folder ? ` in ${folder}` : "";
  const but = cut
    ? " Tandem stopped looking before the end, because the folder is very large or slow."
    : unread
      ? " Some folders couldn't be looked in."
      : topOnly
        ? " Tandem doesn't look in the folders inside this one."
        : "";
  return { kind: "none", message: `There is no note called “${name}”${where}.${but}` };
}

/** Opens the note, or says why it couldn't. */
export async function openNote(note: NoteMatch): Promise<string | null> {
  const result = await openServerPath(note.filePath, {
    notFoundMessage: "the file is no longer there.",
  });
  return result.ok ? null : `Couldn't open ${note.shown}: ${result.error}`;
}
