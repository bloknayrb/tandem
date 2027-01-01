/**
 * Who answers chat, as the app window shows it (#1123 part B): the local
 * period, the status pill's local label, the line above the composer, the
 * pickup row's inputs, the notice rows' live-region text, and the two store
 * triggers that come from reactive state.
 *
 * Moved out of `App.svelte` unchanged (tech-debt plan step D3, step 7). This is
 * the window's one view over the store: unlike `createChatAnswerer`, which any
 * component may call, call this once, during component init, because it owns
 * two effects, a timer and its `onDestroy`. Read the returned getters where the
 * value is used; never destructure the result.
 */
import { onDestroy, untrack } from "svelte";
import type { PublishedOwnerFields } from "../../shared/ownership-published";
import type { ChatMessage } from "../../shared/types";
import { withLocalModel } from "../ownership/local-model-line";
import { composerLine } from "../ownership/owner-view";
import type { AiReadiness } from "./useAiReadiness.svelte";
import {
  createChatAnswerer,
  localChatSettingFor,
  noteCtrlSynced,
  noteHeld,
  noteNoticeRowArrived,
} from "./useChatAnswerer.svelte";
import type { createYjsSync } from "./yjsSync.svelte";

export interface ChatAnswererViewDeps {
  /** Passed whole and never destructured: its members are getters over state. */
  yjsSync: Pick<
    ReturnType<typeof createYjsSync>,
    "activeTabId" | "ownershipSummary" | "chatOwners" | "bootstrapYdoc" | "ctrlInitialSyncComplete"
  >;
  aiReadiness: Pick<AiReadiness, "launcherHeldForLocalModel" | "launcherHeldKnown">;
  /** `licenseStore.ui.aiOff`. */
  aiOff: () => boolean;
  /** The active document's published owner fields. */
  activeOwnerFields: () => PublishedOwnerFields | undefined;
}

export function createChatAnswererView(deps: ChatAnswererViewDeps) {
  // --- Who answers chat (#1123 part B) -----------------------------------------
  // The editor's read of the switch (`useChatAnswerer`), and what every chat
  // and status surface derives from it.
  const chatAnswerer = createChatAnswerer();
  /** The local period, for the editor (Ruling B-16): a known read wins; the
   *  freshness-gated held flag counts only when the read is not known. */
  const localPeriodNow = $derived(
    chatAnswerer.known
      ? chatAnswerer.answerer === "local"
      : deps.aiReadiness.launcherHeldForLocalModel,
  );
  /** The pill's local label (Ruling B-17), or null. */
  const localChatSetting = $derived(
    localChatSettingFor(chatAnswerer, deps.aiReadiness.launcherHeldForLocalModel),
  );
  /** The composer's "who answers" line (#2358 PR 5b, #2778); null while ownership is off. */
  const ownerComposerLine = $derived(
    withLocalModel(
      composerLine(
        deps.activeOwnerFields(),
        deps.yjsSync.ownershipSummary,
        deps.yjsSync.chatOwners,
      ),
      chatAnswerer,
      localChatSetting,
      deps.aiOff(),
      deps.yjsSync.activeTabId !== null,
    ),
  );
  /** The pickup row's inputs (R5.5). */
  const localPickupInputs = $derived({
    runGeneration: chatAnswerer.runGeneration,
    sentLocal: chatAnswerer.sentLocal,
    readKnownLocal: chatAnswerer.known && chatAnswerer.answerer === "local",
    aiOff: deps.aiOff(),
  });
  /** R6.2: the latest live notice row's text, for the chat's live region. */
  let chatNoticeAnnouncement = $state("");
  let noticeAnnounceTimer: ReturnType<typeof setTimeout> | null = null;
  onDestroy(() => {
    if (noticeAnnounceTimer !== null) clearTimeout(noticeAnnounceTimer);
  });
  /** From `useChatState`'s notice detector (inside an effect): every write is
   *  deferred. Cleared first, so a second identical notice is announced too. */
  function announceNoticeRows(rows: ChatMessage[]) {
    const text = rows[rows.length - 1]?.text ?? "";
    queueMicrotask(() => {
      chatNoticeAnnouncement = "";
      noteNoticeRowArrived();
      if (noticeAnnounceTimer !== null) clearTimeout(noticeAnnounceTimer);
      noticeAnnounceTimer = setTimeout(() => {
        noticeAnnounceTimer = null;
        chatNoticeAnnouncement = text;
      }, 100);
    });
  }
  // R1.2 triggers that come from reactive state. Each entry point writes no
  // `$state` in this frame (the store defers), and runs untracked so the store's
  // own state never becomes a dependency here.
  $effect(() => {
    const doc = deps.yjsSync.bootstrapYdoc;
    const synced = deps.yjsSync.ctrlInitialSyncComplete;
    if (doc && synced) untrack(() => noteCtrlSynced(doc));
  });
  $effect(() => {
    const held = deps.aiReadiness.launcherHeldForLocalModel;
    untrack(() => noteHeld(held));
  });

  return {
    get localPeriodNow() {
      return localPeriodNow;
    },
    /** The same, or null while neither source answers: `localPeriodNow` is then false. */
    get localPeriodKnown(): boolean | null {
      return chatAnswerer.known || deps.aiReadiness.launcherHeldKnown ? localPeriodNow : null;
    },
    get localChatSetting() {
      return localChatSetting;
    },
    get ownerComposerLine() {
      return ownerComposerLine;
    },
    get localPickupInputs() {
      return localPickupInputs;
    },
    get noticeAnnouncement() {
      return chatNoticeAnnouncement;
    },
    announceNoticeRows,
  };
}

export type ChatAnswererView = ReturnType<typeof createChatAnswererView>;
