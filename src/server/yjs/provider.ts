import { Hocuspocus } from "@hocuspocus/server";
import * as Y from "yjs";
import { CTRL_ROOM, TAURI_HOSTNAME, TAURI_LINUX_ORIGIN } from "../../shared/constants.js";
import * as syncLimits from "../../shared/sync-limits.js";
import { sanitizeForLog } from "../log-sanitize.js";
import type { HocuspocusLifecycle } from "./lifecycle.js";
import { type SyncContext, type SyncSocket, startSyncSocket } from "./sync-socket.js";

let hocuspocusInstance: Hocuspocus<SyncContext> | null = null;
const documents = new Map<string, Y.Doc>();

/**
 * The installed lifecycle (ADR-033). Replaces four independent free setters —
 * `setShouldKeepDocument`, `setDocLifecycleCallbacks` and
 * `setGenerationTokenSource` — with one named seam, so "is the lifecycle
 * installed?" is a single observable fact rather than four.
 *
 * Still injected rather than imported: the registry, the event queue and the
 * document-service all import THIS module, so reaching back for any of them
 * would close a cycle. `provider.ts` must never import a default
 * implementation as a fallback — that is the cycle, just spelled differently.
 *
 * Installed by `bootstrap/hocuspocus-lifecycle.ts` from `index.ts`, before
 * every `startHocuspocus` call. `tests/server/index.startup-ordering.test.ts`
 * is what holds that order.
 */
let lifecycle: HocuspocusLifecycle | null = null;

export function installHocuspocusLifecycle(installed: HocuspocusLifecycle): void {
  lifecycle = installed;
}

/** Drop the installed lifecycle. Tests only — production installs exactly once. */
export function resetHocuspocusLifecycleForTesting(): void {
  lifecycle = null;
}

/**
 * Get a document by room name. Returns undefined if it doesn't exist.
 */
export function getDocument(name: string): Y.Doc | undefined {
  return documents.get(name);
}

/**
 * Get or create a Y.Doc for the given room name.
 * If Hocuspocus has already created a doc for this room (browser connected first),
 * returns that doc. Otherwise creates a new one that will be merged into the
 * Hocuspocus doc when a browser connects.
 */
export function getOrCreateDocument(name: string): Y.Doc {
  let doc = documents.get(name);
  if (!doc) {
    doc = new Y.Doc();
    documents.set(name, doc);
  }
  return doc;
}

/**
 * Remove a document from the map. Called by afterUnloadDocument when
 * Hocuspocus destroys a room's doc after all clients disconnect.
 */
export function removeDocument(name: string): boolean {
  return documents.delete(name);
}

/**
 * Drop a document that was never admitted from the map, unless a Hocuspocus
 * room holds it (#1982). Returns whether it was dropped.
 *
 * A room-held entry must stay: deleting it would let the next
 * `getOrCreateDocument` mint a second Y.Doc that the loaded room never merges
 * (`onLoadDocument` does not run again). The caller empties such a document
 * instead; as it is not in `openDocs`, `shouldKeepDocument` answers false and
 * `afterUnloadDocument` removes it once the last client leaves.
 *
 * Both maps are asked: Hocuspocus 4 lists a room in `documents` only once
 * `onLoadDocument` has finished, and that hook is where our map takes the
 * room's document. `loadingDocuments` covers the time before.
 */
export function releaseUnservedDocument(name: string): boolean {
  if (name === CTRL_ROOM) return false;
  if (hocuspocusInstance?.documents.has(name) || hocuspocusInstance?.loadingDocuments.has(name)) {
    return false;
  }
  const doc = documents.get(name);
  if (!doc) return false;
  documents.delete(name);
  doc.destroy();
  return true;
}

/**
 * Reject WebSocket upgrades whose Origin is not 127.0.0.1 / tauri.localhost /
 * the Linux `tauri://localhost`. Narrowed in #477 PR 2: bare `localhost` is no
 * longer accepted. Mirrors the CORS allowlist in mcp/origin-checks.ts (`isHostAllowed`
 * additionally admits a `[::1]` Host, which is not an Origin this accepts). Exported for
 * direct unit coverage — the early exact-match return (before `new URL()`) is
 * the load-bearing correctness detail and must stay pinned.
 */
