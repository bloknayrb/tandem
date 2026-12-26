/**
 * What this window still holds when Tandem's server restarts (#2837).
 *
 * The restarted server refuses the window's old Y.Docs, and the rebuild
 * replaces them with what the server has. Anything typed while it was down, or
 * in the last moment before a crash, is only in the old ones. So `capture`
 * keeps their state in memory first, and once a document and the control room
 * are back it is compared with them: if nothing is missing (the ordinary
 * restart) it is dropped without a request or a word, otherwise it goes to
 * `POST /api/document/window-copy`, which keeps the text and adds the comments
 * back, and `report` tells the user.
 * Chat the server never got is written back into the new control room.
 *
 * A scratchpad's own text is not sent: `useScratchpadPersistence` keeps that.
 *
 * Limits, on purpose: the copies live in this window, so closing or reloading
 * it before they are sent loses them. So both ask first, and so does quitting
 * the desktop app (`quit-risk.svelte.ts`).
 */
import * as Y from "yjs";
import { API_WINDOW_COPY } from "../../shared/api-paths.js";
import {
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
  Y_MAP_CHAT_DOCUMENT_NAMES,
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OPEN_DOCUMENTS,
} from "../../shared/constants.js";
import { isScratchpadPath } from "../../shared/paths.js";
import { isInProgressMarker, isSupersededMarker } from "../../shared/sanitize.js";
import type { Annotation, ChatMessage, TandemMode } from "../../shared/types.js";
import {
  bodyHoldsAll,
  type WindowCommentsOutcome,
  type WindowTextOutcome,
} from "../../shared/window-copy.js";
import { MCP_BASE_URL } from "../utils/backend-ports.js";
import { writeUserChat } from "./chat-row.js";
import { onSynced } from "./prepared-rooms.js";
import { hasUnsentText, setCopiesPending, trackUnsentChanges } from "./unsent-changes.svelte.js";

/** What to tell the user about one document. Never made for one that lost nothing. */
export interface WindowCopyReport {
  copyId: string;
  documentId: string;
  fileName: string;
  /** Where the text the server never received is now, or that it could not be kept. */
  text: WindowTextOutcome;
  comments: WindowCommentsOutcome;
}

interface CapturedTab {
  id: string;
  fileName: string;
  filePath: string;
  ydoc: Y.Doc;
}

interface WindowCopy {
  copyId: string;
  /**
   * Shared by the copies of one restart. Once the comments of one ran out of
   * attempts, the others' get one each. Never applied to text, which this
   * window has the only copy of.
   */
  restart: { commentsGaveUp: boolean };
  documentId: string;
  fileName: string;
  /** The install the text belongs to: another server on this port must not get it. */
  installId: string | null;
  state: Uint8Array<ArrayBuffer>;
  unsaved: boolean;
  /** The user's pending annotations in it, by key. */
  comments: string[];
  /** How many of those were made while disconnected, or too soon before to have been saved. */
  offlineComments: number;
}

/** The events of `HocuspocusProvider` this needs. */
interface Connection {
  /** True already for a room made ready before a rebuild (`prepared-rooms.ts`). */
  readonly synced: boolean;
  on(event: "synced", fn: (e: { state: boolean }) => void): unknown;
  on(event: "status", fn: (e: { status: string }) => void): unknown;
  on(event: "unsyncedChanges", fn: (e: { number: number }) => void): unknown;
}

/** The chat this window held at a restart, until the new control room has synced. */
export interface HeldChat {
  rows: ChatMessage[];
  documentNames: Map<string, unknown>;
  since: number;
  installId: string | null;
}

const RETRY_MS = 2000;
/** About a minute of an unreachable, busy or not-yet-ready server. */
const MAX_ATTEMPTS = 30;
/** Generous, for a large copy: a request that never ends would hold up every later one. */
const REQUEST_TIMEOUT_MS = 60_000;

export interface WindowCopies {
  /** Follow a document. Call when its provider is made. */
  track(doc: { id: string; filePath: string }, ydoc: Y.Doc, provider: Connection): void;
  /** Follow a control room. Call when its provider is made, before any document's. */
  trackControl(ydoc: Y.Doc, provider: Connection): void;
  /** Before the old Y.Docs, the control room's included, are destroyed. */
  capture(tabs: readonly CapturedTab[]): void;
  destroy(): void;
}

