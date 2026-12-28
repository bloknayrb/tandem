/**
 * The words a poll's response carries: tool descriptions, directives, document labels and the local-period lines.
 */
import { crossBasename } from "../../shared/cross-basename.js";
import { CHAT_ACK_RULE } from "../../shared/launcher/contract.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { getOpenDocs } from "../mcp/document.js";
import { decodeCursor, START_CURSOR } from "../mcp/inbox-cursor.js";
import { mcpStructured } from "../mcp/response.js";
import { readModeProvenance, readModeState, reportedMode } from "../mode.js";
import { emptyActivity, type PollScope } from "./types.js";

/**
 * Appended to the `tandem_checkInbox` summary whenever chat is present. The inbox
 * is the one place every population converges (supervisor child, hand-launched
 * poller, monitor and ws wakes), so it is the carrier that cannot be missed; the
 * skill, the `tandem_reply` description and the supervisor prompts restate it.
 * The rule itself is `CHAT_ACK_RULE`, shared with those carriers; this adds a
 * leading reason (the user sees nothing until Claude replies) and the two
 * inbox-specific clauses about batches and repeats.
 */
export const CHAT_ACK_DIRECTIVE = `The user sees nothing in chat until you reply. ${CHAT_ACK_RULE} If several arrived together, reply to the latest. Skip any you have already answered`;

/**
 * Follows `CHAT_ACK_DIRECTIVE` in the summary of a scoped poll (ownership on,
 * the flip): a reply naming a message another session answers is refused, and
 * the refusal carries what to do instead.
 */
export const CHAT_REFUSED_DIRECTIVE =
  "If a reply is refused because another session answers that message, do not send it again; do what the refusal says";

/**
 * `tandem_checkInbox`'s description. Two texts, chosen once per registration
 * by the same flag that decides its `ownership` output field: the second is
 * the lit server's (#2358 ADR-054's flip amendment; the flip-blocker row on
 * this description), where a poll reads only what is the caller's to answer.
 * The first is master's from before ownership, byte for byte, for a build or
 * test run with ownership off.
 */
export const CHECK_INBOX_DESCRIPTION =
  "Return what the user did that you have not yet acknowledged — comments, chat, replies and accept/dismiss decisions on your annotations — plus the collaboration `mode` and `activity`. Pass back the `cursor` your previous poll returned (`\"start\"` on your first): each item repeats on every poll until you pass a cursor from a response that held it, so a lost response loses nothing, and once a poll of yours has read a document, another session's polls never hide its items from you (\"start\" skips what another session acknowledged). Chat is marked read when you acknowledge it, and a chat message you answered with tandem_reply `replyTo` is not repeated. Never invent or edit a cursor. Without one, each item is returned once, shared by every caller that omits it. Omit `documentId` to cover every open document: each item carries its `documentId`, so pass that id when acting on it: the id-keyed tools (tandem_resolveAnnotation, tandem_editAnnotation, tandem_removeAnnotation, tandem_annotationReply) find the item's document themselves, but the range-keyed ones (tandem_comment, tandem_edit) target the active document when called without one. A malformed stored record is left out, counted in `summary` and retried. `activity` describes only the active document (`activity.documentId`); `chatMessages` spans every document. Works with no document open. This is the authoritative delivery path: a push cannot be confirmed to have reached you, so nothing here is suppressed on its strength; `alreadyPushed: true` describes the server's side only. Never returns user notes or other private records. In solo mode the user's comments and replies are held until the mode returns to tandem. `activity.selectedText` is the most recent non-empty selection, not necessarily the current one (it is not cleared when focus leaves the editor), and `activity.selectionAt` is when the user made it. If the text at that selection has changed since (e.g. you edited a document no editor is showing), both are null.";
