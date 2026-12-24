import { BYO_MODELS_ENABLED } from "../../shared/constants";
import { isInProgressMarker } from "../../shared/sanitize";
import { type ChatMessage, isChatNoticeRow } from "../../shared/types";
import type { ReplyPhase } from "./unfinished-replies";

/**
 * Picks out the Claude chat replies that arrived *live* (#2168): the ones a
 * notification, flash or chime may announce. Pure — no Svelte, no DOM — so the
 * ordering cases below are unit-testable.
 *
 * The hard part is not announcing history. These guards keep it out:
 *
 * - **The `synced` gate.** Yjs runs the chat observer BEFORE the provider emits
 *   `synced`, so the first message list a consumer sees is the whole history
 *   while the sync flag is still false. Nothing qualifies until `synced` is
 *   true.
 * - **The synchronous baseline.** It is the id list `yjsSync` captures inside
 *   the provider's `synced` callback (`ctrlInitialClaudeMessageIds`). It is
 *   NOT "whatever is present the first time we look": a reply that lands
 *   between `synced` and the first effect run is genuinely new and must not be
 *   swallowed into the baseline — the same rule `yjsSync` states for chat seen.
 * - **Re-seeding on every new `Y.Doc`.** A server restart means a new
 *   generation, and a new generation means the ctrl provider is rebuilt on a
 *   NEW doc, which syncs the full history again. So the known set is keyed on
 *   doc identity and re-seeded from that doc's baseline.
 * - **`known` is keyed on message id**, so a reply is announced at most once
 *   per doc, however often the list is re-observed.
 * - **A same-doc reconnect receives only the delta.** It keeps the doc and its
 *   state, so it correctly does not re-seed, and whatever it delivers is a
 *   reply this client has genuinely not seen — however late it arrives.
 * - **An unfinished reply waits** (#2499): the local model's row is announced
 *   when its run ends, not when its first words appear.
 * - **The dispatcher** (`chat-attention.ts`) then coalesces, rate-limits an
 *   away window to one announcement per 30 s, drops anything another window
 *   has already acknowledged (`isSeen`), and lets an active window only chime.
 *
 * `staleMs` is a backstop, not the mechanism, and it applies ONLY on the pass
 * that seeds a new doc: a reply older than that, outside the baseline, is
 * history that slipped past it (the server and client share one clock on
 * loopback, so the comparison is sound). On an already-seeded doc every unknown
 * reply is a live delta, so a reply that reaches Tandem late — after a lost
 * connection, say — still announces.
 */
export interface ReplyDetector {
  observe(input: {
    doc: object;
    synced: boolean;
    baselineIds: readonly string[];
    messages: readonly ChatMessage[];
    /** Ids still streaming (local-model collaborator, `Y_MAP_CHAT_STREAM`). */
    streamingIds: ReadonlySet<string>;
    /** Rows whose run has not finished, or never will (`unfinishedReplies`). */
    unfinished?: ReadonlyMap<string, ReplyPhase>;
  }): ChatMessage[];
}

export function createReplyDetector(
  options: {
    now?: () => number;
    staleMs?: number;
    /**
     * Which Claude-authored rows this detector picks out (#1123 part B, R6.2).
     * `"replies"` (the default): every row but a notice row (`isChatNoticeRow`)
     * while `BYO_MODELS_ENABLED` is on — a notice is announced in the chat
     * panel's live region only, never chimed or notified. `"notices"`: only
     * notice rows, for that live region and the chat-answerer store's
     * trigger; nothing while the flag is off.
     */
    select?: "replies" | "notices";
  } = {},
): ReplyDetector {
  const now = options.now ?? Date.now;
  const select = options.select ?? "replies";
  const wanted = (message: ChatMessage): boolean => {
    if (!BYO_MODELS_ENABLED) return select === "replies";
    return isChatNoticeRow(message) === (select === "notices");
  };
  const staleMs = options.staleMs ?? 60_000;
  let seededFor: object | null = null;
  let known = new Set<string>();

  return {
    observe({ doc, synced, baselineIds, messages, streamingIds, unfinished }) {
      if (!synced) return [];
      const seeding = seededFor !== doc;
      if (seeding) {
        seededFor = doc;
        known = new Set(baselineIds);
      }
      const fresh: ChatMessage[] = [];
      const cutoff = seeding ? now() - staleMs : Number.NEGATIVE_INFINITY;
      for (const message of messages) {
        const phase = unfinished?.get(message.id);
        // A reply still being written is not known yet, whatever was thought of
        // it: it may be in the baseline (the window loaded mid-reply), or have
        // read `silent` for a moment, judged by the run id of the server that
        // stopped before the new one's was read (#2499).
        if (phase === "running") known.delete(message.id);
        if (message.author !== "claude" || known.has(message.id) || !wanted(message)) continue;
        // A reply still being written is left unknown and announced once it is
        // complete, with its whole text (#2499). The local model mints its row
        // at its first flush, before the `Y_MAP_CHAT_STREAM` sidecar exists,
        // so the sidecar alone does not say so: its run on the user's message
        // does. A held row is announced on a later, non-seeding pass, so its
        // timestamp (the first flush) is never measured against the cutoff.
        if (phase === "running" || streamingIds.has(message.id)) continue;
        known.add(message.id);
        if (phase === "silent") continue;
        // The ack-before-work reply (#2165) means "working on it", which the
        // pickup row already shows. The answer that follows is the one to
        // announce.
        if (isInProgressMarker(message.inProgress)) continue;
        // Tandem's one-time hello (`greeting: true`, #2227) is NOT skipped like
        // an ack: it is announced, as "Tandem's Claude is ready" rather than
        // "Claude replied" — `buildNotificationText` words it.
        if (message.timestamp < cutoff) continue;
        fresh.push(message);
      }
      return fresh;
    },
  };
}
