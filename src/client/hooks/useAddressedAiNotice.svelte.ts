/**
 * The "addressed AI" notice (#1018 loud failures), moved out of `App.svelte`
 * (tech-debt plan step D3, step 5). `App.svelte` calls
 * `createAddressedAiNotice` once and passes what the handler reads; nothing
 * here owns state beyond one trailing timer.
 *
 * App.svelte's `sendChatMessage` (chat send) and Toolbar ("Send to Claude" comment) dispatch
 * `tandem:addressed-ai` AFTER persisting. Two DIFFERENT silences get a notice
 * here, and they are not the same problem:
 *
 *   1. No agent at all (`chip` non-null: unconfigured/stopped). The message
 *      persists in the Y.Doc and is read whenever an agent next connects.
 *   2. An agent IS attached but nothing is pushing to it — the hand-launched
 *      session. It can read the document; it just won't be TOLD, so the comment
 *      waits for the next `tandem_checkInbox`. This was previously silent: the
 *      handler returned as soon as a session existed, which is exactly the
 *      common case. "AI attached" is true and says nothing about delivery.
 *
 * Both AFFIRM the save and frame the gap as deferred delivery, never
 * "failed/lost". State is read imperatively at event time (no reactive
 * dependency, no loop). Notes/highlights never dispatch this (ADR-027 —
 * they're private, never sent to AI).
 *
 * `aiReadiness` and `acp` are the app's own getter-backed objects, passed by
 * reference: never spread or destructure them, or every read freezes at the
 * value it had then.
 */
import {
  type AddressedAiNotice,
  addressedAiNotice,
  noticeAction,
} from "../status/addressed-ai-notice.js";
import { AI_CTA, type AiCtaAction } from "../status/ai-cta";
import type { AcpAppBridge } from "./useAcpAppBridge.svelte";
import type { AiReadiness } from "./useAiReadiness.svelte";
import { settleSendLocalPeriod, takeSendRead } from "./useChatAnswerer.svelte";
import type { NotificationsState } from "./useNotifications.svelte";

export interface AddressedAiNoticeDeps {
  /** A function, not a value: the mode genuinely can change while the probe is
   *  in flight, and a call the compiler cannot narrow is what makes the re-read
   *  after the `await` real rather than decorative. */
  isSolo: () => boolean;
  aiReadiness: Pick<
    AiReadiness,
    "chip" | "pushDelivery" | "serverUnreachable" | "probeSession" | "refreshLauncherStatus"
  >;
  /** The local period, for the editor (Ruling B-16). */
  localPeriodNow: () => boolean;
  /** The chat panel's resume row is waiting on a start (#2196). */
  chatResumePending: () => boolean;
  acp: Pick<AcpAppBridge, "active" | "recipient">;
  notifications: Pick<NotificationsState, "push">;
  /** Every `AiCtaAction` → its handler, through the one dispatcher. */
  aiCtaHandler: (action: AiCtaAction) => () => void;
}

/** What one `tandem:addressed-ai` event says. */
interface AddressedSend {
  via: string | undefined;
  viaKey: string;
  noun: "Comment" | "Message";
}

function readSend(e: Event): AddressedSend {
  const via = (e as CustomEvent<{ via?: string }>).detail?.via;
  return { via, viaKey: via ?? "chat", noun: via === "comment" ? "Comment" : "Message" };
}

