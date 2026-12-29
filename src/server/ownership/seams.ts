/**
 * The seams `index.ts` wires at boot (sources, sinks, the chat side), the test hooks, and the
 * rate-limited log. Each variable here is assigned only in this file; the other files read it.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { ownershipEnabled } from "../ownership-flag.js";
import type { ChatPublishState, LauncherFacts } from "./decision-types.js";
import {
  type CompositeStep,
  DEFAULT_GRACE_MS,
  type OwnershipChatSide,
  type OwnSpawn,
  type TransportViewEntry,
  type WakeCause,
} from "./types.js";

const NO_CHAT_SIDE: OwnershipChatSide = Object.freeze({
  handledKeys: () => new Set<string>(),
  messagesOn: () => [],
  unhandledKeys: () => [],
  message: () => undefined,
  reOwe: () => {},
  settleCandidates: () => [],
  addSettles: () => [],
  owedToFreshReader: () => [],
});
export let transportView: () => ReadonlyArray<TransportViewEntry> = () => [];
export let presenceSource: () => boolean = () => false;
/** The own-spawn seam (#2358 PR 3b-2b3a): set by `index.ts`'s supervisor setup (3b-2b4a). */
export let ownSpawnSource: (() => OwnSpawn | null) | undefined;
export let ownChildCheck: ((sessionId: string) => boolean) | undefined;
export let waitingProbe: (documentId: string, ownerId: string) => boolean = () => false;
export let startOrWakeSink: (
  cause: "document" | "message" | "departure" | "solo-release" | "mode-known",
) => void = () => {};
export let requestWakeSink: () => void = () => {};
export let ownershipFrameSink: () => void = () => {};
let publishSink: (documentIds?: readonly string[]) => void = () => {};
let chatPublishSink: () => void = () => {};
export let launcherFactsSource: () => LauncherFacts | null | undefined = () => undefined;
export let oldestWaitingProbe: (documentId: string) => number | null = () => null;
export let roundOpener:
  | ((owed: { documents: readonly string[]; messages: readonly string[] }) => void)
  | undefined;
export let openDocumentIds: () => Iterable<string> = () => [];
export let seqSource: () => number = () => 0;
export let inboxHandover: (documentId: string) => void = () => {};
export let chatSide: OwnershipChatSide = NO_CHAT_SIDE;
export let chatFaultForTests:
  | ((at: "re-owe" | "close" | "apply" | "commit" | "settles") => void)
  | undefined;
export let wakeObserverForTests: ((cause: WakeCause) => void) | undefined;
export let compositeObserver: ((step: CompositeStep, documentId: string) => void) | undefined;
export let noticeFaultForTests: ((at: "change" | "close", documentId: string) => void) | undefined;
export let graceMs = DEFAULT_GRACE_MS;

/**
 * The seams `src/server/index.ts` wires at start-up, by what each is for (not
 * by its setter's name: source pins count those). Each has a harmless default
 * (not present, nothing waiting, do nothing), so a wiring line dropped from
 * start-up would fail silently: no wake, no badge, no handover, with every
 * unit test still passing because tests wire their own. `transportView` is
 * not here: `startMcpServerHttp` sets it itself, and stdio mode never does.
 */
export const BOOT_SEAMS = [
  "sequence source",
  "inbox handover",
  "waiting probe",
  "presence",
  "start-or-wake sink",
  "wake request sink",
  "launcher facts",
  "own spawn",
  "frame sink",
  "open documents",
  "chat side",
  "round opener",
  "oldest waiting probe",
  "publish sink",
  "chat publish sink",
] as const;
const wired = new Set<(typeof BOOT_SEAMS)[number]>();

/**
 * Start-up's last word on the wiring: throws, naming each of
 * {@link BOOT_SEAMS} no setter has been called for. `index.ts` calls it once,
 * after the wiring block, in both transport modes and whatever the flag says
 * (the wiring does not depend on it). Nothing else calls it, so a test that
 * leaves seams unset is unaffected.
 */