export function assertAllowedOrigin(origin: string | undefined): void {
  if (!origin) {
    console.error("[Hocuspocus] Rejected connection: missing Origin header");
    throw new Error("Connection rejected: missing origin header");
  }
  // Linux Tauri WebView uses the custom `tauri://` scheme (unforgeable by remote
  // content). Exact-match it before the URL parse — `new URL("tauri://localhost")`
  // yields hostname "localhost", which the 127.0.0.1/tauri.localhost check below
  // would reject. Windows' http://tauri.localhost is handled by that check.
  if (origin === TAURI_LINUX_ORIGIN) return;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    // e.g. the literal "null" Origin from sandboxed/opaque contexts. Hocuspocus
    // catches a bare URL TypeError too (still fail-closed), but without this
    // log the rejection would be the only origin-deny path with no trace.
    console.error(
      "[Hocuspocus] Rejected connection: unparseable origin: %s",
      sanitizeForLog(origin),
    );
    throw new Error("Connection rejected: invalid origin");
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== TAURI_HOSTNAME) {
    console.error(`[Hocuspocus] Rejected connection from origin: ${sanitizeForLog(origin)}`);
    throw new Error("Connection rejected: invalid origin");
  }
}

/**
 * Render a rejected generation token for the operator's log (#1822 item 1 class).
 *
 * `token` is whatever the peer put in the Yjs Auth message, and `onAuthenticate`
 * runs before anything has accepted that peer — so this is an UNAUTHENTICATED
 * string reaching `console.error`, which Critical Rule 3 redirects to stderr,
 * i.e. the operator's terminal. Eight raw characters are enough for a complete
 * OSC-0 title sequence (`ESC ]0;x BEL` is six), so the old
 * `token.slice(0, 8)` was a full escape channel despite the truncation.
 *
 * Sanitize BEFORE slicing, not after: slicing first can cut a multi-character
 * escape in half and leave the introducer, and it also spends the eight-
 * character budget on bytes that are about to be stripped.
 *
 * Extracted and exported so the log hygiene is unit-testable — provoking it in
 * place needs a real Hocuspocus socket carrying a hand-encoded Auth message.
 */
export function describeRejectedToken(token: string | undefined): string {
  if (!token) return "missing";
  return `"${sanitizeForLog(token).slice(0, 8)}…"`;
}

/**
 * Largest inbound WebSocket frame Hocuspocus will accept (#1822 item 2).
 *
 * Without it `ws` keeps its 100 MiB default, and a peer that never authenticates
 * can make the process buffer that much: a measured 90 MiB frame moved RSS from
 * 179 MB to 331 MB before any hook ran. `events/wake-socket.ts` already caps its
 * own upgrade at 1024 bytes for exactly this reason; this is the same control on
 * the collaboration socket.
 *
 * **Rejection happens at the frame header**, on the declared `_payloadLength`,
 * which is structurally before `onAuthenticate` — so an
 * unauthenticated peer is refused without the bytes ever being read. ws answers
 * close code 1009.
 *
 * Derivation: `MAX_FILE_SIZE * 4` (#1982; it was `MAX_FILE_SIZE + 16 MiB`, 66 MiB,
 * when the file limit was 50 MiB). The cap bounds INBOUND frames only —
 * server→client is unbounded — and the repo has no client-side Yjs persistence
 * (no `y-indexeddb` anywhere in `src/` or `package.json`), so a browser's
 * first-connect `syncStep2` is empty and every later frame carries only what
 * that client typed or pasted. Ordinary editing frames are bytes, not megabytes.
 *
 * **The frame that can reach the cap is a whole-document re-send.** After the
 * server drops a room (`afterUnloadDocument`) a reconnecting client's
 * `syncStep2` is the diff against the server's now-empty state vector, which is
 * everything: about `Y.encodeStateAsUpdate(doc)` of the client's copy, the same
 * structs and the same V1 encoding, plus under 100 bytes of Hocuspocus framing
 * and whatever the client created itself (unsynced edits, y-prosemirror schema
 * fix-ups on first bind). Against a server that still holds the document the
 * diff is small. ws answers an over-cap frame with close 1009,
 * `HocuspocusProvider` reconnects and re-sends the identical frame, and sync
 * wedges silently — which is why `logOversizedFrame` below names this constant.
 *
 * **Measured: a size limit alone cannot keep a document under the cap.** A
 * whole-document update's size per byte of file is driven by BLOCK COUNT, not
 * text volume. 20-character paragraphs, the densest shape #1982 first measured,
 * encode at 3.09x (2 MB of text) rising to 3.23x at 16 MiB as the varints
 * lengthen: 16 MiB → 54,237,681 bytes (51.7 MiB), which fits. Through the real
 * adapters, short-block files encode far denser per byte on disk: `.txt` empty
 * lines ~30x, one-character `.txt` lines ~21x, repeated two-column `.md` tables
 * ~24x, one-character `.md` list items ~15x. A 16 MiB file of those shapes holds
 * 240–490 MiB of state, over every cap at or below ws's default; covering 30x
 * by size alone would need a ~2 MiB file limit. So the size limit is set for
 * the ordinary shapes, and `MAX_DOCUMENT_STATE_BYTES` below is what refuses the
 * rest, by measuring the state itself.
 *
 * **Still a bound on the frame, not a guarantee about documents.** The state
 * is checked when a document is admitted (every open path), when its content
 * is replaced (every reload path), and before a large edit: a paste
 * (`client/editor/extensions/size-guard.ts`) or an MCP write
 * (`mcp/content-room.ts`) that would pass the limit is refused (#2618). Typing,
 * undo, comments and replies never are, so a document can still outgrow this
 * cap by them; the editor warns at `WARN_DOCUMENT_STATE_BYTES` and at the limit.
 *
 * Raising the cap above ws's default was considered and declined: at that point
 * it bounds nothing the default did not already bound, and the DoS this exists
 * to close (a measured 90 MiB frame from an UNAUTHENTICATED peer moved RSS
 * 179 MB → 331 MB) comes straight back.
 *
 * This closes the PER-FRAME bound only. N connections each just under the cap
 * remain unbounded — a connection ceiling was considered and declined.
 */
