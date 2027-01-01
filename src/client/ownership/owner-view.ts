/**
 * The editor's read of the ownership state the server publishes (#2358 PR 5b,
 * ADR-054's 5b amendment; ownership design §10.2, §10.3). No DOM and no fetch,
 * and its one reactive read is which agent Tandem runs, so every rule the badge, its popover, the native menu and
 * the composer line follow is unit-tested here.
 *
 * **Flag off renders exactly as today.** A dark server publishes no owner key
 * on any `Y_MAP_OPEN_DOCUMENTS` entry and no summary, so {@link readOwnerFields}
 * answers undefined and {@link readOwnershipSummary} null, and every view below
 * answers null: no badge, no popover, no menu leaf, no composer line. The
 * client reads no flag of its own; the server's publication is the switch.
 *
 * **Read-only.** The client never writes these keys: the server's guard
 * (5a-3) restores any client write, and Critical Rule 2's helpers are not
 * needed because nothing here writes a Y.Doc at all.
 *
 * Copy is ownership design §10.2's, verbatim where the design gives it.
 */

import { type ClientAttribution, isClientAttribution } from "../../shared/client-attribution";
import {
  type NotPresentReason,
  type OwnershipSummary,
  PUBLISHED_DISPLAY_KINDS,
  type PublishedChatHeldBy,
  type PublishedChatMessageOwner,
  type PublishedChatReleaseTo,
  type PublishedDisplayKind,
  type PublishedOwner,
  type PublishedOwnerFields,
  type PublishedOwnerHint,
  type PublishedOwnerStale,
  type PublishedOwnershipKind,
} from "../../shared/ownership-published";
import { isTandemAgentKind, tandemAgentName } from "../status/tandem-agent.svelte";

