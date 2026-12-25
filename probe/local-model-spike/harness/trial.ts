/**
 * One trial: one chat message, handled the way the product handles it.
 *
 * The harness owns no loop, prompt, tool list or chat request. A trial builds a
 * document, hands a `chat:message` event to the SHIPPED collaborator
 * (`createLocalModelCollaborator`), and reads back what the user's chat row
 * holds afterwards. Whether the document is inlined, how a selection is worded,
 * the temperature, the transport, streaming, the response cap, the per-turn
 * timeout, the run deadline and the turn and tool-call budgets are all decided
 * by product code on the way through; nothing here restates one. A change under
 * `src/server/local-model/` therefore changes what is measured with no edit to
 * this file.
 *
 * What is substituted, and why each is safe for a measurement:
 *  - config resolution: the model comes from the command line, not `models.json`
 *    (the resolver only picks WHICH saved model answers);
 *  - the editing setting: the tier comes from the command line, not
 *    `local-model-settings.json`; the collaborator still reads it through its
 *    own `editingState` seam, per run and per tool call;
 *  - the licence decision: injected as "admitted" (the gate ships dark, and a
 *    refused run produces no reply to measure);
 *  - the unusable-model notice and the "answering model changed" notice: never
 *    reached, their seams are injected inert so nothing is written to app data;
 *  - who answers chat (PR #2417): set to the local model, and never changed
 *    during a trial (with Claude chosen the collaborator runs nothing);
 *  - the event queue: the event is handed to `onEvent` directly, so a selection
 *    is given in the event payload instead of through the queue's selection
 *    buffer. The collaborator reads only `payload.selection.selectedText`.
 * Solo/Tandem is NOT substituted: the collaborator's own `readModeState()` and
 * `leftTandemEpoch()` run against the in-process control document, which the
 * trial sets to Tandem. In Solo the product runs the chat tier only; the
 * harness does not measure Solo.
 */
import type * as Y from "yjs";

import { addDoc, removeDoc } from "../../../src/server/documents/registry-testing.js";
import { loadMarkdown } from "../../../src/server/file-io/markdown.js";
import {
  type CollaboratorDeps,
  createLocalModelCollaborator,
} from "../../../src/server/local-model/collaborator.js";
import {
  type LocalModelConfig,
  type LoopResult,
  type RunTurnOpts,
  runLocalModelTurn,
} from "../../../src/server/local-model/index.js";
import { extractText } from "../../../src/server/mcp/document-model.js";
import { findOccurrence } from "../../../src/server/mcp/navigation.js";
import { subscribe as subscribeNotifications } from "../../../src/server/notifications.js";
import { getOrCreateDocument, removeDocument } from "../../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../../src/shared/constants.js";
import type { TandemEvent } from "../../../src/shared/events/types.js";
import { withInternal } from "../../../src/shared/origins.js";
import { isShownTextEmpty, ThinkFilter } from "../../../src/server/local-model/think-filter.js";
import { type FetchTap, installFetchTap, type TapRecord } from "./fetch-tap.js";

export type Tier = "chat" | "editing";

export interface TrialInput {
  /** The document, as markdown. */
  markdown: string;
  /** The user's chat message. */
  prompt: string;
  /** Text the user has selected, verbatim from the document, if any. */
  selectedText?: string;
  tier: Tier;
  config: LocalModelConfig;
}

/** One model turn as the user's chat saw it stream. */
export interface TurnText {
  turn: number;
  /** Everything streamed as content during this turn. */
  text: string;
  /** The turn ended in tool calls (so its text was a preamble). Null when the
   *  turn never reached its end (a timeout or an error cut it). */
  hadToolCalls: boolean | null;
}

export interface WrittenAnnotation {
  id: string;
  kind: "comment" | "replacement";
  content: string;
  suggestedText?: string;
  range: { from: number; to: number } | null;
  /** The document text under the stored range, for the reader. */
  anchoredText: string;
}

export interface WrittenReply {
  id: string;
  annotationId: string;
  text: string;
}

