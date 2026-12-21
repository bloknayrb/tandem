import type { AcpSettings, AcpStatusResponse } from "../../shared/acp/contract.js";
import type { AiRefusal } from "../license/ai-refusal.js";
import type {
  appendClaudeChatMessage,
  removeClaudeChatMessage,
  updateClaudeChatMessage,
} from "../mcp/awareness.js";
import type { AcpAgentAdapter } from "./adapters/types.js";
import type { finalizeAcpChatReply } from "./chat-stream.js";
import type { AcpPermissionBroker } from "./permissions.js";

/** Types for the managed ACP v1 child supervisor (OpenCode v1, ADR-060). */

export interface AcpSupervisorOptions {
  adapter?: AcpAgentAdapter;
  mcpPort?: number;
  appDataDir?: string;
  reaperPath?: () => string;
  stdioBridge?: () => { command: string; script: string } | null;
  decideRefusal?: () => AiRefusal | null;
  permissionTimeoutMs?: number;
  watchdogMs?: number;
  readSettings?: () => AcpSettings;
  isSelected?: () => boolean;
  onStatusChange?: (status: AcpStatusResponse) => void;
  appendChat?: typeof appendClaudeChatMessage;
  updateChat?: typeof updateClaudeChatMessage;
  finalizeChat?: typeof finalizeAcpChatReply;
  removeChat?: typeof removeClaudeChatMessage;
}

export interface AcpSupervisor {
  readonly permissions: AcpPermissionBroker;
  status(): AcpStatusResponse;
  start(opts?: { force?: boolean }): Promise<AcpStatusResponse>;
  stop(): Promise<void>;
  relaunch(): Promise<AcpStatusResponse>;
  cancelActiveTurn(): Promise<boolean>;
  enqueuePrompt(text: string, opts?: { replyTo?: string; documentId?: string }): Promise<void>;
  notifyWorkingDirectoryChanged(cwd: string | undefined): Promise<void>;
  onLicenseDeactivated(): Promise<void>;
  onLicenseActivated(): void;
  attachEvents(): void;
  detachEvents(): void;
  decidePermission(
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): { ok: true; requestId: string } | { ok: false; code: string; refusal?: AiRefusal };
}