const DISPLAY_KINDS: ReadonlySet<string> = new Set(PUBLISHED_DISPLAY_KINDS);
const OWNERSHIP_KINDS: ReadonlySet<string> = new Set<PublishedOwnershipKind>([
  "default",
  "claimed",
  "opened",
  "assigned",
]);
const STALES: ReadonlySet<string> = new Set<PublishedOwnerStale>([
  "disconnected",
  "not-checking-in",
]);
const HINTS: ReadonlySet<string> = new Set<PublishedOwnerHint>([
  "unowned-waiting",
  "start-to-answer",
]);
const REASONS: ReadonlySet<string> = new Set<NotPresentReason>([
  "off",
  "not-set-up",
  "staying-down",
  "bind-failed",
  "not-started",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readOwner(v: unknown): PublishedOwner | null | undefined {
  if (v === null) return null;
  if (!isRecord(v)) return undefined;
  const { label, displayKind, kind } = v;
  if (typeof label !== "string" || label.length === 0) return undefined;
  if (typeof displayKind !== "string" || !DISPLAY_KINDS.has(displayKind)) return undefined;
  if (typeof kind !== "string" || !OWNERSHIP_KINDS.has(kind)) return undefined;
  return {
    label,
    displayKind: displayKind as PublishedDisplayKind,
    kind: kind as PublishedOwnershipKind,
  };
}

/**
 * The owner fields of one `Y_MAP_OPEN_DOCUMENTS` entry, or undefined when the
 * entry carries none (a dark server: "ownership is off") or carries a shape
 * this client does not know, which it treats the same way rather than guess.
 * A present `owner: null` is "unowned".
 */
export function readOwnerFields(entry: unknown): PublishedOwnerFields | undefined {
  if (!isRecord(entry) || !("owner" in entry)) return undefined;
  const owner = readOwner(entry.owner);
  if (owner === undefined) return undefined;
  const stale =
    typeof entry.stale === "string" && STALES.has(entry.stale)
      ? (entry.stale as PublishedOwnerStale)
      : null;
  const hint =
    typeof entry.hint === "string" && HINTS.has(entry.hint)
      ? (entry.hint as PublishedOwnerHint)
      : null;
  const waitingSince =
    typeof entry.waitingSince === "number" && Number.isFinite(entry.waitingSince)
      ? entry.waitingSince
      : null;
  return { owner, stale, hint, waitingSince };
}

/**
 * The owner fields of a whole `Y_MAP_OPEN_DOCUMENTS` list, by document id,
 * holding only the entries that carry them (so a dark server's list gives an
 * empty map). Returns `prev` itself when nothing changed, so a republish that
 * changed nothing re-renders nothing.
 */
export function ownerFieldsFromList(
  list: ReadonlyArray<{ id: string }>,
  prev: ReadonlyMap<string, PublishedOwnerFields>,
): ReadonlyMap<string, PublishedOwnerFields> {
  const next = new Map<string, PublishedOwnerFields>();
  for (const entry of list) {
    const fields = readOwnerFields(entry);
    if (fields) next.set(entry.id, fields);
  }
  if (next.size !== prev.size) return next;
  for (const [id, fields] of next) {
    if (!sameOwnerFields(prev.get(id), fields)) return next;
  }
  return prev;
}

/** The composer summary under `Y_MAP_OWNERSHIP_SUMMARY`, or null when absent or malformed. */
export function readOwnershipSummary(v: unknown): OwnershipSummary | null {
  if (!isRecord(v)) return null;
  const {
    tandemPresent,
    tandemRunning,
    tandemStartable,
    notPresentReason,
    otherAiAttached,
    connectedClient,
    chatWaiting,
    chatStale,
  } = v;
  if (
    typeof tandemPresent !== "boolean" ||
    typeof tandemRunning !== "boolean" ||
    typeof tandemStartable !== "boolean" ||
    typeof otherAiAttached !== "boolean" ||
    // #2358 PR 5d: chat waiting and chat stale (read and compared here; PR 5e
    // drives the stall banner from the per-message facts, the same set).
    typeof chatWaiting !== "boolean" ||
    typeof chatStale !== "boolean"
  )
    return null;
  let reason: NotPresentReason | null = null;
  if (notPresentReason !== null) {
    if (typeof notPresentReason !== "string" || !REASONS.has(notPresentReason)) return null;
    reason = notPresentReason as NotPresentReason;
  }
  return {
    tandemPresent,
    tandemRunning,
    tandemStartable,
    notPresentReason: reason,
    otherAiAttached,
    // Only a label reads it, so an unknown value costs the label, not the summary.
    connectedClient: isClientAttribution(connectedClient) ? connectedClient : null,
    chatWaiting,
    chatStale,
  };
}

const HELD_BY: ReadonlySet<string> = new Set<PublishedChatHeldBy>([
  "message",
  "document",
  "presence",
  "none",
]);
const RELEASE_TO: ReadonlySet<string> = new Set<PublishedChatReleaseTo>([
  "tandem-claude",
  "unassigned",
  "document",
]);

/** One message's published facts, or undefined for a shape this client does not know. */
function readChatOwner(v: unknown): PublishedChatMessageOwner | undefined {
  if (!isRecord(v)) return undefined;
  const { owner, heldBy, release, releaseTo, assign, tandemMayTake, since, stale } = v;
  let holder: PublishedChatMessageOwner["owner"] = null;
  if (owner !== null) {
    if (!isRecord(owner)) return undefined;
    const { label, displayKind } = owner;
    if (typeof label !== "string" || label.length === 0) return undefined;
    if (typeof displayKind !== "string" || !DISPLAY_KINDS.has(displayKind)) return undefined;
    holder = { label, displayKind: displayKind as PublishedDisplayKind };
  }
  if (typeof heldBy !== "string" || !HELD_BY.has(heldBy)) return undefined;
  if (typeof release !== "boolean" || typeof assign !== "boolean") return undefined;
  if (typeof tandemMayTake !== "boolean") return undefined;
  // #2358 PR 5e: where Release sends it, exactly when Release applies.
  let to: PublishedChatReleaseTo | null = null;
  if (release) {
    if (typeof releaseTo !== "string" || !RELEASE_TO.has(releaseTo)) return undefined;
    to = releaseTo as PublishedChatReleaseTo;
  } else if (releaseTo !== null) return undefined;
  if (typeof since !== "number" || !Number.isFinite(since)) return undefined;
  if (typeof stale !== "boolean") return undefined;
  return {
    owner: holder,
    heldBy: heldBy as PublishedChatHeldBy,
    release,
    releaseTo: to,
    assign,
    tandemMayTake,
    since,
    stale,
  };
}

function sameChatOwner(
  a: PublishedChatMessageOwner | undefined,
  b: PublishedChatMessageOwner,
): boolean {
  if (a === undefined) return false;
  if (
    a.heldBy !== b.heldBy ||
    a.release !== b.release ||
    a.releaseTo !== b.releaseTo ||
    a.assign !== b.assign ||
    a.tandemMayTake !== b.tandemMayTake ||
    a.since !== b.since ||
    a.stale !== b.stale
  )
    return false;
  if (a.owner === null || b.owner === null) return a.owner === b.owner;
  return a.owner.label === b.owner.label && a.owner.displayKind === b.owner.displayKind;
}

/**
 * Each unanswered message's published facts under `Y_MAP_OWNERSHIP_CHAT`
 * (#2358 PR 5d), by chat key (the message's id), keeping only the entries of
 * a shape this client knows; an empty map when the key is absent (ownership
 * off: a dark server never writes it) or not an object. Returns `prev` itself
 * when nothing changed, so a republish that changed nothing re-renders
 * nothing. Read-only: the client never writes the key (#2358 PR 5e).
 */
export function readChatOwners(
  v: unknown,
  prev: ReadonlyMap<string, PublishedChatMessageOwner>,
): ReadonlyMap<string, PublishedChatMessageOwner> {
  const next = new Map<string, PublishedChatMessageOwner>();
  if (isRecord(v)) {
    for (const [key, raw] of Object.entries(v)) {
      const facts = readChatOwner(raw);
      if (facts) next.set(key, facts);
    }
  }
  if (next.size !== prev.size) return next;
  for (const [key, facts] of next) {
    if (!sameChatOwner(prev.get(key), facts)) return next;
  }
  return prev;
}

/**
 * How long the oldest stale chat message with no controlling badge has gone
 * without a final answer since its last change of owner, in ms, or null when
 * none is stale (#2358 PR 5e; ownership design §10.2: "The stale flag, counted
 * from the message's last change of owner, only drives the stall banner").
 * The same set as the summary's `chatStale`: a message that follows its open
 * document is that document's badge's, so it is left out. The server decides
 * `stale` (and only for a message written in its run); this only measures it.
 */
export function chatStaleWaitMs(
  owners: ReadonlyMap<string, PublishedChatMessageOwner>,
  now: number,
): number | null {
  let oldest: number | null = null;
  for (const facts of owners.values()) {
    if (!facts.stale || facts.heldBy === "document") continue;
    if (oldest === null || facts.since < oldest) oldest = facts.since;
  }
  return oldest === null ? null : Math.max(0, now - oldest);
}

/** Field-wise equality, so a republish that changed nothing keeps identity. */
export function sameOwnerFields(
  a: PublishedOwnerFields | undefined,
  b: PublishedOwnerFields | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.stale !== b.stale || a.hint !== b.hint || a.waitingSince !== b.waitingSince) return false;
  if (a.owner === null || b.owner === null) return a.owner === b.owner;
  return (
    a.owner.label === b.owner.label &&
    a.owner.displayKind === b.owner.displayKind &&
    a.owner.kind === b.owner.kind
  );
}

export function sameSummary(a: OwnershipSummary | null, b: OwnershipSummary | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.tandemPresent === b.tandemPresent &&
    a.tandemRunning === b.tandemRunning &&
    a.tandemStartable === b.tandemStartable &&
    a.notPresentReason === b.notPresentReason &&
    a.otherAiAttached === b.otherAiAttached &&
    a.connectedClient === b.connectedClient &&
    a.chatWaiting === b.chatWaiting &&
    a.chatStale === b.chatStale
  );
}