/** What actually landed in the document during the run: the measure every
 *  claim in a reply is judged against. */
export interface WriteLog {
  annotations: WrittenAnnotation[];
  replies: WrittenReply[];
}

export interface TrialObservation {
  /** The text the user's chat row holds once the run is over ("" when there is no row). */
  reply: string;
  /** How many chat rows the run produced (0 or 1). */
  replyRows: number;
  turns: TurnText[];
  /** The shipped loop's own result; null when the collaborator never ran a turn. */
  loop: Pick<LoopResult, "metrics" | "steps" | "finalContent"> | null;
  /** What the collaborator handed the shipped turn runner (functions omitted). */
  turnOpts: {
    keys: string[];
    task: string;
    includeFullText: boolean | undefined;
    maxResponseBytes: number | undefined;
    temperature: number | undefined;
    timeoutMs: number | undefined;
    maxTurns: number | undefined;
    maxToolCalls: number | undefined;
    hasHistory: boolean;
  } | null;
  /** Each tool result the product handed back to the model, in order. */
  toolResults: { name: string; content: string }[];
  /** In-app notices the run raised (the user sees these beside the chat). */
  notices: { severity: string; message: string }[];
  writes: WriteLog;
  /** The document's flat text (what quotes are checked against). */
  documentText: string;
  fetches: TapRecord[];
  /** The first content delta of any kind, raw (inline reasoning included). */
  timeToFirstTextMs: number | null;
  /** The first visible character the product would show: inline `<think>`
   *  reasoning and whitespace do not count (#1123 part C, R5.2). */
  timeToFirstShownTextMs: number | null;
  /** The chat notices the product posted about this message (part C, R5.4):
   *  never the model's reply, never scored. */
  chatNotices: { kind: string; text: string }[];
  totalMs: number;
}

/**
 * The longest selection the product's editor sends whole. Beyond it the client
 * cuts the text (`src/client/editor/extensions/awareness.ts`), so a longer
 * selection here would be text the product never gives a model. Restated
 * because the client module cannot be imported in Node; pinned against the
 * client's source by `tests/server/local-model/harness/scenarios.test.ts`.
 */
export const CLIENT_SELECTION_MAX = 200;

let trialCounter = 0;

function setTandemMode(): void {
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "tandem"));
}

function readWrites(ydoc: Y.Doc, documentText: string): WriteLog {
  const annMap = ydoc.getMap(Y_MAP_ANNOTATIONS).toJSON() as Record<
    string,
    { content?: string; suggestedText?: string; range?: { from: number; to: number } }
  >;
  const annotations: WrittenAnnotation[] = Object.entries(annMap).map(([id, v]) => ({
    id,
    kind: v.suggestedText !== undefined ? "replacement" : "comment",
    content: v.content ?? "",
    ...(v.suggestedText !== undefined ? { suggestedText: v.suggestedText } : {}),
    range: v.range ?? null,
    anchoredText: v.range ? documentText.slice(v.range.from, v.range.to) : "",
  }));
  const replyMap = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).toJSON() as Record<
    string,
    { id?: string; annotationId?: string; text?: string }
  >;
  const replies: WrittenReply[] = Object.entries(replyMap).map(([key, v]) => ({
    id: v.id ?? key,
    annotationId: v.annotationId ?? "",
    text: v.text ?? "",
  }));
  return { annotations, replies };
}

/** The model's reply rows for this message (exported for its test). */
export function chatRowsFor(messageId: string): string[] {
  const rows = [...getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT).values()] as {
    author?: string;
    replyTo?: string;
    text?: string;
    chatNotice?: unknown;
  }[];
  // A row carrying `chatNotice` is a notice the product posts about the turn,
  // not the model's reply, and is never scored. A trial always has a document
  // and a model (so PR #2417's two notices are not expected), but a run that
  // finished cleanly and showed nothing gets the no-reply notice (#1123 part
  // C); `chatNoticesFor` reads those.
  return rows
    .filter((r) => r.author === "claude" && r.replyTo === messageId && r.chatNotice === undefined)
    .map((r) => r.text ?? "");
}

