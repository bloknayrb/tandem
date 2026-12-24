import { BYO_MODELS_ENABLED } from "../../shared/constants";
import type { ChatAnswerer } from "../../shared/models/contract";
import type {
  ChatAnswererReadStatus,
  LocalChatSetting,
  LocalModelReadState,
} from "../hooks/useChatAnswerer.svelte";
import type { SettingsSectionId } from "../settings/destinations";
import { type ComposerLine, NO_AI_TEXT } from "./owner-view";

/**
 * The composer's "who answers" line once the chat setting is taken into
 * account (#2778). `composerLine` knows only which session owns the document,
 * and while chat is set to the local model the server gives every chat to that
 * model, whoever owns the document. So the line it answers is right only while
 * chat is known to be set to the connected assistant.
 *
 * One exception, on purpose: where the setting can't be read at all, a line that
 * names a session stays, because it is right for everyone who has not switched
 * chat to a local model. Only "No AI will answer" is replaced there.
 *
 * Tandem does not test the model between messages, so {@link LOCAL_LINE} says
 * where a message goes, not that it will be answered. A server that is down is
 * reported in the chat after the message is sent.
 */

interface ChatAnswererRead {
  readonly status: ChatAnswererReadStatus;
  readonly answerer: ChatAnswerer;
  readonly localModelState: LocalModelReadState;
}

const LOCAL_LINE: ComposerLine = { kind: "to", text: "→ Your local model" };
/** The server refuses a chat with no document while chat is local. */
const LOCAL_NEEDS_DOCUMENT: ComposerLine = {
  kind: "none",
  text: "Open a document first. Your local model answers about an open document.",
};
/** The setting it opens names the reason (no Default, no Endpoint, …). */
const LOCAL_UNUSABLE: ComposerLine = {
  kind: "none",
  text: `${NO_AI_TEXT} — your local model can't be used (see Settings)`,
  remedy: "chat-answerer",
};
const LOCAL_NOT_CHOSEN: ComposerLine = {
  kind: "none",
  text: `${NO_AI_TEXT} — chat is not set to your local model`,
  remedy: "chat-answerer",
};
/** Where each remedy that opens Settings lands. */
export const REMEDY_SECTION = {
  settings: "connect-app",
  "chat-answerer": "chat-answerer",
} as const satisfies Record<string, SettingsSectionId>;
const UNCHECKED_TEXT = "Tandem couldn't check who answers chat";

/** The server's own order: it asks for a document before it looks at the model. */
function localLine(setting: LocalChatSetting, hasDocument: boolean): ComposerLine {
  if (!hasDocument) return LOCAL_NEEDS_DOCUMENT;
  return setting === "unusable" ? LOCAL_UNUSABLE : LOCAL_LINE;
}

export function withLocalModel(
  line: ComposerLine | null,
  read: ChatAnswererRead,
  setting: LocalChatSetting | null,
  aiOff: boolean,
  hasDocument: boolean,
): ComposerLine | null {
  // A null line is ownership off; with the licence refusing AI, no model answers.
  if (!BYO_MODELS_ENABLED || line === null || aiOff) return line;
  if (setting !== null) return localLine(setting, hasDocument);
  if (read.status === "pending") return null;
  if (line.kind === "to") return line;
  switch (read.status) {
    case "known":
      // Start and the failed-connection text keep their own remedy.
      return line.text === NO_AI_TEXT &&
        line.remedy === "settings" &&
        read.localModelState === "usable"
        ? LOCAL_NOT_CHOSEN
        : line;
    case "unavailable":
      // This server has no local models.
      return line;
    default:
      // The local model may be the one answering: don't say nobody will.
      return {
        kind: "none",
        text: UNCHECKED_TEXT,
        remedy: line.remedy === "start" ? "start" : "chat-answerer",
      };
  }
}