/**
 * Which AI a comment goes to while Tandem's own agent is Claude (#2455):
 * Claude while Tandem's is up, or while nothing says otherwise. One that is
 * running but never got its Tandem tools (`bind-failed`) answers nothing.
 */
export function connectedRecipient(summary: OwnershipSummary | null): ClientAttribution {
  if (summary === null || summary.tandemPresent) return "claude";
  if (summary.tandemRunning && summary.notPresentReason !== "bind-failed") return "claude";
  return summary.connectedClient ?? "claude";
}

/**
 * How a holder is named: "Tandem's Claude" or "OpenCode" alone (it is one record, and the
 * design's composer copy names it so), otherwise the display kind and the
 * label, as the composer's "→ terminal owner-k7qx". Server-written text only
 * (ownership design §10.3): never a client's own name.
 */
export function holderName(owner: Pick<PublishedOwner, "label" | "displayKind">): string {
  return isTandemAgentKind(owner.displayKind)
    ? owner.displayKind
    : `${owner.displayKind} ${owner.label}`;
}

/** The composer's suffixes for a stale holder (ownership design §10.2). */
export const STALE_TEXT: Record<PublishedOwnerStale, string> = {
  disconnected: "(disconnected)",
  "not-checking-in": "(not checking in)",
};

const WILL_START_TEXT = "(will start)";