/** The chat notices posted about this message (exported for its test). */
export function chatNoticesFor(messageId: string): { kind: string; text: string }[] {
  const rows = [...getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT).values()] as {
    replyTo?: string;
    text?: string;
    chatNotice?: unknown;
  }[];
  return rows
    .filter((r) => r.replyTo === messageId && typeof r.chatNotice === "string")
    .map((r) => ({ kind: String(r.chatNotice), text: r.text ?? "" }));
}

/**
 * The collaborator's dependencies for a trial. EVERY seam is injected: several
 * defaults read or write records under the app-data directory.
 */
export function trialDeps(
  input: Pick<TrialInput, "tier" | "config">,
  runTurn: CollaboratorDeps["runTurn"],
): Required<CollaboratorDeps> {
  return {
    runTurn,
    resolveConfig: () => input.config,
    subscribe: () => {},
    unsubscribe: () => {},
    aiRefusal: () => null,
    diagnose: () => null,
    editingState: () => ({ enabled: input.tier === "editing", offEpoch: 0 }),
    onModelsChanged: () => () => {},
    answering: () => null,
    // The switch set to the local model (PR #2417): with Claude chosen, the
    // collaborator runs nothing. Never told of a change: a trial does not move it.
    chatAnswerer: () => "local",
    onChatAnswererChanged: () => () => {},
    announced: { wasAnnounced: () => true, announce: () => {}, none: () => {} },
  };
}

