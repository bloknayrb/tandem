import {
  ACP_AGENT_NAMES,
  ACP_ENABLED,
  type AcpAgentKind,
  type AcpStatusResponse,
  type AcpSupervisorState,
  isAcpAgentKind,
} from "../../shared/acp/contract";
import { acpStoppedText } from "../../shared/acp/stopped-text";
import {
  type AiIndicatorInput,
  type AiIndicatorTone,
  type AiIndicatorView,
  aiIndicatorView,
  withSessionCount,
} from "./status-ai-view";

/**
 * Dedicated status-bar view model for a managed ACP agent (OpenCode or Codex, ADR-060).
 *
 * Returns `null` when `ACP_ENABLED` is false or while Claude is the
 * managed agent, so StatusBar behavior for Claude is 100% unchanged.
 */

export type AcpStatusTone = "active" | "busy" | "attention" | "muted" | "error";

export interface AcpStatusBadgeView {
  readonly label: string;
  readonly detail: string;
  readonly tone: AcpStatusTone;
  readonly pendingPermissions: number;
}

type StateView = Pick<AcpStatusBadgeView, "label" | "detail" | "tone">;

const stopped = (status: AcpStatusResponse, name: string): StateView =>
  status.startMode === "off"
    ? { label: `${name} off`, detail: `Turn ${name} on in Settings.`, tone: "muted" }
    : {
        label: `${name} stopped`,
        detail: status.waitsForSetup
          ? "It can start once you finish setting up Tandem."
          : "It starts when you write to it.",
        tone: "muted",
      };

const STATE_VIEWS: Record<
  AcpSupervisorState,
  (status: AcpStatusResponse, name: string, kind: AcpAgentKind) => StateView
> = {
  busy: (_status, name) => ({
    label: `${name} working`,
    detail: `${name} is working on what you asked.`,
    tone: "busy",
  }),
  ready: (_status, name) => ({
    label: `${name} ready`,
    detail: `${name} is running and waits for you.`,
    tone: "active",
  }),
  starting: (_status, name) => ({
    label: `Starting ${name}…`,
    detail: `${name} is starting.`,
    tone: "busy",
  }),
  unlicensed: (status, name) => ({
    label: "AI off",
    detail: status.refusal?.message ?? `Activate a Tandem license to use ${name}.`,
    tone: "muted",
  }),
  error: (status, name, kind) => ({
    label: `${name} error`,
    detail: acpStoppedText(status.lastError, kind),
    tone: "error",
  }),
  stopped,
  unavailable: stopped,
};

export function acpStatusView(
  status: AcpStatusResponse | null,
  pendingPermissions: number,
  enabled: boolean = ACP_ENABLED,
): AcpStatusBadgeView | null {
  if (!enabled || !status || !status.enabled || !isAcpAgentKind(status.managedAgent)) {
    return null;
  }
  const name = ACP_AGENT_NAMES[status.managedAgent];
  if (pendingPermissions > 0) {
    return {
      label: `${name} · ${pendingPermissions} permission${pendingPermissions === 1 ? "" : "s"}`,
      detail: `${name} is waiting for your permission decision in Chat.`,
      tone: "attention",
      pendingPermissions,
    };
  }
  // A server from another version may send a state this client doesn't know.
  const view = Object.hasOwn(STATE_VIEWS, status.state) ? STATE_VIEWS[status.state] : stopped;
  return { ...view(status, name, status.managedAgent), pendingPermissions: 0 };
}

const INDICATOR_TONE: Record<AcpStatusTone, AiIndicatorTone> = {
  active: "connected",
  busy: "connected",
  // The warning colour: it waits for the person.
  attention: "solo",
  muted: "not-connected",
  error: "not-connected",
};

/**
 * The status bar's AI pill. With another agent chosen it shows that agent,
 * except where the pill says something that holds whichever agent runs: the
 * licence, Solo, and chat set to a local model.
 */
export function agentIndicatorView(
  agent: AcpStatusBadgeView | null,
  input: AiIndicatorInput,
): AiIndicatorView | null {
  if (agent === null || input.aiNotice !== null || input.soloMode || input.localChat != null) {
    return aiIndicatorView(input);
  }
  const busy = agent.tone === "busy";
  return withSessionCount(
    {
      label: agent.label,
      tone: INDICATOR_TONE[agent.tone],
      dataState: "other-agent",
      canAnimate: false,
      // Its own turn is the activity shown, never another session's.
      pulse: busy,
      ownActivity: null,
      title: agent.detail,
      ariaLabel: `${agent.label}. ${agent.detail}`,
    },
    input.sessionCount,
  );
}