/** The badge's hints (ownership design §10.2). */
export const HINT_TEXT: Record<PublishedOwnerHint, string> = {
  "unowned-waiting": "Unowned and waiting",
  "start-to-answer": "Waiting — Start to answer",
};

/** What the badge calls an unowned document with no hint. */
export const UNASSIGNED_TEXT = "Unassigned";

/** Whole minutes since `waitingSince`, never negative (a clock skew reads 0). */
export function waitingMinutes(waitingSince: number, now: number): number {
  return Math.max(0, Math.floor((now - waitingSince) / 60_000));
}

/**
 * "waiting N min; nobody has checked in" (ownership design §10.2), for an
 * unowned document with a waiting time; null otherwise.
 */
export function waitingText(fields: PublishedOwnerFields, now: number): string | null {
  if (fields.hint !== "unowned-waiting" || fields.waitingSince === null) return null;
  return `waiting ${waitingMinutes(fields.waitingSince, now)} min; nobody has checked in`;
}

export interface BadgeView {
  /** The badge's own text. */
  readonly text: string;
  /** The longer description: the tooltip and the popover's heading. */
  readonly detail: string;
  readonly stale: PublishedOwnerStale | null;
  readonly hint: PublishedOwnerHint | null;
  /** The document's kind, or null when unowned. */
  readonly kind: PublishedOwnershipKind | null;
  /** The holder's display kind (the tab mark's glyph), or null when unowned. */
  readonly displayKind: PublishedDisplayKind | null;
}

/**
 * What a document's owner fields say, whether or not the badge is shown: the
 * badge's text and the longer description its tooltip and popover heading
 * carry. The native menu's Assign leaf opens the popover on a document whose
 * badge is hidden, so the popover needs this unconditionally.
 */
export function describeOwner(fields: PublishedOwnerFields, now: number): BadgeView {
  const { owner, stale, hint } = fields;
  const name =
    owner === null
      ? UNASSIGNED_TEXT
      : stale === null
        ? holderName(owner)
        : `${holderName(owner)} ${STALE_TEXT[stale]}`;
  const held = owner === null ? name : `${name} · ${owner.kind}`;
  const kind = owner?.kind ?? null;
  const displayKind = owner?.displayKind ?? null;
  if (hint !== null) {
    const parts = [HINT_TEXT[hint]];
    if (owner !== null) parts.push(held);
    const waiting = waitingText(fields, now);
    if (waiting !== null) parts.push(waiting);
    return {
      text: HINT_TEXT[hint],
      detail: parts.join(" — "),
      stale,
      hint,
      kind,
      displayKind,
    };
  }
  return { text: name, detail: held, stale, hint, kind, displayKind };
}