export function createWindowCopies(deps: {
  getInstallId: () => string | null;
  getMode: () => TandemMode;
  report: (report: WindowCopyReport) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): WindowCopies {
  const request = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const synced = new Map<string, Y.Doc>();
  let openIds: ReadonlySet<string> | null = null;
  let waiting: WindowCopy[] = [];
  /** Sent one after another: the server reads one at a time. */
  let sending = Promise.resolve();
  let unsentCopies = 0;
  let destroyed = false;
  let control: Y.Doc | null = null;
  /** The install `control` belongs to: `getInstallId` already names the new one at `capture`. */
  let controlInstallId: string | null = null;
  /**
   * When the control room was last in sync and then dropped. The status bar's
   * own clock will not do: a refused provider's socket still reports
   * "connected", which clears that before the rebuild.
   */
  let droppedAt: number | null = null;
  let heldChat: HeldChat | null = null;

  /**
   * Not everything held: a copy also carries comments the server had long
   * saved, and the chat its whole history. Quit would ask about those for
   * nothing, on and on for a document that never syncs again.
   */
  function updatePending(): void {
    const text = waiting.some((copy) => copy.unsaved || copy.offlineComments > 0);
    const chat = heldChat !== null && unansweredChat(heldChat).length > 0;
    setCopiesPending(text || chat || unsentCopies > 0);
  }

  function settle(): void {
    if (openIds === null) return;
    const still: WindowCopy[] = [];
    for (const copy of waiting) {
      const live = synced.get(copy.documentId);
      if (live) compare(copy, live);
      else if (openIds.has(copy.documentId)) still.push(copy);
      // Not open any more, so nothing can be added to it. The comments the
      // server had are saved with the file; the others are gone, and said to be.
      else queue(copy, { text: copy.unsaved, comments: 0, lost: copy.offlineComments });
    }
    waiting = still;
    // Not kept past their use: a tab closed later would stay in memory.
    if (waiting.length === 0) synced.clear();
    updatePending();
  }

  function compare(copy: WindowCopy, live: Y.Doc): void {
    const annotations = live.getMap(Y_MAP_ANNOTATIONS);
    const comments = copy.comments.filter((id) => !annotations.has(id)).length;
    let text = false;
    if (copy.unsaved) {
      const old = new Y.Doc();
      Y.applyUpdate(old, copy.state);
      text = !bodyHoldsAll(live, old);
      old.destroy();
    }
    queue(copy, { text, comments, lost: 0 });
  }

  /** `comments` are asked for; `lost` ones are only reported. */
  function queue(
    copy: WindowCopy,
    missing: { text: boolean; comments: number; lost: number },
  ): void {
    if (!missing.text && missing.comments + missing.lost === 0) return;
    const keep = async () => {
      let text: WindowTextOutcome = { kind: "nothing-lost" };
      let comments: WindowCommentsOutcome = { added: 0, unplaced: 0, lost: missing.lost };
      if (missing.text) text = (await send(copy, "text")) ?? { kind: "failed" };
      if (missing.comments > 0) {
        comments = (await send(copy, "comments")) ?? { ...comments, lost: missing.comments };
      }
      const nothing = text.kind === "nothing-lost" && comments.added + comments.lost === 0;
      if (destroyed || nothing) return;
      const { copyId, documentId, fileName } = copy;
      deps.report({ copyId, documentId, fileName, text, comments });
    };
    // Caught, or one failure would stop every copy after it.
    unsentCopies++;
    sending = sending
      .then(keep)
      .catch((err) => console.error("[window-copy] a copy was not handled:", err))
      .then(() => {
        unsentCopies--;
        if (!destroyed) updatePending();
      });
  }

  function send(copy: WindowCopy, part: "text"): Promise<WindowTextOutcome | null>;
  function send(copy: WindowCopy, part: "comments"): Promise<WindowCommentsOutcome | null>;
  /** The server's answer, or null when it could not be asked. */
  async function send(copy: WindowCopy, part: "text" | "comments"): Promise<unknown> {
    const { documentId, copyId } = copy;
    const attempts = part === "comments" && copy.restart.commentsGaveUp ? 1 : MAX_ATTEMPTS;
    for (let attempt = 0; attempt < attempts && !destroyed; attempt++) {
      if (attempt > 0) await sleep(RETRY_MS);
      const installId = deps.getInstallId();
      if (installId === null || installId !== copy.installId) return null;
      const query = new URLSearchParams({ documentId, copyId, part, mode: deps.getMode() });
      try {
        const res = await request(`${MCP_BASE_URL}${API_WINDOW_COPY}?${query}`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: copy.state,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.ok) return await res.json();
        if (res.status !== 409 && res.status !== 503) {
          console.warn("[window-copy] the server refused the copy:", res.status);
          return null;
        }
      } catch (err) {
        console.warn("[window-copy] could not reach the server, trying again:", err);
      }
    }
    if (part === "comments") copy.restart.commentsGaveUp = true;
    return null;
  }

  return {
    track(doc, ydoc, provider) {
      trackUnsentChanges(ydoc, provider, isScratchpadPath(doc.filePath));
      onSynced(provider, ({ state }) => {
        if (!state || waiting.length === 0) return;
        synced.set(doc.id, ydoc);
        settle();
      });
    },

    trackControl(ydoc, provider) {
      trackUnsentChanges(ydoc, provider);
      control = ydoc;
      controlInstallId = deps.getInstallId();
      let everSynced = false;
      provider.on("status", ({ status }) => {
        if (everSynced && status !== "connected") droppedAt ??= Date.now();
      });
      onSynced(provider, ({ state }) => {
        if (!state) return;
        droppedAt = null;
        if (everSynced) return;
        everSynced = true;
        if (heldChat && heldChat.installId !== null && heldChat.installId === controlInstallId) {
          resendLostChat(heldChat, ydoc);
        }
        heldChat = null;
        // Again on every change: a document closed before it synced here would
        // otherwise be waited for without end.
        const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
        const settleOpen = () => {
          if (control !== ydoc) return;
          const open = (meta.get(Y_MAP_OPEN_DOCUMENTS) ?? []) as Array<{ id: string }>;
          openIds = new Set(open.map((doc) => doc.id));
          settle();
        };
        meta.observe(settleOpen);
        settleOpen();
      });
    },

    capture(tabs) {
      if (control && droppedAt !== null) {
        // A second restart before the first one's control room synced keeps both.
        heldChat = {
          rows: [...(heldChat?.rows ?? []), ...chatRows(control)],
          documentNames: new Map(control.getMap(Y_MAP_CHAT_DOCUMENT_NAMES).entries()),
          since: heldChat?.since ?? droppedAt,
          installId: controlInstallId,
        };
      }
      openIds = null;
      const restart = { commentsGaveUp: false };
      synced.clear();
      for (const tab of tabs) {
        // The dirty mirror covers text the server had but had not saved.
        const dirty = tab.ydoc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_DIRTY) === true;
        const unsaved = !isScratchpadPath(tab.filePath) && (hasUnsentText(tab.ydoc) || dirty);
        const comments = ownPendingComments(tab.ydoc);
        if (!unsaved && comments.length === 0) continue;
        waiting.push({
          copyId: crypto.randomUUID(),
          restart,
          documentId: tab.id,
          fileName: tab.fileName,
          installId: controlInstallId,
          state: Y.encodeStateAsUpdate(tab.ydoc) as Uint8Array<ArrayBuffer>,
          unsaved,
          comments,
          offlineComments:
            droppedAt === null
              ? 0
              : madeSince(tab.ydoc, comments, droppedAt - COMMENT_CRASH_MARGIN_MS),
        });
      }
      updatePending();
    },

    destroy() {
      destroyed = true;
      waiting = [];
      setCopiesPending(false);
    },
  };
}