export const MAX_SYNC_PAYLOAD_BYTES = syncLimits.MAX_SYNC_PAYLOAD_BYTES; // 64 MiB

/**
 * Largest whole-document state admitted at open or by a reload (#1982): the
 * frame cap less 1/16 of it (60 MiB of 64). The headroom is for what lands
 * after the check — sync framing (under 100 B), `writeDocMeta` and the saved
 * baseline (under 1 KiB), durable annotations merged by `wireAnnotationStore`
 * (~0.5–1 KB a record, so several thousand), tutorial seeds, and a client's own
 * edits and schema fix-ups. A ratio rather than a fixed number so a test can
 * scale every limit by mocking `MAX_FILE_SIZE`. Enforced in
 * `documents/sync-state-cap.ts`.
 */
export const MAX_DOCUMENT_STATE_BYTES = syncLimits.MAX_DOCUMENT_STATE_BYTES; // 60 MiB

/**
 * Turn a cap rejection into one named log line (#1822 item 2, review round 1).
 *
 * `ws` answers an over-cap frame with close 1009 and `HocuspocusProvider`
 * reconnects and re-sends the identical frame, so without this the only symptom
 * of an over-cap frame (see `MAX_SYNC_PAYLOAD_BYTES`) is a document that
 * silently stops syncing.
 *
 * Discriminates on `err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"`, the code
 * `ws`'s receiver sets alongside status 1009. Every other socket error stays
 * silent here — an aborted connection is normal and this is not a general ws
 * error log.
 *
 * Exported for direct unit coverage: the wiring runs inside `sync-socket.ts`,
 * and a spec that had to provoke a real cap-sized frame to see the line would be
 * a memory test rather than a behaviour one.
 */
export function logOversizedFrame(err: unknown): void {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (code !== "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") return;
  console.error(
    `[Hocuspocus] Rejected an inbound frame over MAX_SYNC_PAYLOAD_BYTES ` +
      `(${MAX_SYNC_PAYLOAD_BYTES} bytes) — ws closed the socket with 1009. ` +
      `The client will reconnect and re-send the same frame, so sync for that ` +
      `document will not converge until the frame gets smaller.`,
  );
}

/**
 * Forget a room's document once Hocuspocus has let go of it, unless the server
 * still tracks it. A kept entry is a destroyed `Document`, which still holds
 * its content; it is the only complete copy until the next client loads it, so
 * dropping it would let the next save write an empty document.
 */
function retireRoomDocument(documentName: string): void {
  if (lifecycle?.shouldKeepDocument(documentName)) {
    console.error(`[Hocuspocus] Kept document in map (MCP still tracking): ${documentName}`);
    return;
  }
  if (documents.has(documentName)) {
    try {
      lifecycle?.onDocUnloaded(documentName);
    } catch (err) {
      // Nothing awaits the unload hook, so a throw would be an unhandled
      // rejection; and the entry has to go either way.
      console.error(`[Hocuspocus] Unload callback failed for ${documentName}:`, err);
    }
    documents.delete(documentName);
    console.error(`[Hocuspocus] Unloaded document from map: ${documentName}`);
  }
}