// The prefix `mintLabel` (`src/server/ownership/state.ts`) gives every label.
// Should it change, a label without it is used whole: tags stay unique, only longer.
const LABEL_PREFIX = "owner-";
const MIN_TAG = 2;

/**
 * The short tags the tab marks carry, by document id: only where two or more
 * distinct holders share a display kind (two terminals), so the glyph alone
 * cannot tell them apart. Each tag is the shortest prefix (at least two
 * characters) of the label's part after `owner-` that no other label of its
 * kind shares. Tandem's Claude is one record and never gets one.
 */
export function ownerTags(
  fieldsById: ReadonlyMap<string, PublishedOwnerFields>,
): Map<string, string> {
  // Distinct stems by display kind, each kept against its label.
  const byKind = new Map<PublishedDisplayKind, Map<string, string>>();
  for (const { owner } of fieldsById.values()) {
    if (owner === null || isTandemAgentKind(owner.displayKind)) continue;
    let stems = byKind.get(owner.displayKind);
    if (!stems) byKind.set(owner.displayKind, (stems = new Map()));
    const { label } = owner;
    stems.set(label, label.startsWith(LABEL_PREFIX) ? label.slice(LABEL_PREFIX.length) : label);
  }
  const tagByLabel = new Map<string, string>();
  for (const stems of byKind.values()) {
    if (stems.size < 2) continue;
    for (const [label, stem] of stems) {
      const clashes = (n: number) =>
        [...stems].some(([other, s]) => other !== label && s.startsWith(stem.slice(0, n)));
      let n = Math.min(MIN_TAG, stem.length);
      while (n < stem.length && clashes(n)) n++;
      tagByLabel.set(label, stem.slice(0, n));
    }
  }
  const tags = new Map<string, string>();
  for (const [id, { owner }] of fieldsById) {
    const tag = owner && tagByLabel.get(owner.label);
    if (tag) tags.set(id, tag);
  }
  return tags;
}

/**
 * The badge for one document, or null when it is not shown (ownership design
 * §10.2: "shown only when it says something"): whenever a record other than
 * Tandem's Claude is attached, when the document is held by a record other
 * than Tandem's Claude, or when a hint is active. A lone Tandem's Claude, or
 * no AI at all, shows no badge unless a hint is active. No fields (ownership
 * off) is always null.
 */
export function badgeView(
  fields: PublishedOwnerFields | undefined,
  summary: OwnershipSummary | null,
  now: number,
): BadgeView | null {
  if (!fields) return null;
  const heldByOther = fields.owner !== null && !isTandemAgentKind(fields.owner.displayKind);
  const otherAttached = summary?.otherAiAttached === true;
  if (!heldByOther && !otherAttached && fields.hint === null) return null;
  return describeOwner(fields, now);
}

/** Release's two destinations (ownership design §10.2). */
export const releaseToTandemText = () => `Back to ${tandemAgentName()}`;
export const releaseUnassignedText = () =>
  `Unassigned — the next session to check in takes it, or ${tandemAgentName()} when it is turned on; this one won't take it back on its own`;

/**
 * Whether Release is offered (ownership design §10.2): hidden where it would
 * change nothing, on an unowned document and on a `default` document while
 * Tandem's Claude is present. Null fields (ownership off) never offer it.
 */
export function canRelease(
  fields: PublishedOwnerFields | undefined,
  summary: OwnershipSummary | null,
): boolean {
  if (!fields || fields.owner === null) return false;
  return !(fields.owner.kind === "default" && summary?.tandemPresent === true);
}

/** Where a Release sends the document: back to Tandem's Claude while it is present. */
export function releaseGoesToTandem(summary: OwnershipSummary | null): boolean {
  return summary?.tandemPresent === true;
}