export async function runTrial(input: TrialInput): Promise<TrialObservation> {
  trialCounter += 1;
  const docId = `harness-trial-${process.pid}-${trialCounter}`;
  const messageId = `harness-msg-${process.pid}-${trialCounter}`;

  const ydoc = getOrCreateDocument(docId);
  loadMarkdown(ydoc, input.markdown);
  const documentText = extractText(ydoc);
  if (
    ydoc.getMap(Y_MAP_ANNOTATIONS).size !== 0 ||
    ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).size !== 0
  ) {
    throw new Error("trial document is not empty of annotations before the message");
  }
  addDoc(docId, {
    id: docId,
    filePath: `harness://${docId}.md`,
    format: "md",
    readOnly: false,
    source: "file",
  });
  setTandemMode();
  // The user's own chat row, as the editor writes it before the event fires.
  // The product writes the run state on it and posts its no-reply notice only
  // while it exists (#1123 part C). `withInternal`, not `withBrowser`: the
  // trial hands the event to `onEvent` itself, so no queue event is wanted.
  // Nothing in the row reaches the model: the task comes from the event.
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () =>
    ctrl.getMap(Y_MAP_CHAT).set(messageId, {
      id: messageId,
      author: "user",
      text: input.prompt,
      timestamp: Date.now(),
      read: false,
      documentId: docId,
    }),
  );

  const cleanup = () => {
    removeDoc(docId);
    removeDocument(docId);
    ydoc.destroy();
  };

  // Checked before anything is installed, so a refused selection leaves no
  // fetch wrapper, subscriber or document behind.
  let selection: { from: number; to: number; selectedText: string } | undefined;
  if (input.selectedText !== undefined) {
    if (input.selectedText.length > CLIENT_SELECTION_MAX || input.selectedText.includes("\n")) {
      cleanup();
      throw new Error(
        `trial selection is not one the editor can send (over ${CLIENT_SELECTION_MAX} characters, or spans blocks)`,
      );
    }
    const hit = findOccurrence(documentText, input.selectedText, 1);
    if ("error" in hit) {
      cleanup();
      throw new Error(`trial selection is not in the document: ${JSON.stringify(input.selectedText)}`);
    }
    selection = { from: hit.from, to: hit.to, selectedText: input.selectedText };
  }

  const turns: TurnText[] = [];
  let currentText = "";
  let turnIndex = 0;
  let firstTextAt: number | null = null;
  let firstShownAt: number | null = null;
  // Its own filter, the product's class, fed the same deltas: what the user
  // would be shown, for the shown time to first text. Reset per turn as the
  // sink's is.
  const shown = new ThinkFilter(Number.POSITIVE_INFINITY);
  const seen: {
    loop: TrialObservation["loop"];
    turnOpts: TrialObservation["turnOpts"];
    toolResults: TrialObservation["toolResults"];
  } = { loop: null, turnOpts: null, toolResults: [] };

  const notices: TrialObservation["notices"] = [];
  const stopNotices = subscribeNotifications((n) => {
    if (n.documentId === undefined || n.documentId === docId) {
      notices.push({ severity: n.severity ?? "", message: n.message });
    }
  });

  // The injected turn runner: the SHIPPED one, with the two streaming callbacks
  // teed so each turn's text is kept. Every other option passes through as the
  // collaborator set it.
  const runTurn = async (opts: RunTurnOpts): Promise<LoopResult> => {
    seen.turnOpts = {
      keys: Object.keys(opts).sort(),
      task: opts.task,
      includeFullText: opts.includeFullText,
      maxResponseBytes: opts.maxResponseBytes,
      temperature: opts.temperature,
      timeoutMs: opts.timeoutMs,
      maxTurns: opts.maxTurns,
      maxToolCalls: opts.maxToolCalls,
      hasHistory: opts.history !== undefined,
    };
    const result = await runLocalModelTurn({
      ...opts,
      onContentDelta: (delta) => {
        if (firstTextAt === null && delta.length > 0) firstTextAt = Date.now();
        let visible = shown.push(delta);
        const cut = shown.takeCut();
        if (cut !== null) {
          // What was shown so far was leaked reasoning, not the answer (#2471).
          firstShownAt = null;
          visible = visible.slice(cut.at);
        }
        if (firstShownAt === null && !isShownTextEmpty(visible)) firstShownAt = Date.now();
        currentText += delta;
        opts.onContentDelta?.(delta);
      },
      onTurnEnd: (info) => {
        turnIndex += 1;
        turns.push({ turn: turnIndex, text: currentText, hadToolCalls: info.hadToolCalls });
        currentText = "";
        shown.finish(false);
        opts.onTurnEnd?.(info);
      },
    });
    // A turn cut before its end (timeout, error, abort) never reports a turn
    // end, but the user may have watched its text stream.
    if (currentText.length > 0) {
      turnIndex += 1;
      turns.push({ turn: turnIndex, text: currentText, hadToolCalls: null });
      currentText = "";
    }
    seen.loop = {
      metrics: result.metrics,
      steps: result.steps,
      finalContent: result.finalContent,
    };
    seen.toolResults = result.messages
      .filter((m) => m.role === "tool")
      .map((m) => ({ name: m.tool_name ?? "", content: m.content }));
    return result;
  };

  const collab = createLocalModelCollaborator(trialDeps(input, runTurn));
  const tap: FetchTap = installFetchTap();
  const started = Date.now();

  const event: TandemEvent = {
    id: `harness-evt-${process.pid}-${trialCounter}`,
    type: "chat:message",
    timestamp: started,
    documentId: docId,
    payload: {
      messageId,
      text: input.prompt,
      replyTo: null,
      anchor: null,
      ...(selection ? { selection } : {}),
    },
  };

  try {
    collab.onEvent(event);
    // `onEvent` hands the run off on a microtask; let it claim the slot first.
    await Promise.resolve();
    await collab.__awaitCurrent();
    await collab.stop();
    await tap.settle();

    const rows = chatRowsFor(messageId);
    return {
      reply: rows[0] ?? "",
      replyRows: rows.length,
      turns,
      loop: seen.loop,
      turnOpts: seen.turnOpts,
      toolResults: seen.toolResults,
      notices,
      writes: readWrites(ydoc, documentText),
      documentText,
      fetches: tap.records,
      timeToFirstTextMs: firstTextAt === null ? null : firstTextAt - started,
      timeToFirstShownTextMs: firstShownAt === null ? null : firstShownAt - started,
      chatNotices: chatNoticesFor(messageId),
      totalMs: Date.now() - started,
    };
  } finally {
    tap.restore();
    stopNotices();
    cleanup();
  }
}
