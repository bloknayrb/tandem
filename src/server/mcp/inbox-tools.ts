/**
 * The three inbox tools. The code they call lives in src/server/inbox/.
 */
import { z } from "zod";
import { classifyClientName } from "../../shared/client-attribution.js";
import { CHAT_ACK_RULE } from "../../shared/launcher/contract.js";
import { isStoreReadOnly } from "../annotations/store.js";
import {
  appendClaudeChatMessage,
  notifyTandemReply,
  REPLY_TO_UNMATCHED_WARNING,
} from "../chat/writes.js";
import {
  closeMessageDeliveryRound,
  recordInboxPoll,
  resolveDeliveryRound,
} from "../events/delivery-state.js";
import {
  collectCursorChat,
  collectUnreadChat,
  markUserChatRead,
  type UnreadChat,
} from "../inbox/chat.js";
import { acknowledgeCursor } from "../inbox/chat-settle.js";
import { collectInboxDocuments, nextCursor } from "../inbox/collect.js";
import { endObservedNotices, type PassLog, undoPass, undoPassOn } from "../inbox/ledgers.js";
import {
  CHAT_ACK_DIRECTIVE,
  CHAT_REFUSED_DIRECTIVE,
  CHECK_INBOX_DESCRIPTION,
  CHECK_INBOX_DESCRIPTION_OWNED,
  changedEntry,
  documentLabels,
  isNamedLoss,
  lastLosses,
  localPeriodInbox,
  type NamedLoss,
  noDocumentInboxNote,
  owedAtSwitchSentence,
} from "../inbox/response-text.js";
import { noticeFaultForTests, responseCorruptorForTests } from "../inbox/state.js";
import type { PollScope } from "../inbox/types.js";
import { aiRefusal } from "../license/ai-refusal.js";
import { readModeProvenance, readModeState, reportedMode } from "../mode.js";
import { inLocalPeriod } from "../models/local-period.js";
import { inboxOwnership } from "../sessions/ownership.js";
import {
  inboxExcludedAllNote,
  inboxExcludedNamedNote,
  inboxExcludedSomeNote,
  inboxLostNote,
} from "../sessions/ownership-refusal.js";
import { getCurrentDoc, getOpenDocs } from "./document.js";
import { getDocumentStore } from "./document-store.js";
import { isGreetingReply } from "./greeting-reply.js";
import { decodeCursor, deliveryRegistry, encodeCursor, START_CURSOR } from "./inbox-cursor.js";
import { describeIssues } from "./inbox-log-format.js";
import {
  checkInboxLocalPeriodShape,
  checkInboxOutputShape,
  checkInboxOwnershipShape,
} from "./output-schemas.js";
import {
  mcpError,
  mcpStructured,
  mcpSuccess,
  noDocumentError,
  withErrorBoundary,
  withStructuredErrors,
} from "./response.js";
import { IDEMPOTENT_WRITE_TOOL, READ_ONLY_TOOL } from "./tool-annotations.js";
import type { ToolHost } from "./tool-host.js";
import { withTypingPresence } from "./typing-presence.js";