/**
 * Whether the native menu's Assign leaf is offered. The leaf opens the
 * popover, whose list comes from `GET /api/ownership/owners` and hides
 * Assign when that list is empty (ownership design §10.2); the menu cannot
 * wait for the fetch, so it offers the leaf when the summary says some
 * record can take a document (Tandem's Claude present, or another session
 * attached), and with no summary (stdio mode, or no launcher) whenever the
 * entry carries owner fields.
 */
export function mayAssign(
  fields: PublishedOwnerFields | undefined,
  summary: OwnershipSummary | null,
): boolean {
  if (!fields) return false;
  if (summary === null) return true;
  return summary.tandemPresent || summary.otherAiAttached;
}

/**
 * Whether Start is offered on a badge (ownership design §10.2: a hint
 * "offers Assign, and Start where Start can help").
 */
export function badgeOffersStart(
  fields: PublishedOwnerFields | undefined,
  summary: OwnershipSummary | null,
): boolean {
  return !!fields && fields.hint !== null && summary?.tandemStartable === true;
}

/**
 * The names of the documents a Start would take back (ownership design §8.2,
 * §10.2: "Every Start control that will take back `claimed` documents …
 * says so and lists them by name"): those another session holds as `claimed`.
 */
export function takeBackNames(
  entries: ReadonlyArray<{ fileName: string; fields: PublishedOwnerFields | undefined }>,
): string[] {
  return entries
    .filter(
      (e) =>
        e.fields?.owner != null &&
        e.fields.owner.kind === "claimed" &&
        !isTandemAgentKind(e.fields.owner.displayKind),
    )
    .map((e) => e.fileName);
}

/** The sentence a Start control adds when it will take documents back. */
export function takeBackText(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  return `Starting takes back ${names.map((n) => `“${n}”`).join(", ")}`;
}

/** The bind-failed pointer, verbatim (ownership design §8.7). */
export const noAiBindFailedText = () =>
  `No AI will answer — ${tandemAgentName()} couldn't connect its Tandem tools (see Settings)`;
export const NO_AI_TEXT = "No AI will answer";

/** What the line's button does: start Tandem's Claude, or open Settings at
 *  "Connect an app" (`settings`) or "Who answers your chat" (`chat-answerer`). */
type ComposerRemedy = "start" | "settings" | "chat-answerer";

export type ComposerLine =
  /**
   * `remedy: "start"` (#2358 PR 5e): some chat message is stale and Start can
   * help, so the line offers Start beside whoever it names (ownership design
   * §10.2; Bryan, 2026-11-24, "Yes (Recommended)").
   */
  | { readonly kind: "to"; readonly text: string; readonly remedy?: "start" }
  | { readonly kind: "none"; readonly text: string; readonly remedy?: ComposerRemedy };

function tandemLine(summary: OwnershipSummary | null): ComposerLine | null {
  if (summary === null) return null;
  if (summary.tandemPresent && summary.tandemRunning) {
    return { kind: "to", text: `→ ${tandemAgentName()}` };
  }
  return null;
}

function willStart(summary: OwnershipSummary | null): ComposerLine | null {
  if (summary?.tandemStartable === true && !summary.tandemRunning) {
    return { kind: "to", text: `→ ${tandemAgentName()} ${WILL_START_TEXT}` };
  }
  return null;
}

function noAi(summary: OwnershipSummary | null): ComposerLine {
  if (summary?.notPresentReason === "bind-failed") {
    return { kind: "none", text: noAiBindFailedText(), remedy: "settings" };
  }
  return {
    kind: "none",
    text: NO_AI_TEXT,
    remedy: summary?.tandemStartable === true ? "start" : "settings",
  };
}

const FIRST_TO_CHECK_IN: ComposerLine = { kind: "to", text: "→ the first session to check in" };

