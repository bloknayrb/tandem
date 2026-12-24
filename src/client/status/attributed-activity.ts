import {
  type PresenceBy,
  PUBLISHED_DISPLAY_KINDS,
  type PublishedDisplayKind,
  type PublishedOwnerFields,
} from "../../shared/ownership-published";
import type { ClaudeAwareness } from "../../shared/types";
import { holderName } from "../ownership/owner-view";
import { isTandemAgentKind, tandemAgentName } from "./tandem-agent.svelte";

/**
 * Claude's activity on a document, attributed to the session that wrote it
 * (#2167; Bryan, 2026-12-08, picked from options: "The document's owner,
 * named"). Pure, so every rule is unit-tested here rather than mounted.
 *
 * A document's activity (`ClaudeAwareness` under `Y_MAP_CLAUDE`: the status
 * text, the `active` pulse, the focus marker, and the #651 `working` marker)
 * is one record per document that any session's tool call used to write
 * unattributed. A flag-on server now stamps each write with the writing
 * record's label and display kind (`by`), and writes nothing for a session
 * while another holds the document. The editor shows the activity only:
 *
 * - when its stamp names the document's published holder (its tab badge), or
 * - on an unowned document, from whoever wrote it (no holder for it to be
 *   mistaken for);
 *
 * and names the writer as the badge does ({@link holderName}). A stamp that is
 * missing or malformed while ownership is on (a snapshot restored from before
 * this change, or a client's write) shows nothing.
 *
 * **No owner fields** (a dark server publishes none; a lit tab may not carry
 * them yet, or carry a shape this client cannot read): a stamped write is
 * shown named, and unstamped activity passes through unnamed, exactly as
 * before.
 *
 * The stamp, like the rest of the awareness map, is client-writable and syncs
 * to every editor: a forged one can show or hide activity there, display
 * only, as a forged status text always could. The server never reads it back.
 */

const DISPLAY_KINDS: ReadonlySet<string> = new Set(PUBLISHED_DISPLAY_KINDS);

function readBy(v: unknown): PresenceBy | null {
  if (typeof v !== "object" || v === null) return null;
  const { label, displayKind } = v as Record<string, unknown>;
  if (typeof label !== "string" || label.length === 0) return null;
  if (typeof displayKind !== "string" || !DISPLAY_KINDS.has(displayKind)) return null;
  return { label, displayKind: displayKind as PublishedDisplayKind };
}

/** Who the activity is shown as: `null` unnamed (ownership off), a name, or hidden (`undefined`). */
function shownAs(by: unknown, fields: PublishedOwnerFields | undefined): string | null | undefined {
  const writer = readBy(by);
  // No owner fields: ownership off, or a lit tab whose entry has not carried
  // them yet. A stamp is proof of a lit server, so it is named; unstamped
  // activity passes through (a lit server stamps every write it makes).
  if (fields === undefined) return writer === null ? null : holderName(writer);
  if (writer === null) return undefined;
  if (fields.owner !== null && fields.owner.label !== writer.label) return undefined;
  return holderName(fields.owner ?? writer);
}

export interface AttributedActivity {
  readonly status: string | null;
  readonly active: boolean;
  /** Who wrote the status, active pulse and focus: null unnamed (ownership off). */
  readonly statusBy: string | null;
  /** Whether the focus marker (paragraph tint, cursor) may be drawn. */
  readonly focus: boolean;
  readonly working: ClaudeAwareness["working"] | null;
  /** Who set the working marker: null unnamed (ownership off). */
  readonly workingBy: string | null;
}

/** The activity fields read: a whole `ClaudeAwareness`, or the editor's split copy of it. */
export type ActivityInput = Partial<Pick<ClaudeAwareness, "status" | "active" | "by" | "working">>;

/** The activity of one document as the editor may show it, given its published owner fields. */
export function attributeActivity(
  claude: ActivityInput | null | undefined,
  fields: PublishedOwnerFields | undefined,
): AttributedActivity {
  const statusBy = claude ? shownAs(claude.by, fields) : undefined;
  const working = claude?.working ?? null;
  const workingBy = working ? shownAs(working.by, fields) : undefined;
  const statusShown = statusBy !== undefined;
  return {
    status: statusShown ? (claude?.status ?? null) : null,
    active: statusShown ? (claude?.active ?? false) : false,
    statusBy: statusBy ?? null,
    focus: statusShown,
    working: workingBy !== undefined ? working : null,
    workingBy: workingBy ?? null,
  };
}

/**
 * Map MCP tool name → short, user-facing verb phrase. Falls back to the raw
 * tool name (stripped of the `tandem_` prefix) for unknown tools so future
 * additions still render something sensible without a code change here.
 */
export function claudeWorkingLabel(tool: string): string {
  const labels: Record<string, string> = {
    tandem_edit: "editing",
    tandem_comment: "commenting",
    tandem_reply: "replying",
    tandem_annotationReply: "replying",
  };
  return labels[tool] ?? tool.replace(/^tandem_/, "");
}

/** The parts of the status pill's view the activity text reads. */
export interface ActivityView {
  readonly canAnimate: boolean;
  readonly pulse: boolean | null;
  readonly ownActivity: "working" | null;
  readonly localChat: unknown;
}

/**
 * The working pill's text (#651), or null. Beside a running Tandem's Claude
 * (a `pulse` override) its own supervisor-observed turn wins; otherwise the
 * holder's marker shows only when it names a session that is not Tandem's
 * Claude (whose activity there is the supervisor's to report). Elsewhere the
 * marker shows, named when attributed, else as `fallback` (ownership off).
 */
export function workingPillText(
  view: ActivityView | null,
  tool: string | null,
  by: string | null,
  fallback: string,
): string | null {
  if (view && view.pulse !== null) {
    if (view.ownActivity === "working") return `${tandemAgentName()} is working`;
    return tool && view.canAnimate && by !== null && !isTandemAgentKind(by)
      ? `${by} is ${claudeWorkingLabel(tool)}`
      : null;
  }
  return tool && view?.canAnimate ? `${by ?? fallback} is ${claudeWorkingLabel(tool)}` : null;
}

/**
 * The ` · {status}` suffix after the pill's label, or null. Named when
 * attributed (` · terminal owner-k7qx: …`), also beside a running Tandem's
 * Claude when the holder is another session; unattributed (ownership off) it
 * is today's text, and never beside a `pulse` override, where it could be any
 * session's.
 */
export function statusSuffixText(
  view: ActivityView | null,
  status: string | null,
  by: string | null,
): string | null {
  if (!status || !view?.canAnimate) return null;
  if (by !== null)
    return view.pulse !== null && isTandemAgentKind(by) ? null : ` · ${by}: ${status}`;
  if (view.pulse !== null) return null;
  return view.localChat !== null ? ` · Claude: ${status}` : ` · ${status}`;
}