export function registerAwarenessTools(server: ToolHost): void {
  server.tool(
    "tandem_getActivity",
    "Report whether the user is currently typing (`isTyping`) and where their cursor is, in " +
      "the target document. Call it before annotating or editing near the user's cursor — " +
      "annotating text someone is mid-sentence on is disruptive, and the range is likely to " +
      "move under you. Returns four fields — `active`, `isTyping`, `cursor`, `lastEdit` — and " +
      "no selection: use tandem_checkInbox's `activity.selectedText` for the most recent " +
      "selection (see `activity.selectionAt`). " +
      "`cursor` is a flat text offset in UTF-16 code units — the same coordinate system as " +
      "annotation ranges. It is a proximity hint, not an edit anchor: only a document change " +
      "triggers a write, the last of those publishes wherever the caret is by then, and it " +
      "carries no snapshot — so take ranges from tandem_resolveRange or tandem_search. " +
      "An edit you make yourself shifts the user's caret too, and the editor showing that " +
      "document refreshes `cursor` in place a moment later; `isTyping` and `lastEdit` stay " +
      "as the user left them and never report your own edit as their activity. That refresh " +
      "needs a mounted editor and is debounced, so for a background tab, a document no " +
      "browser is showing, or a read taken right after your own edit, `cursor` is still the " +
      "PRE-edit offset — re-read it after a moment rather than trusting it to have moved. " +
      "Returns presence only; " +
      "it does not return document content or pending user messages (use tandem_checkInbox " +
      "for those).",
    {
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
    },
    READ_ONLY_TOOL,
    withErrorBoundary("tandem_getActivity", async ({ documentId }) => {
      const store = getDocumentStore(documentId);
      if (!store) return noDocumentError();

      const { activity } = store.getUserAwareness();

      if (!activity) {
        // `isTyping` is present on BOTH branches. The tool description names it
        // as the headline field, and a caller reading `data.isTyping` on the
        // no-activity branch used to get `undefined` — falsy, so the common
        // `if (!isTyping)` read happened to work, and a `typeof` or a strict
        // `=== false` check silently did not. Never seen: awareness is absent
        // only before the first client write.
        return mcpSuccess({
          active: false,
          isTyping: false,
          cursor: null,
          lastEdit: null,
          message: "No activity detected",
        });
      }

      // Consider user active if last edit was within 10 seconds
      const isActive = activity.isTyping || Date.now() - activity.lastEdit < 10000;

      return mcpSuccess({
        active: isActive,
        isTyping: activity.isTyping,
        cursor: activity.cursor,
        lastEdit: activity.lastEdit,
      });
    }),
  );

  // Ownership (the scope PR): whether this registration advertises the
  // `ownership` field, decided once here and kept for every call, so the
  // response and the backstop schema always match what `tools/list` said.
  const ownershipField = inboxOwnership.responseField();
  // The local period's field (#1123 A2, R1.2) is always declared.
  const inboxOutputShape = {
    ...checkInboxOutputShape,
    ...(ownershipField ? checkInboxOwnershipShape : {}),
    ...checkInboxLocalPeriodShape,
  };
  const inboxBackstopSchema = z.object(inboxOutputShape);
  server.registerTool(
    "tandem_checkInbox",
    {
      description: ownershipField ? CHECK_INBOX_DESCRIPTION_OWNED : CHECK_INBOX_DESCRIPTION,
      inputSchema: {
        documentId: z
          .string()
          .optional()
          .describe(
            ownershipField
              ? "Limit comments, replies and accept/dismiss responses to one document. Omit it to poll every open document that is yours to answer — the usual call"
              : "Limit comments, replies and accept/dismiss responses to one document. Omit it to poll every open document — the usual call",
          ),
        cursor: z
          .string()
          .optional()
          .describe(
            'The `cursor` your previous tandem_checkInbox returned, passed back unchanged; "start" on your first poll. It acknowledges what that poll returned. Omitted, each item is returned once, shared by every caller that omits it',
          ),
      },
      outputSchema: inboxOutputShape,
      // #2294: with a cursor, a repeat writes nothing the first call did not
      // (every write follows from the cursor passed in) and returns what that
      // cursor is still owed. Without one the call is not idempotent, but a
      // retry after a lost response loses nothing the lost response had not
      // already lost. See `tool-annotations.ts`.
      annotations: IDEMPOTENT_WRITE_TOOL,
    },
    withStructuredErrors(
      withErrorBoundary("tandem_checkInbox", async ({ documentId, cursor }, caller) => {
        // Stamped BEFORE the document check, deliberately. The fact being
        // recorded is "a model reached for the inbox" — the only signal in the
        // server written by a model rather than by a transport — and that is
        // equally true when the poll lands on a closed document. Moving it
        // below the guard would make the pull path look dead during exactly the
        // window a user is most likely to be told it is.
        recordInboxPoll();
        // #1123 A2 (R1.1, R1.3): while a local model answers Tandem chat,
        // Claude is handed nothing. Before the scope, the acknowledgement and
        // every collector: nothing is stamped, acknowledged, assigned a
        // sequence, scoped or claimed, and no delivery round is resolved, so
        // everything owed before this poll is still owed after it.
        if (inLocalPeriod()) return localPeriodInbox(cursor);
        // `""` is treated as omitted: `getCurrentDoc("")` would otherwise
        // resolve to no document even with one active.
        const requestedId = documentId || undefined;
        // No document is NOT an error here. Chat lives in CTRL_ROOM, not on a
        // document, and returning NO_DOCUMENT is how a chat sent with every tab
        // closed went unanswered: the supervisor's Claude polled, got the
        // error, and never reached the chat loop. That held for an explicit id
        // naming a closed tab too. So the poll always runs; with nothing read
        // the document buckets are empty and the summary says why.

        // WS-A2: single live read of the three-state mode, used both to gate
        // the Solo privacy hold (`hideFromAI` in the surfacer) and to report
        // the two-state `mode` below. Read once so the gate and the reported
        // value can never disagree within a single poll.
        const modeState = readModeState();

        // #2064 / #2294: the delivery contract. With a `cursor`, what this
        // reader has been handed lives in the cursor alone (`inbox-cursor.ts`):
        // its acknowledgement is applied first — chat stamped read, nothing
        // else written — then everything it is still owed is returned with the
        // next cursor. Without one (`""` is treated as omitted), the legacy
        // contract: shared ledgers, each item returned once to whichever
        // cursor-less caller polls first, chat stamped read on return.
        const decoded = cursor ? decodeCursor(cursor) : null;
        const reader = decoded?.cursor ?? null;

        // Ownership scope (the scope PR; design §6.2). Flag off this is the
        // unscoped answer and nothing below changes. Flag on, the caller's
        // scope over the open documents is decided ONCE, here, with the
        // poll's one clock reading, and serves the acknowledgement, the pass
        // and the commit's claims alike. The caller is passed along unread.
        const scope = inboxOwnership.begin(caller, getOpenDocs().keys(), performance.now());
        const log: PassLog = {
          counterBefore: new Map(),
          legacyWrites: new Map(),
          ackedExisting: new Map(),
        };

        if (reader) acknowledgeCursor(reader, scope);

        // PR #2225 review: NOTHING durable happens until the whole response
        // has validated. The documents' ledgers are staged, the chat is
        // collected unstamped, the response is built and checked against the
        // output schema the SDK enforces, and only then are the ledgers
        // committed, the chat stamped (`read`, or `delivered` on a cursor poll)
        // and the delivery round resolved. A response the SDK would reject used
        // to be rejected AFTER every item in it was stamped delivered — so the next poll skipped them all. (A
        // cursor poll's registry seqs are assigned during the pass; assigning
        // is not acknowledging, so a rejected response loses nothing there
        // either: the reader still holds its old cursor.)
        //
        // This section MUST stay synchronous — `safeParse`, never
        // `safeParseAsync`, and no `await` anywhere from here to the commit. An
        // await would let another poll, or a user edit, interleave between what
        // was validated and what is committed.

        // Every document-scoped field — the three annotation buckets and
        // `activity` — comes from `collectDocumentInbox`, whose per-record
        // filters (notes, private records, the Solo hold) are the same for
        // every document it reads.
        // Flag on, anything that throws between the pass and the end of the
        // commit would leave this poll's registry entries behind, hiding
        // their items from the next reader (R1.7): undo them, then let the
        // error reach the boundary as before.
        // What this poll drained (the change-notice PR), so a throw after the
        // drain point can give it back (R4.2).
        let drained: ReturnType<PollScope["drainChanges"]> | undefined;
        // The chat this poll collected, and once its commit ran (the chat
        // owners PR, R4.4): what it stamped and the owners it set, so a throw
        // after that point can put both back.
        let chat: UnreadChat | undefined;
        let chatCommitted:
          | { handed: string[]; out: { owners: string[]; handed: string[] } }
          | undefined;
        try {
          const docs = collectInboxDocuments(requestedId, modeState, reader, scope, log);
          const { userActions, userResponses, userReplies, activity, activityDocumentId } = docs;

          // Bucket 3: user chat from CTRL_ROOM — on a cursor-less poll the unread
          // messages, not yet marked read; on a cursor poll what this reader is owed.
          // The registry counter before the chat pass: the `sinceSeq` of a
          // claim made through chat on a document no pass read (R4.7).
          const chatCounterBefore = deliveryRegistry.counter;
          chat = reader ? collectCursorChat(reader.chat, scope) : collectUnreadChat(scope);
          const chatMessages = chat.messages;
          const nextCursorString = reader
            ? encodeCursor(
                nextCursor(reader, docs, chat.held, requestedId === undefined, chat.handOut),
              )
            : START_CURSOR;

          // Reported mode is the two-state view of the same live read used for
          // the hold gate: indeterminate (mode key absent, e.g. restart) collapses
          // to the default, matching the pre-WS-A2 `.catch(TANDEM_MODE_DEFAULT)`.
          const mode = reportedMode(modeState);

          // Build summary
          const parts: string[] = [];
          if (userActions.length > 0) {
            const typeCounts: Record<string, number> = {};
            for (const a of userActions) {
              typeCounts[a.type] = (typeCounts[a.type] || 0) + 1;
            }
            const typeList = Object.entries(typeCounts)
              .map(([t, n]) => `${n} ${t}${n > 1 ? "s" : ""}`)
              .join(", ");
            parts.push(`${userActions.length} new: ${typeList}`);
          }
          if (userResponses.length > 0) {
            const statusCounts: Record<string, number> = {};
            for (const r of userResponses) {
              statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
            }
            const statusList = Object.entries(statusCounts)
              .map(([s, n]) => `${n} ${s}`)
              .join(", ");
            parts.push(statusList);
          }
          if (userReplies.length > 0) {
            parts.push(`${userReplies.length} new repl${userReplies.length > 1 ? "ies" : "y"}`);
          }
          if (chatMessages.length > 0) {
            parts.push(
              `${chatMessages.length} new chat message${chatMessages.length > 1 ? "s" : ""}`,
            );
            parts.push(CHAT_ACK_DIRECTIVE);
            // With ownership on a reply can be refused (another session answers
            // that message), so the directive says what to do then (the flip).
            if (ownershipField && scope.scoped) parts.push(CHAT_REFUSED_DIRECTIVE);
            // #1123 A2, R2.4: chat owed to Claude when a local period began,
            // handed after it, is marked old — the set, never time, decides.
            if (chat.owedAtSwitch.length > 0) {
              parts.push(
                owedAtSwitchSentence(
                  chat.owedAtSwitch,
                  chatMessages.map((m) => String(m.id)),
                ),
              );
            }
          }
          let actions = parts.length > 0 ? parts.join(". ") + "." : "No new actions.";
          // #2187: items from a background document are exactly the ones a
          // follow-up call without `documentId` would aim at the WRONG document —
          // a range-keyed write lands in the active one at another document's
          // offsets. Named by file so no tandem_listDocuments round trip is needed.
          const elsewhere = new Set(
            [...userActions, ...userResponses, ...userReplies]
              .map((item) => item.documentId)
              .filter((id) => id !== activityDocumentId),
          );
          // Ownership (the change-notice PR): what this record's queue holds
          // now, and what it holds. Read only where the response carries the
          // `ownership` field, so a queue is never drained into a response
          // without it.
          const ownershipActive = ownershipField && scope.scoped;
          const pendingChanges = ownershipActive ? scope.changes() : [];
          const provisionalHolding = ownershipActive ? scope.holding() : [];
          // The documents the summary's loss sentence may name (R8.4): a
          // take or a close as the last loss, and not held now. A closed one
          // keeps the name its close notice stored, only when that close is
          // its last loss. The claims below can only shrink this set.
          const lossCandidates = new Map<string, string | undefined>();
          for (const [id, notice] of lastLosses(pendingChanges)) {
            if (isNamedLoss(notice.cause) && !provisionalHolding.includes(id)) {
              lossCandidates.set(id, notice.closedName);
            }
          }
          const closedNames = new Map<string, string>();
          for (const [id, name] of lossCandidates)
            if (name !== undefined) closedNames.set(id, name);
          // One labelling over every document the summary names, so two files that
          // share a basename are told apart across its sentences.
          const labels = documentLabels(
            [
              ...elsewhere,
              ...docs.dropped.keys(),
              ...docs.excluded,
              ...(ownershipActive ? lossCandidates.keys() : []),
            ],
            activityDocumentId,
            ownershipActive ? closedNames : undefined,
          );
          if (elsewhere.size > 0) {
            const names = [...elsewhere].map((id) => labels.get(id) ?? id);
            actions +=
              ` Some items are from ${activityDocumentId === null ? "open documents (none is active)" : "documents other than the active one"}: ${names.join(", ")}.` +
              " Pass each item's documentId when acting on it.";
          }
          if (docs.unreadable.length > 0) {
            const { unreadable } = docs;
            actions += ` Could not read ${unreadable.length === 1 ? "document" : "documents"} ${unreadable.join(", ")}; ${unreadable.length === 1 ? "its" : "their"} items are missing from this poll (the error is in Tandem's log).`;
          }
          // PR #2225 review: refused records are counted, never described — the
          // record is client-written and its text stays out of the response.
          // They are retried on every poll, and they do not set `hasNew`: there
          // is nothing in this response to act on.
          for (const [id, n] of docs.dropped) {
            actions += ` ${n} ${n === 1 ? "item" : "items"} in ${labels.get(id) ?? id} could not be returned (malformed record; details in Tandem's log).`;
          }
          if (chat.dropped > 0) {
            actions += ` ${chat.dropped} chat ${chat.dropped === 1 ? "message" : "messages"} could not be returned (malformed record; details in Tandem's log).`;
          }
          // The summary never counts anything withheld. That is not a guarantee
          // Claude cannot learn a held item exists: the cursor is plain encoded
          // JSON, and once another reader has been handed an item the Solo hold
          // then withholds, the cursor lists its number (and the document it is
          // in) as held. Only items some reader was already given get a number,
          // so notes and private records never appear there.
          if (decoded && !decoded.recognised) {
            actions +=
              ownershipField && scope.scoped
                ? " The cursor was not recognised (Tandem restarted, or it was altered), so this poll returns everything yours to answer not yet acknowledged."
                : " The cursor was not recognised (Tandem restarted, or it was altered), so this poll returns everything not yet acknowledged.";
          }
          // Leads, so a model reading only the summary knows why the document
          // buckets are empty. Not counted in `hasNew`: it is a state, not an ask.
          // Flag on, a document left out because it is not this caller's is
          // never called "not open": a model told that may open it, and an
          // open takes it from the session answering it (R1.10).
          // A default poll that read some documents and left others out says
          // so too, or a session could report "no new comments" while one
          // waits on a document another session holds (the scope PR, R1.10).
          // The texts carry the refusals' take guard (`ownership-refusal.ts`).
          const activityExcluded =
            activityDocumentId !== null && docs.excluded.includes(activityDocumentId);
          // Those Tandem's Claude took back from this caller (#2358 PR
          // 3b-2b4b): named, because an earlier request no longer counts.
          const takenBack = scope.takenBack(docs.excluded);
          const takenBackNames = takenBack.map((id) => labels.get(id) ?? id);
          // And those the user released from it (#2358 PR 5a), for the same
          // reason: the released refusal asks for a request after the Release.
          const released = scope.released(docs.excluded);
          const releasedNames = released.map((id) => labels.get(id) ?? id);
          if (docs.readAnyDocument && docs.excluded.length > 0) {
            actions += inboxExcludedSomeNote(
              docs.excluded.map((id) => labels.get(id) ?? id),
              activityExcluded,
              takenBackNames,
              releasedNames,
            );
          }
          const summary = docs.readAnyDocument
            ? actions
            : `${
                docs.excluded.length === 0
                  ? noDocumentInboxNote(requestedId)
                  : requestedId !== undefined
                    ? inboxExcludedNamedNote(requestedId, takenBack.length > 0, released.length > 0)
                    : inboxExcludedAllNote(activityExcluded, takenBackNames, releasedNames)
              } ${actions}`;
          const ownership = ownershipActive
            ? {
                // Provisional: replaced once the claims are applied.
                holding: provisionalHolding,
                // Every open document this poll left out: the named one, or
                // on a default poll each excluded one.
                notYours: [...docs.excluded],
                // Provisional too (R5.4): what the queue holds now. Nothing
                // is drained unless the response validates.
                changed: pendingChanges.map(changedEntry),
              }
            : undefined;

          const hasNew =
            userActions.length > 0 ||
            userResponses.length > 0 ||
            userReplies.length > 0 ||
            chatMessages.length > 0;

          const response = {
            summary,
            hasNew,
            mode,
            // #1733: who last wrote the mode key. Diagnostic only — compare its
            // `value` against `mode` above; under a lost concurrent tie they can
            // disagree.
            modeProvenance: readModeProvenance(),
            storeReadOnly: isStoreReadOnly(),
            userActions,
            userResponses,
            userReplies,
            chatMessages,
            activity,
            cursor: nextCursorString,
            ...(ownership ? { ownership } : {}),
          };

          // The backstop. With every client-written value admitted or narrowed
          // above, a failure here is a server-built field — a code bug — so
          // failing the poll and retrying everything next time is the right
          // trade: nothing is committed, nothing stamped, the round stays open.
          const checked = inboxBackstopSchema.safeParse(responseCorruptorForTests(response));
          if (!checked.success) {
            // Flag on: retire what the pass registered (R1.7), chat included
            // (R4.4). Flag off, as on master, nothing.
            if (scope.scoped) {
              undoPass(log);
              chat.undo();
            }
            console.error(
              `[Tandem] tandem_checkInbox built a response that fails its output schema; nothing was marked returned: ${describeIssues(checked.error.issues)}`,
            );
            return mcpError(
              "INTERNAL_ERROR",
              "tandem_checkInbox could not build a valid response, so nothing was marked as returned and the next poll returns the same items (details in Tandem's log).",
            );
          }

          docs.commit();

          // Claims by this poll (the scope PR, design §6.2; the chat owners
          // PR, R4.3): an unowned document the caller may claim that yielded
          // at least one item, after every gate, or whose chat this poll
          // hands (Ruling 3: chat on an open document follows it), becomes
          // the caller's — once, however it was reached. After the response
          // validated and the ledgers committed, in this same synchronous
          // run, and BEFORE the chat is stamped (R4.4): a claim not applied
          // takes back what this poll left on that document, its chat
          // included, so it hides nothing from whoever does answer it.
          const claimed = new Set<string>();
          const chatExcluded = new Set<string>();
          // The documents this poll put items back on at commit (a claim
          // `"refused"` or `"changed"`): their delivery rounds stay open
          // (#2358, the delivery-rounds PR, R2.1).
          const putBack = new Set<string>();
          if (scope.scoped) {
            const chatOn = new Map<string, string[]>();
            for (const [key, { scope: chatScope, documentId: on }] of chat.scopes) {
              if (chatScope !== "claim" || on === undefined) continue;
              chatOn.set(on, [...(chatOn.get(on) ?? []), key]);
            }
            for (const id of new Set([...docs.yielded, ...chatOn.keys()])) {
              if (scope.scopeOf(id) !== "may-claim") continue;
              const before =
                log.counterBefore.get(id) ??
                (docs.yielded.has(id) ? deliveryRegistry.counter : chatCounterBefore);
              const outcome = scope.claim(id, before, getOpenDocs().has(id));
              if (outcome === "held") claimed.add(id);
              else {
                putBack.add(id);
                // The document is not the caller's: its chat goes back as it
                // was (unregistered, unstamped), for whoever answers it.
                for (const key of chatOn.get(id) ?? []) chatExcluded.add(key);
              }
              if (outcome === "refused") undoPassOn(log, id);
              else {
                // The change ran but left the document with someone else (a
                // re-entrant lapse): its handover already re-owed the items, so
                // only this poll's own entries go, and of the cursor-less
                // ledger only the keys this poll wrote that the handover kept
                // (notice keys): the caller never held the document, so its
                // notices are owed to the next holder (R1.6).
                if (outcome === "changed") undoPassOn(log, id, { ownKeysOnly: true });
                // Once a claim's change ran (held or not), a later throw must
                // not put the ledger back either: a handover inside it (a claim
                // over a stale entry) deleted keys on purpose, to re-owe them.
                // The chat commit and its owners now run after this loop, so
                // a throw there must find these gone (review round 1, item 2).
                log.legacyWrites.delete(id);
                log.ackedExisting.delete(id);
              }
            }
          }
          // Set before the commit runs, so a throw inside it is undone too.
          if (scope.scoped) {
            chatCommitted = {
              handed: [...chat.scopes.keys()].filter((key) => !chatExcluded.has(key)),
              out: { owners: [], handed: [] },
            };
          }
          chat.commit(scope.scoped ? chatExcluded : undefined);
          if (chatCommitted) {
            // The chat's owners (R3.3): a message claimable per message that
            // this poll handed becomes the caller's; every message it returned
            // and kept is remembered as handed to it (Ruling 4's arm).
            const taken = chatCommitted.handed.filter(
              (key) => chat?.scopes.get(key)?.scope === "take",
            );
            scope.commitChat(taken, chatCommitted.handed, chatCommitted.out);
          }
          if (ownership) {
            // The drain point (the change-notice PR, R3.2, R4.1): the queue
            // and `holding` read together, once every claim is applied (a
            // claim can arm a grace that lapses other records, or this one),
            // with no ownership change between them. Same types as the
            // values validated above; not validated again, since a failure
            // now, with the ledgers and claims applied, would lose items. A
            // throw from here on gives the drained notices back (the catch).
            drained = scope.drainChanges();
            ownership.holding = scope.holding();
            ownership.changed = drained.notices.map(changedEntry);
            // One sentence of facts, appended after everything the summary
            // already says (R8): each document lost to a take or a close as
            // its last loss and not held now, named from the one labelling.
            const named: Array<{ name: string; cause: NamedLoss }> = [];
            for (const [id, notice] of lastLosses(drained.notices)) {
              if (isNamedLoss(notice.cause) && !ownership.holding.includes(id)) {
                named.push({ name: labels.get(id) ?? id, cause: notice.cause });
              }
            }
            if (named.length > 0) response.summary += inboxLostNote(named);
          }
          // The notice rule (R1.3a), after every other commit step, so a
          // throw anywhere above ends nothing. Only the delivery round's close
          // follows it (the delivery-rounds PR, R2.4), and that close is map
          // operations that do not throw; the test suites that make it throw
          // (`roundThrows`) therefore model a throw after the notice step,
          // whose ended notices the catch does not restore. A settled mark
          // ends where this committed poll read the document as its holder
          // and saw the notice's record change. A poll that only may claim
          // and did not, or one that did not commit, observed nothing. Empty
          // while ownership is off.
          noticeFaultForTests?.();
          for (const [id, ended] of docs.noticeEnds) {
            if (scope.scopeOf(id) === "holds" || claimed.has(id)) endObservedNotices(ended);
          }

          // The join closes only now, the last thing before the return, once
          // what was returned is committed — a claim about the USER's message,
          // kept apart from the poll stamp above — so a throw anywhere above
          // closes nothing (#2358, the delivery-rounds PR, R2.4).
          //
          // Ownership off (the one global round): it stays OPEN while a
          // document the round is waiting on could not be read at all; that
          // held round is re-timed to its oldest item still undelivered
          // (`resolveDeliveryRound`). A record `admit` refused does NOT hold
          // it: the summary just told Claude about it, and holding would leave
          // a permanently malformed record pinning the round at
          // `awaiting-poll` for the life of the process (PR #2225 review). That
          // round is process-wide, so a poll naming a different document still
          // closes one whose forward was elsewhere — `polled` was never proof
          // that that annotation was delivered.
          //
          // Ownership on, rounds are keyed (design §6.7): this poll closes the
          // round of each document it read and put nothing back on, the round
          // of each message it handed (outside `chatExcluded`) or found
          // refused, and the key-less round; never a round another session's
          // document or message is waiting on. The module decides which mode
          // applies; this handler reads no flag.
          resolveDeliveryRound(
            Date.now(),
            { documents: new Set(docs.unreadable), items: new Set() },
            {
              documents: new Set([...docs.read].filter((id) => !putBack.has(id))),
              messages: new Set([...(chatCommitted?.handed ?? []), ...chat.droppedKeys]),
            },
          );

          return mcpStructured(response);
        } catch (err) {
          // First, so a throw in the undo cannot lose what was drained;
          // `giveBack` never throws, so it cannot skip the undo either.
          if (drained) scope.giveBack(drained);
          if (scope.scoped) {
            undoPass(log);
            if (chatCommitted) {
              // A throw after (or inside) the chat commit (R4.4): the response
              // is lost, so the owners this poll set and its "handed" memory
              // go, and exactly what its commit and pass did is taken back:
              // the entries they created retired, the acknowledgements and
              // stamps they wrote removed. Nothing earlier polls did is touched.
              scope.dropChatOwners(chatCommitted.out);
              chat?.revert();
            } else chat?.undo();
          }
          throw err;
        }
      }),
    ),
  );
  server.tool(
    "tandem_reply",
    `Send a chat message to the user in the Tandem sidebar. For a chat message you received (from tandem_checkInbox or a channel event): ${CHAT_ACK_RULE}`,
    {
      text: z.string().describe("Your message to the user"),
      replyTo: z
        .string()
        .optional()
        .describe(
          "The `id` of the user message you are answering (a channel event's message_id). " +
            "If several arrived together, use the latest one's id.",
        ),
      inProgress: z
        .boolean()
        .optional()
        .describe(
          "true when this reply acknowledges work you are about to do; the editor shows the " +
            "user it is in progress until you send the result without it.",
        ),
      documentId: z
        .string()
        .optional()
        .describe(
          ownershipField
            ? "Document context for this reply. Omit it when replying to a message (`replyTo`): the reply takes that message's document, and a different one is refused. A post without it takes the active document only if you hold it"
            : "Document context for this reply (defaults to active document)",
        ),
    },
    withErrorBoundary("tandem_reply", async ({ text, replyTo, inProgress, documentId }, caller) => {
      // Ownership (the chat owners PR, R5; the posts PR, R1; ownership design
      // §7.3): who may answer a message, or post, is decided first, writing
      // nothing, OUTSIDE the typing presence, so a refused reply or post
      // leaves no trace (R5.5, R1.5): no row, no notify, no greeting tag, no
      // claim, no presence. While ownership is off the gate answers `legacy`
      // and master's path below runs unchanged.
      // The caller is passed along unread.
      const gate = inboxOwnership.replyGate(
        caller,
        { replyTo, inProgress, documentId },
        // Read only with ownership on, for a post (the posts PR, R1.2, R1.3).
        {
          isOpen: (id) => getOpenDocs().has(id),
          activeDocumentId: () => getCurrentDoc(undefined)?.id ?? undefined,
        },
      );
      if (gate.kind === "refused") {
        // The arguments are answered before the licence (R5.2 step 1); an
        // ownership refusal after it, so an unlicensed Tandem says so. The
        // licence is read here, not written on: the append below stays its
        // one admission point for chat (Critical Rule 9).
        const licence = gate.stage === "ownership" ? aiRefusal() : null;
        if (licence) return mcpError(licence.error, licence.message, { kind: licence.kind });
        return mcpError(gate.code, gate.message, gate.details);
      }
      // #651 presence: tandem_reply is a chat send — no annotationId — so the
      // marker is the generic "Claude is working" status-bar indicator.
      // `withTypingPresence` runs this callback before its first `await`, so
      // nothing interleaves between the gate above and the writes below
      // (R5.1; pinned in tests/server/ownership-chat.test.ts).
      // The greeting's transport fact (#2358 PR 3b-2c): with ownership on,
      // whether the caller is on the transport bound to the current spawn,
      // which decides the greeting instead of the session id. Off, absent, so
      // the classifier is asked master's query. Pure, so read here.
      const bound = inboxOwnership.greetingTransportBound(caller);
      const boundFact = bound !== undefined ? { bound } : {};
      return withTypingPresence({ tool: "tandem_reply", documentId, caller }, async () => {
        // An accepted reply to a message is stamped with that message's
        // document, or none (R5.3); an accepted post with what its gate
        // decided (the posts PR, R1.2, R1.3); flag off, master's
        // active-document stamp.
        const current = gate.kind === "accepted" ? undefined : getCurrentDoc(documentId);
        const docId =
          gate.kind === "accepted" ? gate.documentId : (documentId ?? current?.id ?? undefined);
        // Asked BEFORE the append, in the same synchronous stretch as the
        // notify below, which is what ends the greeting turn's "pending" — so
        // at most one reply is ever tagged (#2227). The id is the caller's, as
        // `withErrorBoundary` resolved it at entry (#2358): no handler reads
        // the request context itself.
        const sessionId = caller.claudeSessionId;
        const greeting = isGreetingReply({ sessionId, replyTo, inProgress, ...boundFact });
        const clientAttribution = classifyClientName(caller.clientName);
        const appended = appendClaudeChatMessage(text, {
          documentId: docId,
          replyTo,
          inProgress,
          greeting,
          ...(clientAttribution ? { clientAttribution } : {}),
        });
        // Unreachable while the `/mcp` handshake refuses first; kept as defence.
        if (!appended.ok) {
          return mcpError(appended.refusal.error, appended.refusal.message, {
            kind: appended.refusal.kind,
          });
        }
        // The message's delivery round closes once the reply's row is
        // appended (#2358, the delivery-rounds PR, R2.2): an acknowledgement
        // or a final reply, before `gate.apply`, so nothing that step does
        // can leave it open. A refused reply returned above. Nothing while
        // rounds are not keyed (ownership off).
        if (replyTo !== undefined) closeMessageDeliveryRound(replyTo);
        // The reply's claim and per-message owner (R5.2), once the append
        // landed, with no `await` since the gate: a reply the licence refused
        // above claims nothing and sets no owner.
        if (gate.kind === "accepted") gate.apply(appended.id);
        notifyTandemReply(sessionId, bound);
        const unmatched = replyTo !== undefined && !markUserChatRead(replyTo);
        return mcpSuccess({
          sent: true,
          messageId: appended.id,
          ...(unmatched ? { warning: REPLY_TO_UNMATCHED_WARNING } : {}),
        });
      });
    }),
  );
}