export function createAddressedAiNotice(deps: AddressedAiNoticeDeps): void {
  $effect(() => {
    const isSoloNow = deps.isSolo;
    let busyRefreshTimer: ReturnType<typeof setTimeout> | null = null;

    // A send usually starts a turn for Tandem's Claude; re-read the launcher
    // shortly so "Tandem's Claude is working…" doesn't wait out a whole poll.
    // One trailing timer, so a burst of sends costs one re-read.
    const scheduleBusyRefresh = (): void => {
      if (busyRefreshTimer !== null) clearTimeout(busyRefreshTimer);
      busyRefreshTimer = setTimeout(() => {
        busyRefreshTimer = null;
        deps.aiReadiness.refreshLauncherStatus();
      }, 750);
    };

    // Fast path: the polled state already proves silence — an agent is attached
    // (`chip === null`) and a consumer is confirmed. Staleness here can only
    // ever SUPPRESS a notice, never manufacture one, and suppression is the
    // direction #1083 does NOT care about. `=== "attached"` is load-bearing:
    // `"unknown"` must still fall through and probe.
    // Not for a comment in the local period (#1123 part B, R8.2): its toast
    // says chat is set to the local model even beside a notified session.
    const polledStateProvesSilence = (via: string | undefined): boolean =>
      deps.aiReadiness.chip === null &&
      deps.aiReadiness.pushDelivery === "attached" &&
      !(via === "comment" && deps.localPeriodNow());

    // The branching lives in the pure, exhaustive `noticeAction`; this only
    // pushes what it returns. The CTA is dispatched through `ctaHandler`, never
    // a binary ternary: `chip` has six non-null members, and a `=== "connect"`
    // test once sent `setup` (Claude CLI not installed) down the restart branch.
    const pushNotice = (notice: AddressedAiNotice, send: AddressedSend): void => {
      const toast = noticeAction(notice, send.noun, deps.acp.recipient);
      const cta = toast.cta;
      deps.notifications.push(
        {
          id: `${toast.idPrefix}-${send.viaKey}-${Date.now()}`,
          type: "launcher",
          severity: toast.severity,
          message: toast.message,
          dedupKey: `${toast.idPrefix}-${send.viaKey}`,
          timestamp: Date.now(),
        },
        cta === null
          ? undefined
          : {
              label: AI_CTA[cta].label,
              onClick: deps.aiCtaHandler(AI_CTA[cta].action),
            },
      );
    };

    const handleAddressedAi = async (e: Event) => {
      const send = readSend(e);
      const { via, viaKey } = send;
      // Solo short-circuits before the probe so those sends don't pay for a
      // fetch whose answer `addressedAiNotice` would discard anyway.
      if (isSoloNow()) return;
      scheduleBusyRefresh();

      if (polledStateProvesSilence(via)) return;

      // #1123 (#2433 M1): this chat send's own chat-answerer read, taken in the
      // send's frame (its capped wait starts now, beside the probe). Null for a
      // comment and for a send that requested no read.
      const sendRead = viaKey === "chat" ? takeSendRead() : null;

      // ONE fresh /health read settles both branches. It re-confirms the session
      // — the polled value can be up to 8s stale, and an agent whose MCP
      // initialize landed after the last poll would otherwise get a false "no AI
      // is connected" notice (#1083) — and refreshes the push signal in the same
      // round trip.
      const probe = await deps.aiReadiness.probeSession();
      let notice = addressedAiNotice({
        // Re-read across the await, don't reuse the pre-probe capture: a user who
        // switches to Solo while the probe is in flight would otherwise still get
        // a notice. Every input here is re-read for the same reason.
        soloMode: isSoloNow(),
        serverUnreachable: deps.aiReadiness.serverUnreachable,
        probeAnswered: probe.answered,
        sessionLive: probe.sessionLive,
        chip: deps.aiReadiness.chip,
        pushDelivery: deps.aiReadiness.pushDelivery,
        startingForMessage: viaKey === "chat" && deps.chatResumePending(),
        via: via === "comment" ? "comment" : "chat",
        acpActive: deps.acp.active,
        // Re-read after the await, like every input here.
        localPeriod: deps.localPeriodNow(),
      });
      // A chat's "no AI" notices are the only ones the local period can change
      // (rule 7). When this send requested a read, decide them after it settles
      // (capped), so the toast cannot contradict the pickup row. No re-probe:
      // the probe's answer is reused; every other input is re-read.
      if (
        (notice?.kind === "no-agent" || notice?.kind === "no-push") &&
        viaKey === "chat" &&
        sendRead !== null
      ) {
        const localPeriodAfterRead = await settleSendLocalPeriod(sendRead);
        notice = addressedAiNotice({
          soloMode: isSoloNow(),
          serverUnreachable: deps.aiReadiness.serverUnreachable,
          probeAnswered: probe.answered,
          sessionLive: probe.sessionLive,
          chip: deps.aiReadiness.chip,
          pushDelivery: deps.aiReadiness.pushDelivery,
          startingForMessage: viaKey === "chat" && deps.chatResumePending(),
          via: "chat",
          acpActive: deps.acp.active,
          localPeriod: localPeriodAfterRead,
        });
      }
      if (notice === null) return;
      pushNotice(notice, send);
    };
    // The DOM discards an async listener's promise, so a rejection would become
    // an unhandled rejection AND silently skip the notice — the user's comment
    // saved with nothing said, which is the failure this handler exists to fix.
    // Nothing can reject today (`fetchHealth` catches both the fetch and the
    // parse, `addressedAiNotice` is pure), but that safety is a cross-file
    // coupling no type enforces. Log rather than pushing a further toast: at this
    // point we genuinely do not know the delivery state, and inventing a message
    // about it would be the same guessing the rest of this handler refuses to do.
    const onAddressedAi = (e: Event) => {
      void handleAddressedAi(e).catch((err) =>
        console.error("[Tandem] addressed-ai notice failed:", err),
      );
    };
    window.addEventListener("tandem:addressed-ai", onAddressedAi);
    return () => {
      window.removeEventListener("tandem:addressed-ai", onAddressedAi);
      if (busyRefreshTimer !== null) clearTimeout(busyRefreshTimer);
    };
  });
}