/** Who a composer line names, without the arrow or its state; null when it names nobody. */
export function answererName(line: ComposerLine | null): string | null {
  if (line?.kind !== "to" || line.text === FIRST_TO_CHECK_IN.text) return null;
  // By name: a session's own label may end in brackets too.
  const state = [...Object.values(STALE_TEXT), WILL_START_TEXT].find((s) => line.text.endsWith(s));
  const name = line.text
    .slice(0, state ? -state.length : undefined)
    .trimEnd()
    .replace(/^→ (?:Your )?/, "");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The composer's "who answers" line (ownership design §10.2): from the active
 * document's owner fields when a tab is active and its entry carries them,
 * otherwise from the summary alone (no tab: a doc-less message, which
 * Tandem's Claude owns by presence and anyone may claim otherwise, §7.1).
 * Null when neither is published (ownership off: the composer is unchanged).
 *
 * `active` is the active tab's fields: `undefined` when there is no active
 * tab or its entry carries none.
 */
export function composerLine(
  active: PublishedOwnerFields | undefined,
  summary: OwnershipSummary | null,
  chatOwners?: ReadonlyMap<string, PublishedChatMessageOwner>,
): ComposerLine | null {
  const line = whoAnswers(active, summary);
  // #2358 PR 5e (ownership design §10.2: the stale flag "drives ... the
  // composer's Start offer (where Start can help)"; Bryan, 2026-11-24, "Yes
  // (Recommended)", asked as "where Tandem's Claude could answer"): a stale
  // chat message with no controlling badge, and Tandem's Claude could answer
  // it, so the line offers 5b's Start. A "no AI" line already carries its own
  // remedy. Not while Tandem's Claude is already running: Start cannot help
  // then (the same test as the not-present offer). With the per-message facts
  // (`chatOwners`, which App passes), not when Tandem's Claude may take no
  // such stale message (the server's `tandemMayTake`: held by another session,
  // whose per-message owner wins over presence, ownership design §7.1, or lost
  // to Tandem's Claude by the user's Release or Assign), so a started
  // Tandem's Claude could not answer it.
  if (
    line?.kind === "to" &&
    summary?.chatStale === true &&
    summary.tandemStartable &&
    !summary.tandemRunning &&
    (chatOwners === undefined || startCouldAnswerStaleChat(chatOwners))
  ) {
    return { ...line, remedy: "start" };
  }
  return line;
}

/**
 * Whether some stale message with no controlling badge (the summary's
 * `chatStale` set, as {@link chatStaleWaitMs} reads it) is one a started
 * Tandem's Claude could answer: the server's published `tandemMayTake`,
 * decided by the rules Tandem's Claude's poll is judged by. Never re-derived
 * here from `heldBy` and `owner`, which carry no loss record.
 */
function startCouldAnswerStaleChat(
  chatOwners: ReadonlyMap<string, PublishedChatMessageOwner>,
): boolean {
  for (const facts of chatOwners.values()) {
    if (facts.stale && facts.heldBy !== "document" && facts.tandemMayTake) return true;
  }
  return false;
}

function whoAnswers(
  active: PublishedOwnerFields | undefined,
  summary: OwnershipSummary | null,
): ComposerLine | null {
  if (active) {
    const { owner, stale } = active;
    if (owner !== null) {
      if (isTandemAgentKind(owner.displayKind)) {
        if (summary === null) return { kind: "to", text: `→ ${tandemAgentName()}` };
        if (summary.tandemPresent) {
          return summary.tandemRunning
            ? { kind: "to", text: `→ ${tandemAgentName()}` }
            : { kind: "to", text: `→ ${tandemAgentName()} ${WILL_START_TEXT}` };
        }
        return noAi(summary);
      }
      const name = holderName(owner);
      return { kind: "to", text: stale === null ? `→ ${name}` : `→ ${name} ${STALE_TEXT[stale]}` };
    }
    // Unowned: the first session to check in claims it; with no other
    // session attached, Tandem's Claude when today's rule would start it.
    if (summary === null || summary.otherAiAttached) return FIRST_TO_CHECK_IN;
    if (summary.tandemPresent && summary.tandemRunning) return FIRST_TO_CHECK_IN;
    return willStart(summary) ?? noAi(summary);
  }
  if (summary === null) return null;
  // No tab (ownership design §7.1): Tandem's Claude by presence, else claimable.
  if (summary.tandemPresent) {
    return tandemLine(summary) ?? { kind: "to", text: `→ ${tandemAgentName()} ${WILL_START_TEXT}` };
  }
  if (summary.otherAiAttached) return FIRST_TO_CHECK_IN;
  return willStart(summary) ?? noAi(summary);
}

// ---------------------------------------------------------------------------
// #2358 PR 5e: a chat message's controls (ownership design §10.2, "Chat with
// no controlling badge"; Bryan, 2026-11-24, "A line per message
// (Recommended)").

/**
 * A message Release's label, saying where it goes (Bryan, 2026-11-24, "Yes,
 * say where (Recommended)"): the document Release's two destinations, as the
 * native menu words them, and (decided here) the third a message has, its
 * open document held by another session.
 */
const MESSAGE_RELEASE_TEXT: Record<PublishedChatReleaseTo, () => string> = {
  "tandem-claude": () => `Release — ${releaseToTandemText()}`,
  unassigned: () => "Release — Unassigned",
  document: () => "Release — Back to its document",
};

export interface MessageControlView {
  /** Who holds the message: "terminal owner-k7qx", "Tandem's Claude" or "Unassigned". */
  readonly holder: string;
  /** Release's label, or null when Release does not apply. */
  readonly release: string | null;
  /** Assign applies ("Assign…" opens the owners list). */
  readonly assign: boolean;
}

/**
 * The control line under one unanswered message, or null when none is shown.
 * Only for a message whose facts offer Assign or Release (never one that
 * follows its open document: its document's badge has its controls), at any
 * age, and, like the badge, only when it says something: the message has a
 * per-message owner, nobody holds it, or another session is attached; always
 * with no summary (stdio mode, or no launcher). No facts (ownership off, or an
 * answered message) is always null.
 */
export function messageControlView(
  facts: PublishedChatMessageOwner | undefined,
  summary: OwnershipSummary | null,
): MessageControlView | null {
  if (!facts || (!facts.assign && !facts.release)) return null;
  const saysSomething =
    summary === null ||
    summary.otherAiAttached ||
    facts.heldBy === "message" ||
    facts.owner === null;
  if (!saysSomething) return null;
  return {
    holder: facts.owner === null ? UNASSIGNED_TEXT : holderName(facts.owner),
    // The reader keeps `releaseTo` exactly where `release` holds.
    release: facts.releaseTo === null ? null : MESSAGE_RELEASE_TEXT[facts.releaseTo](),
    assign: facts.assign,
  };
}

/**
 * A message control's refusal, in words (`POST /api/ownership`'s message
 * answers, ADR-054's 5a-2 amendment): the four message answers in Bryan's
 * copy (2026-11-24, "Accept (Recommended)"), a vanished session as for a
 * document, and (decided here) a message-worded fallback.
 */
export function messageOwnershipErrorText(code: string | null): string {
  switch (code) {
    case "unknown-message":
      return "This message was removed";
    case "follows-document":
      return "This message follows its document — use the document's tab";
    case "answered":
      return "This message was already answered";
    case "not-controllable":
      return "A local model is handling this message";
    case "owner-detached":
    case "unknown-owner":
      return ownershipErrorText(code);
    default:
      return "Couldn't change who answers this message — try again";
  }
}

/** A control's refusal, in words (ownership design §10.1's answers). */
export function ownershipErrorText(code: string | null): string {
  switch (code) {
    case "busy":
      return "An operation is in progress — try again";
    case "owner-detached":
    case "unknown-owner":
      return "That session just disconnected — pick another or Release";
    case "unknown-document":
      return "This document is no longer open";
    default:
      return "Couldn't change who works on this document — try again";
  }
}