export function assertOwnershipSeamsWired(): void {
  const missing = BOOT_SEAMS.filter((seam) => !wired.has(seam));
  if (missing.length > 0) {
    throw new OwnershipWiringError(`Ownership seams not wired at start-up: ${missing.join(", ")}`);
  }
}

/**
 * What {@link assertOwnershipSeamsWired} throws. Its own class because the
 * fault is in the build, the same at every start whatever is open: start-up's
 * failure handler must not count it against the files it reopened.
 */
export class OwnershipWiringError extends Error {
  override name = "OwnershipWiringError";
}

/**
 * The write half of {@link setOwnSpawnSource}, kept beside the two variables
 * it assigns: the setter itself also names the teardown listener, which sits
 * in a later layer (`lifecycle.ts`).
 */
export function storeOwnSpawnSource(
  source: (() => OwnSpawn | null) | undefined,
  isOwnChild: ((sessionId: string) => boolean) | undefined,
): void {
  ownSpawnSource = source;
  ownChildCheck = source === undefined ? undefined : isOwnChild;
  if (source === undefined) wired.delete("own spawn");
  else wired.add("own spawn");
}

/** The seams, sinks and test hooks above, back to their boot defaults. */
export function resetSeamsForTests(): void {
  wired.clear();
  chatStateMemo = undefined;
  compositeObserver = undefined;
  noticeFaultForTests = undefined;
  transportView = () => [];
  presenceSource = () => false;
  ownSpawnSource = undefined;
  ownChildCheck = undefined;
  waitingProbe = () => false;
  openDocumentIds = () => [];
  seqSource = () => 0;
  inboxHandover = () => {};
  chatSide = NO_CHAT_SIDE;
  chatFaultForTests = undefined;
  wakeObserverForTests = undefined;
  startOrWakeSink = () => {};
  requestWakeSink = () => {};
  ownershipFrameSink = () => {};
  publishSink = () => {};
  chatPublishSink = () => {};
  launcherFactsSource = () => undefined;
  oldestWaitingProbe = () => null;
  roundOpener = undefined;
  graceMs = DEFAULT_GRACE_MS;
}
export const lastLogAt = new Map<string, number>();

/**
 * Run `fn`; log and return `fallback` if it throws. Every entry point that
 * production calls goes through this: they run inside `onsessioninitialized`,
 * the registry's removal path, a stream's `close` listener and timer callbacks,
 * where a throw would leak a server, reject the reaper or exit the process.
 */
