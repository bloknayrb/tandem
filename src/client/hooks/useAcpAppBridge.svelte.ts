import {
  ACP_AGENT_NAMES,
  ACP_ENABLED,
  type AcpPermissionRequestView,
  type AcpStatusResponse,
} from "../../shared/acp/contract";
import type { OwnershipSummary } from "../../shared/ownership-published";
import { notifyUser } from "../actions/executor";
import { connectedRecipient } from "../ownership/owner-view";
import type { AcpPickupInputs } from "../panels/chat-pickup";
import { acpStatusView } from "../status/acp-status-view";
import {
  type OtherAgent,
  recipientInProse,
  setConnectedRecipientSource,
  setOtherAgentSource,
} from "../status/tandem-agent.svelte";
import { createAcpPermissionsStore } from "./useAcpPermissions.svelte";
import { createAcpStatusStore } from "./useAcpStatus.svelte";

/**
 * Single App-level coordinator combining ACP status polling + permission SSE
 * stream into the compact props `App.svelte` hands `ChatPanel` and
 * `createAddressedAiNotice` (ADR-060).
 *
 * Dark-flag invariant: when `ACP_ENABLED` is false, both inner stores stay
 * completely inert (0 fetches, 0 EventSources, `chatControls = null`).
 */
export interface AcpChatControlsData {
  /** The agent chat goes to when it isn't Claude, else null. */
  agentName: string | null;
  pickup: AcpPickupInputs | null;
  status: AcpStatusResponse | null;
  pendingPermissions: AcpPermissionRequestView[];
  /** How many more wait behind the one shown. */
  waitingPermissions: number;
  permissionAnnouncement: string;
  decidingPermissionId: string | null;
  permissionError: string | null;
  onStart: () => void | Promise<unknown>;
  onStop: () => void | Promise<unknown>;
  onCancel: () => void | Promise<unknown>;
  onDecidePermission: (
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
    digest?: string,
  ) => void | Promise<unknown>;
}

export interface AcpAppBridge {
  readonly active: boolean;
  /** The chosen agent's name when it isn't Claude, else null. */
  readonly agentName: string | null;
  /** Who a comment goes to, as a sentence names it (#2455). */
  readonly recipient: string;
  /** The chosen agent is up or starting, so a Start would change nothing. */
  readonly running: boolean;
  readonly pendingPermissionCount: number;
  readonly chatControls: AcpChatControlsData | null;
  destroy(): void;
}

export function createAcpAppBridge(opts?: {
  enabled?: boolean;
  /** The published summary, read reactively: which AI is connected (#2455). */
  getSummary?: () => OwnershipSummary | null;
}): AcpAppBridge {
  const isEnabled = opts?.enabled ?? ACP_ENABLED;
  const statusStore = createAcpStatusStore({ enabled: isEnabled });
  const permStore = createAcpPermissionsStore({
    enabled: isEnabled,
    getAgent: () => statusStore.activeAgent,
  });

  if (isEnabled) {
    // A browser allows six connections to one server over all its tabs, and the
    // notify stream holds one per tab. A tab nobody sees gives this one back.
    let visible = $state(document.visibilityState !== "hidden");
    $effect(() => {
      const onChange = () => {
        visible = document.visibilityState !== "hidden";
      };
      document.addEventListener("visibilitychange", onChange);
      return () => document.removeEventListener("visibilitychange", onChange);
    });
    $effect(() => {
      if (statusStore.activeAgent !== null && visible) {
        void permStore.connect();
      } else {
        permStore.disconnect();
      }
    });
  }

  /** A click that failed says why; the status alone would only stay as it was. */
  async function reportFailure(action: Promise<unknown>): Promise<void> {
    if (!(await action) && statusStore.error) notifyUser("warning", statusStore.error);
  }
  const start = () => void reportFailure(statusStore.start());

  const otherAgent = $derived<OtherAgent | null>(
    statusStore.activeAgent !== null
      ? {
          kind: statusStore.activeAgent,
          view: acpStatusView(statusStore.status, permStore.pendingCount, isEnabled),
          start,
          turnOff: () => void reportFailure(statusStore.updateSettings({ startMode: "off" })),
        }
      : null,
  );
  const clearOtherAgent = isEnabled ? setOtherAgentSource(() => otherAgent) : () => {};

  const clearRecipient = setConnectedRecipientSource(() =>
    connectedRecipient(opts?.getSummary?.() ?? null),
  );

  const agentName = $derived(statusStore.activeAgent && ACP_AGENT_NAMES[statusStore.activeAgent]);

  const chatControls = $derived<AcpChatControlsData | null>(
    isEnabled
      ? {
          agentName,
          pickup:
            agentName && statusStore.status
              ? {
                  agentName,
                  state: statusStore.status.state,
                  pendingPermissions: permStore.pendingCount,
                }
              : null,
          status: statusStore.status,
          pendingPermissions: permStore.pending,
          waitingPermissions: permStore.waiting,
          permissionAnnouncement: permStore.announcement,
          decidingPermissionId: permStore.decidingId,
          permissionError: permStore.error,
          onStart: start,
          onStop: () => reportFailure(statusStore.stop()),
          onCancel: () => reportFailure(statusStore.cancelTurn()),
          onDecidePermission: (requestId, outcome, optionId, digest) =>
            permStore.decide(requestId, outcome, optionId, digest),
        }
      : null,
  );

  return {
    get active() {
      return statusStore.activeAgent !== null;
    },
    get agentName() {
      return agentName;
    },
    get recipient() {
      return recipientInProse();
    },
    get running() {
      const state = statusStore.activeAgent !== null ? statusStore.status?.state : undefined;
      return state === "starting" || state === "ready" || state === "busy";
    },
    get pendingPermissionCount() {
      // Zero with no agent, in the same render: the store drops its list an effect later.
      return isEnabled && statusStore.activeAgent !== null ? permStore.pendingCount : 0;
    },
    get chatControls() {
      return chatControls;
    },
    destroy() {
      clearOtherAgent();
      clearRecipient();
      permStore.destroy();
      statusStore.destroy();
    },
  };
}
