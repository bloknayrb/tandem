import {
  ACP_ENABLED,
  type AcpPermissionRequestView,
  type AcpStatusResponse,
} from "../../shared/acp/contract";
import type { AcpPickupInputs } from "../panels/chat-pickup";
import { createAcpPermissionsStore } from "./useAcpPermissions.svelte";
import { createAcpStatusStore } from "./useAcpStatus.svelte";

/**
 * Single App-level coordinator combining ACP status polling + permission SSE
 * stream into the compact props `App.svelte` hands `ChatPanel` and
 * `addressedAiNotice` (ADR-060).
 *
 * Dark-flag invariant: when `ACP_ENABLED` is false, both inner stores stay
 * completely inert (0 fetches, 0 EventSources, `chatControls = null`).
 */
export interface AcpChatControlsData {
  active: boolean;
  pickup: AcpPickupInputs | null;
  status: AcpStatusResponse | null;
  pendingPermissions: AcpPermissionRequestView[];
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
  ) => void | Promise<unknown>;
}

export interface AcpAppBridge {
  readonly active: boolean;
  readonly pendingPermissionCount: number;
  readonly chatControls: AcpChatControlsData | null;
  destroy(): void;
}

export function createAcpAppBridge(opts?: { enabled?: boolean }): AcpAppBridge {
  const isEnabled = opts?.enabled ?? ACP_ENABLED;
  const statusStore = createAcpStatusStore({ enabled: isEnabled });
  const permStore = createAcpPermissionsStore({
    enabled: isEnabled,
    getActive: () => statusStore.isOpencodeActive,
  });

  if (isEnabled) {
    $effect(() => {
      if (statusStore.isOpencodeActive) {
        void permStore.connect();
      } else {
        permStore.disconnect();
      }
    });
  }

  const chatControls = $derived<AcpChatControlsData | null>(
    isEnabled
      ? {
          active: statusStore.isOpencodeActive,
          pickup:
            statusStore.isOpencodeActive && statusStore.status
              ? {
                  active: true,
                  state: statusStore.status.state,
                  pendingPermissions: permStore.pendingCount,
                }
              : null,
          status: statusStore.status,
          pendingPermissions: permStore.pending,
          permissionAnnouncement: permStore.announcement,
          decidingPermissionId: permStore.decidingId,
          permissionError: permStore.error,
          onStart: () => statusStore.start(),
          onStop: () => statusStore.stop(),
          onCancel: () => statusStore.cancelTurn(),
          onDecidePermission: (requestId, outcome, optionId) =>
            permStore.decide(requestId, outcome, optionId),
        }
      : null,
  );

  return {
    get active() {
      return statusStore.isOpencodeActive;
    },
    get pendingPermissionCount() {
      return isEnabled ? permStore.pendingCount : 0;
    },
    get chatControls() {
      return chatControls;
    },
    destroy() {
      permStore.destroy();
      statusStore.destroy();
    },
  };
}