/** Make the Hocuspocus-provided doc the room's document, with what ours held. */
function adoptRoomDocument(documentName: string, document: Y.Doc): void {
  // If MCP tools have already created and populated a doc for this room,
  // merge its state into the Hocuspocus-provided doc, then swap the map entry
  const existing = documents.get(documentName);
  const replaced = existing !== document ? existing : undefined;
  if (replaced) {
    Y.applyUpdate(document, Y.encodeStateAsUpdate(replaced));
    replaced.destroy();
    console.error(`[Hocuspocus] Merged pre-existing content into document: ${documentName}`);
  }

  // The Hocuspocus-provided doc is now the authoritative instance
  documents.set(documentName, document);

  // Notify event queue to reattach observers to the new doc instance
  if (lifecycle) {
    lifecycle.onDocSwapped(documentName, document, replaced);
  } else {
    console.error(
      `[Tandem] WARN: onDocSwapped callback not registered during doc load for ${documentName}. ` +
        `Server-side observers will NOT be attached. Call installHocuspocusLifecycle() before starting Hocuspocus.`,
    );
  }
}

/** The running collaboration server. */
export interface HocuspocusServer extends SyncSocket {
  readonly hocuspocus: Hocuspocus<SyncContext>;
}

/**
 * Start the collaboration server on loopback. Rejects when the bind fails.
 *
 * The hooks must not await I/O. A load and an unload each finish within one
 * run of the microtask queue, which is what stops a client from attaching to
 * a document that is being unloaded.
 *
 * Room names are safe to log here: `roomOfFrame` admits no other characters.
 */
export async function startHocuspocus(port: number): Promise<HocuspocusServer> {
  const hocuspocus = new Hocuspocus<SyncContext>({
    quiet: true, // stdout is the MCP wire — suppress the startup banner
    // Send each update as it happens, as 2.x did. Batched, the acknowledgement
    // of a client's write can overtake the server write that answers it.
    flushDelay: false,
    // A refused socket is closed after this, and the client's recovery relies
    // on that close (`onGenerationUnchanged` in `yjsSync.svelte.ts`).
    authenticationTimeout: 15_000,

    // Generation gate. Defining this hook makes every room require a token:
    // sync messages are queued until the Auth message is validated, and a throw
    // here sends PermissionDenied and discards the queue.
    // Clients present the generation id from GET /api/info as their token,
    // pinned at provider construction; a tab that survived a server restart
    // presents the previous run's id and is rejected before its stale Y.Doc
    // state can CRDT-merge into (and corrupt) the freshly-loaded document.
    // CTRL_ROOM is deliberately NOT exempt: a stale ctrl client merging back
    // can clobber the broadcast openDocuments list itself (and in the old
    // design could clobber a map-broadcast generation id — which is why the
    // id now lives in module state and travels over HTTP only).
    async onAuthenticate({ token, documentName, requestHeaders, context }) {
      try {
        // Checked at the handshake already (`sync-socket.ts`); repeated here so
        // no other way of attaching a socket can skip it.
        assertAllowedOrigin(requestHeaders.get("origin") ?? undefined);
        const expected = lifecycle?.expectedGenerationToken() ?? null;
        if (expected === null || token !== expected) {
          console.error(
            `[Hocuspocus] Rejected stale-generation connection to ${documentName} ` +
              `(client token ${describeRejectedToken(token)})`,
          );
          throw new Error("Connection rejected: stale server generation");
        }
      } catch (err) {
        // Hocuspocus 4 would accept a second Auth on this socket, and with it
        // whatever the peer sent since the refusal. Stop reading instead.
        context.peer.refused = true;
        throw err;
      }
      console.error(`[Hocuspocus] Client connected to: ${documentName}`);

      // No licence check here (#1521): a keyless install is a fully editable
      // editor with no AI, so browser connections are never clamped read-only.
      // The licence refuses the AI where it gets in — `/mcp`, chat writes,
      // push/wake, the launcher, the local model — via `license/ai-refusal.ts`.
    },

    async onDisconnect({ documentName }) {
      console.error(`[Hocuspocus] Client disconnected from: ${documentName}`);
    },

    async onLoadDocument({ document, documentName, context }) {
      console.error(`[Hocuspocus] Loading document: ${documentName}`);
      try {
        adoptRoomDocument(documentName, document);
      } catch (err) {
        // Hocuspocus 4 destroys the document and runs no unload hook, so the
        // decision `afterUnloadDocument` would have made is made here. The
        // socket has no document to serve; closed, its client tries again.
        retireRoomDocument(documentName);
        context.peer.close();
        throw err;
      }
    },

    async afterUnloadDocument({ documentName }) {
      retireRoomDocument(documentName);
    },
  });

  const socket = await startSyncSocket({
    hocuspocus,
    port,
    maxPayload: MAX_SYNC_PAYLOAD_BYTES,
    assertOrigin: assertAllowedOrigin,
    onSocketError: logOversizedFrame,
  });
  hocuspocusInstance = hocuspocus;
  return { ...socket, hocuspocus };
}