export const CHECK_INBOX_DESCRIPTION_OWNED =
  "Return what the user did that you have not yet acknowledged — comments, chat, replies and accept/dismiss decisions on your annotations — plus the collaboration `mode` and `activity`. You are handed only what is yours to answer: the open documents you hold or may take now (`ownership.holding`; `ownership.notYours` lists those another session answers) and your chat. `holding` is the truth; `ownership.changed` only explains past changes to it, may be incomplete, and changes nothing you may do. Pass back the `cursor` your previous poll returned (`\"start\"` on your first): each item repeats until you pass a cursor from a response that held it, so a lost response loses nothing, except an accept/dismiss notice whose document has left you. When a document changes hands, its items are handed again, unmarked, to whoever answers it now. Chat is marked read when you acknowledge it; one answered by your final tandem_reply `replyTo` is not repeated; a reply to chat not yours is refused. Never invent or edit a cursor. Without one, each item is returned once, shared by every caller that omits it. Omit `documentId` to cover all of that. Pass an item's `documentId` when acting on it: the id-keyed tools (tandem_resolveAnnotation, tandem_editAnnotation, tandem_removeAnnotation, tandem_annotationReply) find the item's document themselves, but the range-keyed ones (tandem_comment, tandem_edit) target the active document when called without one. A malformed stored record is left out, counted in `summary` and retried. `activity` describes only the active document (`activity.documentId`). Works with no document open. Authoritative: nothing is suppressed because it was pushed; `alreadyPushed: true` describes the server's side only. Never returns user notes or private records. Solo mode holds user comments and replies. `activity.selectedText` is the latest non-empty selection, not necessarily the current one, made at `activity.selectionAt`; both are null if that text has changed since.";

/**
 * Leads `tandem_checkInbox`'s summary when the poll read no document: a named
 * one that is not open, or nothing open at all. Deliberately carries no "call
 * tandem_open" advice: opening a document is something Claude does only when
 * the user asks. (A default poll with tabs open but none ACTIVE is not here
 * any more — #2187 made it read every open document.)
 */
export function noDocumentInboxNote(requestedId: string | undefined): string {
  return requestedId !== undefined
    ? `Document ${requestedId} is not open (tandem_listDocuments lists the open ones), so only chat is shown.`
    : "No document is open.";
}

/**
 * How the summary names each document: its file's basename, or — when two of
 * the documents in play share one (PR #2225 review) — `<basename>
 * (<documentId>)`, so "notes.md" never stands for two files. The active
 * document joins the collision set though it is never listed: a background
 * `notes.md` must not read as the active one.
 */