export function total<T>(what: string, fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    logLimited(`throw:${what}`, `[ownership] ${what} failed: ${errorText(err)}`);
    return fallback;
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * At most one line per key per minute; `resetOwnershipForTests` forgets the
 * keys. Never pass it a session id. `withErrorBoundary`'s no-caller line uses
 * it too, so there is one limiter.
 */
export function logLimited(key: string, line: string): void {
  const now = Date.now();
  const last = lastLogAt.get(key);
  if (last !== undefined && now - last < 60_000) return;
  lastLogAt.set(key, now);
  console.error(line);
}

/** Install the registry view attachment is judged from. `startMcpServerHttp` calls it. */
export function setTransportView(view: () => ReadonlyArray<TransportViewEntry>): void {
  transportView = view;
}

/** Presence seam (ownership design §8.1). `src/server/index.ts` wires the supervisor's
 * announced presence (PR 3b-1, `Supervisor.tandemPresence`) here inside the launcher
 * supervisor's setup (#2358 PR 3b-2b4a); unwired, or flag off, not present. */
export function setTandemPresenceSource(source: () => boolean): void {
  presenceSource = source;
  wired.add("presence");
}

/**
 * "Waiting" seam (ownership design §8.5): step 5 of {@link setDocOwner} asks
 * it whether the document's new owner has work waiting. `src/server/index.ts`
 * wires the inbox's document half, `documentWaiting` (#2358 PR 3b-2b1b),
 * pinned from source in `tests/server/ownership-source-pins.test.ts`;
 * unwired it answers false. Step 5 asks it only flag on, only when the new
 * owner is Tandem's Claude, the caller is not, and the cause is not
 * `take-back`; flag on, the default rule's writers (a lapse, the user-open
 * default, presence's moves) reach it while Tandem's Claude is present
 * (presence wired in 3b-2b4a). A true answer reaches `startOrWake`, which
 * forwards to the supervisor (3b-2b1c). Step 5 asks it through `waitingAtDocumentChange`
 * (3b-2b1b-chat-step5): the probe first, exactly as `(documentId,
 * next.ownerId)`, and only when it answers false the chat that follows the
 * document. A throw from the probe is not caught there: it reaches
 * `setDocOwner`'s `total`, as before. `tandemWorkWaiting` (#2358 PR
 * 3b-2b1b-chat) also asks it, flag on, for each document Tandem's Claude
 * holds and, while no other session is connected, for each open document
 * nobody holds that it could claim (3b-2b1b-claimable); the supervisor's
 * start-or-wake pass asks that decision (3b-2b1c, `workWaiting`).
 */
export function setWaitingProbe(probe: (documentId: string, ownerId: string) => boolean): void {
  waitingProbe = probe;
  wired.add("waiting probe");
}

/**
 * The ids of the open documents (#2358 PR 3b-2b1b-claimable): what
 * {@link tandemWorkWaiting} reads to find claimable work, an open document
 * nobody holds. `src/server/index.ts` wires `getOpenDocs().keys()` beside the
 * waiting probe, before both transport branches (pinned from source in
 * `tests/server/ownership-source-pins.test.ts`): a seam, because importing
 * `documents/` or `document-service` here would close an import cycle.
 * Unwired it answers no document, so nothing claimable counts. Only stored:
 * read only by a flag-on `tandemWorkWaiting`, which copies it into a set
 * before it asks anything.
 */
export function setOpenDocumentIdsSource(source: () => Iterable<string>): void {
  openDocumentIds = source;
  wired.add("open documents");
}

/**
 * Source of `sinceSeq` (ownership design §2): the delivery registry's counter.
 * `src/server/index.ts` wires it at boot (pinned from source in
 * `tests/server/ownership-source-pins.test.ts`); unwired it answers 0. Read
 * when an entry is written, so for a claim made by a write it is the counter
 * at the moment the claim takes effect. A claim made by an inbox poll (the
 * scope PR) passes its own value to `setDocOwner` instead: the counter before
 * its pass.
 */
export function setOwnershipSeqSource(source: () => number): void {
  seqSource = source;
  wired.add("sequence source");
}

/**
 * The inbox's half of a handover (ownership design §6.3): what makes the
 * comments and replies a document's previous owner was shown count as unseen
 * again. `src/server/index.ts` wires `handOverDocumentInbox` at boot (pinned
 * from source in `tests/server/ownership-source-pins.test.ts`); unwired it
 * does nothing, so a handover would re-owe nothing and no unit test would
 * notice. A seam because this module never imports the inbox. Synchronous:
 * a function that returned a promise would run outside `handOver`'s guard.
 */
export function setOwnershipInboxHandover(handover: (documentId: string) => void): void {
  inboxHandover = handover;
  wired.add("inbox handover");
}

/**
 * The chat side (the chat owners PR, R2.2): how this module reads which
 * messages are handled, which messages are on a document and what a row says,
 * and how it re-owes a message, without importing the inbox. `src/server/index.ts`
 * wires `inbox/chat-settle.ts`'s `ownershipChatSide` at boot (pinned from source in
 * `tests/server/ownership-source-pins.test.ts`). Unwired it answers that
 * nothing is handled, nothing is on any document, no row exists and a re-owe
 * writes nothing, so no unit test would notice a server that forgot it.
 */
export function setOwnershipChatSide(side: OwnershipChatSide): void {
  chatSide = side;
  wired.add("chat side");
}

/**
 * Where `startOrWake` forwards (#2358 PR 3b-2b1c-a): `src/server/index.ts`
 * sets a sink that calls the supervisor's `startOrWake` through its
 * `launcherSupervisor` reference, read at call time (null does nothing). Only
 * stored; called only by a flag-on `startOrWake`.
 */
export function setStartOrWakeSink(
  sink: (cause: "document" | "message" | "departure" | "solo-release" | "mode-known") => void,
): void {
  startOrWakeSink = sink;
  wired.add("start-or-wake sink");
}

/**
 * Where a run start's wake goes (#2358 PR 3b-2b4b; ownership design §8.2,
 * §8.6): `src/server/index.ts` sets a sink that calls the supervisor's
 * `requestWake` through its `launcherSupervisor` reference, read at call time.
 * The supervisor's writer asks the licence (`requestWakeOnSpawn`), so the
 * refusal is the supervisor's (Critical Rule 9). Only stored; called only by
 * a flag-on {@link noteTandemRunStart}.
 */
export function setRequestWakeSink(sink: () => void): void {
  requestWakeSink = sink;
  wired.add("wake request sink");
}

/**
 * Where the `ownership` frame goes (#2358 PR 3b-2d; ownership design §4.4,
 * §8.6, §8.7): `src/server/index.ts` sets a sink that calls the wake socket's
 * `requestOwnershipFrame`, whose writer asks the licence at the moment it
 * writes (Critical Rule 9), so the refusal is the wake socket's, as the
 * supervisor's is for `requestWake`. Only stored; called only by a flag-on
 * {@link sendOwnershipFrame}.
 */
export function setOwnershipFrameSink(sink: () => void): void {
  ownershipFrameSink = sink;
  wired.add("frame sink");
}

/**
 * Where the delivery rounds of owed work are opened (#2358 PR 3b-2b5;
 * handover gap (d), the reopen round): `src/server/index.ts` sets
 * `events/queue.ts`'s `openRoundsForOwedWork`, which opens nothing while rounds are
 * not keyed. A seam because this module never imports `events/`. Only
 * stored; called only by a flag-on change of owner, run start or reopen.
 */
export function setDeliveryRoundOpener(
  open: (owed: { documents: readonly string[]; messages: readonly string[] }) => void,
): void {
  roundOpener = open;
  wired.add("round opener");
}

/**
 * Step 4's publish (#2358 PR 5a-3). `src/server/index.ts` wires it to
 * `requestOwnershipPublish` (`ownership-publish.ts`). Only stored; called by
 * a flag-on change of owner, a record's grace starting or ending, presence,
 * a new session, a mode change, and a holder's check-in. With `documentIds`
 * (a check-in only, from this module) it asks for those documents' entries
 * alone; without, the full republish.
 */
export function setOwnershipPublishSink(sink: (documentIds?: readonly string[]) => void): void {
  publishSink = sink;
  wired.add("publish sink");
}

/** The launcher's facts (#2358 PR 5a-3). Unwired, or null: no launcher. */
export function setLauncherFactsSource(source: () => LauncherFacts | null | undefined): void {
  launcherFactsSource = source;
  wired.add("launcher facts");
}

/**
 * When the document's oldest waiting item was written, or null when nothing
 * waits (#2358 PR 5a-3): `documentWaiting`'s rule (`oldestDocumentWaitingAt`
 * in `inbox/waiting.ts`), wired in `index.ts` beside the waiting probe.
 */
export function setOldestWaitingProbe(probe: (documentId: string) => number | null): void {
  oldestWaitingProbe = probe;
  wired.add("oldest waiting probe");
}

/** Fixed text: no id, no record, nothing from the error. */
const PUBLISH_FAILED =
  "[ownership] the owner fields could not be republished; the next change or tick republishes them.";

export function requestPublish(documentIds?: readonly string[]): void {
  chatStateMemo = undefined;
  try {
    if (documentIds === undefined) publishSink();
    else publishSink(documentIds);
  } catch {
    logLimited("publish-failed", PUBLISH_FAILED);
  }
}

/**
 * The chat republish (#2358 PR 5d). `src/server/index.ts` wires it to
 * `requestOwnershipChatPublish` (`ownership-publish.ts`): the per-message
 * facts, the summary and the entries of the documents whose chat waiting
 * changed. Only stored; called by a flag-on change of a message's owner, its
 * loss or its carried-over status, a chat handover and a deleted record.
 */
export function setOwnershipChatPublishSink(sink: () => void): void {
  chatPublishSink = sink;
  wired.add("chat publish sink");
}

/** Ask the chat republish. Flag off it does nothing. Never throws. */
export function requestChatPublish(): void {
  if (!ownershipEnabled()) return;
  chatStateMemo = undefined;
  try {
    chatPublishSink();
  } catch {
    logLimited("publish-failed", PUBLISH_FAILED);
  }
}

/**
 * The look of the current synchronous run. A republish reads it once per
 * document entry and again for the summary and the facts, so it is built
 * once and dropped one microtask later, at once when anything asks a
 * republish (whose changes it may not have seen), and at the start of every
 * republish ({@link freshChatLook}).
 */
export let chatStateMemo: ChatPublishState | undefined;

/**
 * Drop the current look (#2358 PR 5d): `ownership-publish.ts` calls it at the
 * start of each republish, so a republish never reads a look built before a
 * chat write that asked it (that write's observer reaches the publisher,
 * never this module).
 */
export function freshChatLook(): void {
  chatStateMemo = undefined;
}

/** Keep `state` as the current look ({@link chatStateMemo}). */
export function rememberChatLook(state: ChatPublishState): void {
  chatStateMemo = state;
}

/** Drop the current look if it is still `state`: a later look is left alone. */
export function dropChatLookIfStill(state: ChatPublishState): void {
  if (chatStateMemo === state) chatStateMemo = undefined;
}

/**
 * Make the chat half of a handover (`"re-owe"`), of a close (`"close"`), a
 * reply's apply (`"apply"`), a poll's chat commit (`"commit"`, inside
 * `commitChat`) or a reply's step 1 `settles` write (`"settles"`) throw;
 * undefined clears it.
 */
export function setChatOwnershipFaultForTests(
  fault: ((at: "re-owe" | "close" | "apply" | "commit" | "settles") => void) | undefined,
): void {
  chatFaultForTests = fault;
}

/**
 * Watch `startOrWake` (step 5): told each cause that reaches it while
 * ownership is on, before any cause is dropped or forwarded. Undefined clears it.
 */
export function setWakeObserverForTests(observer: ((cause: WakeCause) => void) | undefined): void {
  wakeObserverForTests = observer;
}

/**
 * Watch the composite: `observer` is told each step `setDocOwner` reaches,
 * whether or not the step has a body yet. For "this call changed no
 * ownership" assertions that stay true once later PRs fill the steps in.
 */
export function setCompositeObserverForTests(
  observer: ((step: CompositeStep, documentId: string) => void) | undefined,
): void {
  compositeObserver = observer;
}

/**
 * Make change-notice queueing throw, at step 3 of the composite
 * (`"change"`) or at the tab close (`"close"`): `fault` runs first and may
 * throw. Undefined clears it.
 */
export function setChangeNoticeFaultForTests(
  fault: ((at: "change" | "close", documentId: string) => void) | undefined,
): void {
  noticeFaultForTests = fault;
}

/** Shorten the grace for a test. */
export function setGraceMsForTests(ms: number): void {
  graceMs = ms;
}