function ownPendingComments(ydoc: Y.Doc): string[] {
  const ids: string[] = [];
  ydoc.getMap(Y_MAP_ANNOTATIONS).forEach((value, id) => {
    const { author, status } = (value ?? {}) as Partial<Annotation>;
    if (author === "user" && status === "pending") ids.push(id);
  });
  return ids;
}

/** The server writes annotations 100 ms after a change; a crash loses that much. */
const COMMENT_CRASH_MARGIN_MS = 1000;

function madeSince(ydoc: Y.Doc, ids: string[], since: number): number {
  const annotations = ydoc.getMap(Y_MAP_ANNOTATIONS);
  return ids.filter((id) => (annotations.get(id) as Annotation).timestamp >= since).length;
}

/** How far back a crash can have lost chat the server had already received. */
const CHAT_CRASH_MARGIN_MS = 60_000;

/** The chat rows of a control room about to be destroyed. */
function chatRows(ctrl: Y.Doc): ChatMessage[] {
  return [...ctrl.getMap(Y_MAP_CHAT).values()] as ChatMessage[];
}

/**
 * The held messages a restarted server may lack: the user's, written since the
 * connection dropped at `since` (less a margin for a crash), that no AI has
 * answered, here or in `newer`. An acknowledgement or a notice is not an answer
 * (`mcp/chat-handled.ts`); a local model's is.
 */
function unansweredChat({ rows, since }: HeldChat, newer: ChatMessage[] = []): ChatMessage[] {
  const answered = new Set(
    [...rows, ...newer]
      .filter(
        (row) =>
          row.author === "claude" &&
          !isInProgressMarker(row.inProgress) &&
          !isSupersededMarker(row.superseded) &&
          row.chatNotice === undefined,
      )
      .flatMap((row) => [...(row.replyTo ? [row.replyTo] : []), ...(row.settles ?? [])]),
  );
  return rows.filter(
    (row) =>
      row.author === "user" &&
      row.timestamp >= since - CHAT_CRASH_MARGIN_MS &&
      !answered.has(row.id),
  );
}

/** Send again the chat messages the synced control room does not have. */
export function resendLostChat(held: HeldChat, ctrl: Y.Doc): void {
  const chat = ctrl.getMap(Y_MAP_CHAT);
  for (const row of unansweredChat(held, chatRows(ctrl))) {
    if (chat.has(row.id)) continue;
    writeUserChat(ctrl, row, row.documentId ? held.documentNames.get(row.documentId) : undefined);
  }
}