export function documentLabels(
  ids: Iterable<string>,
  activityDocumentId: string | null,
  closedNames?: ReadonlyMap<string, string>,
): Map<string, string> {
  documentLabelCalls++;
  const openDocs = getOpenDocs();
  // An open document's own name first; a closed one by the name its close
  // notice stored (the change-notice PR, R8.3), else its id.
  const basename = (id: string): string => {
    const doc = openDocs.get(id);
    if (doc) return crossBasename(doc.filePath) || id;
    return closedNames?.get(id) ?? id;
  };
  const named = new Set(ids);
  const counts = new Map<string, number>();
  const inPlay = new Set([...named, ...(activityDocumentId !== null ? [activityDocumentId] : [])]);
  for (const id of inPlay) {
    const name = basename(id);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  // A closed document named by its stored name is told apart from any open
  // document of the same name, in play or not.
  const openNames =
    closedNames && closedNames.size > 0
      ? new Set([...openDocs.values()].map((doc) => crossBasename(doc.filePath)))
      : undefined;
  return new Map(
    [...named].map((id): [string, string] => {
      const name = basename(id);
      const closedCollides =
        openNames !== undefined && !openDocs.has(id) && closedNames?.get(id) === name
          ? openNames.has(name)
          : false;
      return [id, (counts.get(name) ?? 0) > 1 || closedCollides ? `${name} (${id})` : name];
    }),
  );
}

/**
 * The local period's status line (#1123 A2, R1.2): one constant sentence-set,
 * with no model name, endpoint, time or count. It says why the inbox is
 * empty, that Claude finishes its step and takes no new work from Tandem, and
 * that a wake watch already running stays running. It never tells any Claude
 * to arm a watch or where to reply (pinned by a test).
 */
export const LOCAL_PERIOD_STATUS_LINE =
  "Tandem chat is set to be answered by a local model, and nothing in Tandem is handed to you while it is. Finish the step you are on and take no new work from Tandem. You do not need to wait for this; a later poll will no longer carry this line once chat is answered by Claude again. If you already have a Tandem wake watch running, leave it running.";

/** The R2.4 sentence: chat owed to Claude at the switch, handed after it,
 *  named by id (so a poll mixing old and new chat says which are old). No
 *  trailing full stop: the summary's join adds it. */
export function owedAtSwitchSentence(
  ids: readonly string[],
  allIds: readonly string[] = ids,
): string {
  // The ids are client-written: one is named only when it is a plain id that
  // no other message in the poll shares, so nothing else is spliced into
  // Tandem's own words (round-1 security re-review). Otherwise the sentence
  // says the same without naming them.
  const nameable = ids.every(
    (id) => SAFE_CHAT_ID.test(id) && allIds.filter((other) => other === id).length === 1,
  );
  if (!nameable) {
    return "Some of the chat messages in this poll were sent before Tandem chat was switched to a local model";
  }
  return `${ids.length === 1 ? "Chat message" : "Chat messages"} ${ids.join(", ")} ${ids.length === 1 ? "was" : "were"} sent before Tandem chat was switched to a local model`;
}

/** A chat message id plain enough to name in the summary. */
const SAFE_CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The poll during the local period (R1.1): no chat, comments, replies,
 * notices or activity, `hasNew: false`, the other required fields as master
 * fills them, and the cursor exactly as passed when it is one this server can
 * read (otherwise the start cursor, master's answer). The ownership field is
 * left out: no scope was computed (R1.3).
 */
export function localPeriodInbox(cursor: string | undefined) {
  const decoded = cursor ? decodeCursor(cursor) : null;
  const response = {
    summary: LOCAL_PERIOD_STATUS_LINE,
    hasNew: false,
    mode: reportedMode(readModeState()),
    modeProvenance: readModeProvenance(),
    storeReadOnly: isStoreReadOnly(),
    userActions: [],
    userResponses: [],
    userReplies: [],
    chatMessages: [],
    activity: emptyActivity(),
    cursor: cursor && decoded?.recognised ? cursor : START_CURSOR,
    localModelAnswersChat: true as const,
  };
  return mcpStructured(response);
}

/** How many times `documentLabels` ran (R8.4 pins one call per poll). */
let documentLabelCalls = 0;

/** The count of `documentLabels` calls since the process started, for a test. */
export function documentLabelCallsForTests(): number {
  return documentLabelCalls;
}

/** A queued change notice as `ownership.changed` returns it: exactly its three keys (R1.1). */
type ChangedEntry = Pick<
  ReturnType<PollScope["changes"]>[number],
  "documentId" | "change" | "cause"
>;

export function changedEntry(notice: ChangedEntry): ChangedEntry {
  return { documentId: notice.documentId, change: notice.change, cause: notice.cause };
}

/** The two loss causes the summary names (R8.1); a lapse is not named. */
export type NamedLoss = "another session took it" | "its tab was closed";

export function isNamedLoss(cause: string): cause is NamedLoss {
  return cause === "another session took it" || cause === "its tab was closed";
}

/** Each document's last `lost` notice, in the order the documents were first lost. */
export function lastLosses<T extends { documentId: string; change: string }>(
  notices: readonly T[],
): Map<string, T> {
  const last = new Map<string, T>();
  for (const notice of notices) if (notice.change === "lost") last.set(notice.documentId, notice);
  return last;
}
