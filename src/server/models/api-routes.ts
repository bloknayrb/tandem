/**
 * HTTP API routes for the Models registry (#659 secrets; #1123 M1a registry).
 *
 * Routes:
 *   GET    /api/models                — load the registry (+ a content-hash
 *                                       ETag). Loopback-full / LAN-scrubbed;
 *                                       once local models are on, Tandem's
 *                                       own window only (#1123 item 31).
 *                                       The client store's load source (M2).
 *   POST   /api/models                — replace the whole server-side registry
 *                                       file (`models.json`). The client's
 *                                       localStorage→server reconcile and CRUD
 *                                       write-through (M2) target this.
 *   POST   /api/models/secrets/:ref   — save a local model's API key under
 *                                       `ref` (`model-keys.ts`, #2778). Body
 *                                       `{ secret, endpoint }`; the key is
 *                                       sent to that endpoint's origin only.
 *   DELETE /api/models/secrets/:ref   — remove a saved key, and any cloud key
 *                                       an earlier version left in the OS
 *                                       keychain (`tandem-models`).
 *
 *   GET    /api/models/local-settings — whether local models may comment and
 *                                       suggest (#1123). Loopback, and
 *                                       Tandem's own window only.
 *   POST   /api/models/local-settings — switch that setting. Body
 *                                       `{ editing: boolean }`.
 *
 *   GET    /api/models/chat-answerer  — who answers chat, and whether a
 *                                       local model would answer now (#1123).
 *                                       Loopback, and Tandem's own window only.
 *   POST   /api/models/chat-answerer  — switch who answers chat. Body
 *                                       `{ answerer: "claude" | "local" }`.
 *
 * **Secrets never travel back to the client.** There is intentionally no
 * `GET .../secrets/:ref` route — only server-side code reads the plaintext, to
 * call the model's server. Only the opaque `apiKeyRef` is persisted; the
 * registry file itself holds no plaintext (the schema is `.strict()`).
 *
 * **Every write here is accepted only from Tandem's own window** (#2404, and
 * the secrets routes since #2778): they test the browser-set `Origin` against
 * Tandem's own page origins exactly (`own-window.ts`), not against the shared
 * allowlist, which admits any `127.0.0.1` port. The decision is made before
 * the body is read by the pre-parse router (`api-body-preparse.ts`) — that
 * router is the ONLY thing that guarantees no body is parsed first; a
 * registration made without it (a test's bare app) parses, then refuses. The
 * handler makes the same decision again: it is what learns how the write got
 * in, and what stands if the router is ever absent.
 * `DELETE` has no body and is not in that router, so its handler's test is the
 * only one.
 *
 * Then loopback-for-mutation, and (registry route) a `.strict()` safeParse
 * defense-in-depth. `POST` (not `PUT`): `Access-Control-Allow-Methods`
 * omits PUT, so a PUT preflight from the cross-origin `tauri.localhost` client
 * would be rejected. The keychain is scoped to a separate service
 * (`tandem-models`, `KEYCHAIN_SERVICE_MODELS`) so refs can't cross over with
 * inbound MCP-client tokens.
 */

import type { Express, Request, Response } from "express";
import { BYO_MODELS_ENABLED } from "../../shared/constants.js";
import { ERROR_CODE_INVALID_SECRET } from "../../shared/integrations/contract.js";
import {
  API_MODELS,
  API_MODELS_CHAT_ANSWERER,
  API_MODELS_LOCAL_SETTINGS,
  type ChatAnswererPostResponse,
  type ChatAnswererResponse,
  ERROR_CODE_CHAT_ANSWERER_SUPERSEDED,
  ERROR_CODE_CHAT_ANSWERER_WRITE_FAILED,
  ERROR_CODE_INVALID_CHAT_ANSWERER,
  ERROR_CODE_INVALID_LOCAL_MODEL_SETTINGS,
  ERROR_CODE_INVALID_MODELS_FILE,
  ERROR_CODE_LOCAL_MODEL_SETTINGS_WRITE_FAILED,
  ERROR_CODE_MODELS_BUSY,
  ERROR_CODE_MODELS_STALE,
  ERROR_CODE_MODELS_WRITE_FAILED,
  LOCAL_MODEL_STATES,
  type LocalModelSettingsPostResponse,
  type LocalModelSettingsResponse,
  type LocalModelState,
  type ModelsEntry,
  type ModelsFile,
  type ModelsGetResponse,
  type ModelsPostResponse,
} from "../../shared/models/contract.js";
import { isSendableApiKey, LOCAL_API_KEY_MAX_LENGTH } from "../../shared/models/local-api-key.js";
import { endpointOrigin } from "../../shared/models/local-endpoint.js";
import { isLoopback } from "../auth/middleware.js";
import { assertLoopbackForMutation } from "../integrations/api-routes.js";
import type { Keychain } from "../integrations/keychain.js";
import type { Handler } from "../mcp/routes/_shared.js";
import { chatAnswerer, setChatAnswerer } from "./chat-answerer.js";
import { isLocalModelEditingEnabled, setLocalModelEditing } from "./local-model-settings.js";
import { localPeriodSince } from "./local-period.js";
import { LOCAL_RUN_GENERATION } from "./local-run-generation.js";
import { deleteModelKey, saveModelKey } from "./model-keys.js";
import { mayReadOwnWindowSetting, type OwnWindowPolicy, refuseNotOwnWindow } from "./own-window.js";
import {
  getCachedModelsFile,
  getModelsEtag,
  hashModelsFile,
  persistModelsFileIfMatch,
} from "./registry.js";
import { ModelsFileSchema } from "./schema.js";

/** Express route pattern. The client picks `:ref` (opaque base64url, 128 bits of entropy). */
export const API_MODELS_SECRET = "/api/models/secrets/:ref";

export interface ModelsRoutesDeps {
  /** Holds only cloud keys an earlier version saved; never read, only deleted from. */
  keychain: Keychain;
  /**
   * Decides whether a request to one of these writes comes from
   * Tandem's own window (#2404). Required: a registration without it would
   * have to fall back to something, and every fallback is wider.
   */
  ownWindow: OwnWindowPolicy;
  /**
   * Are the local-model settings routes live? Defaults to `BYO_MODELS_ENABLED`
   * (on since 0.32); with the flag false they answer 404 and neither read nor
   * write anything. A test passes `true` to exercise them.
   */
  localModelSettingsEnabled?: boolean;
  /**
   * Would a local model answer a chat now, and if not, why?
   * `localModelResolvesNow` from `local-model/collaborator.ts` — the one
   * sanctioned bridge across the dark audit — handed in by `index.ts` through
   * `startMcpServerHttp`. Absent means `none`. Only the closed
   * {@link LocalModelState} is ever answered (#1123 part B, R1.3): never a
   * name, endpoint, id, path or count.
   */
  localModelResolvesNow?: () => LocalModelState;
}

// Ref / secret bounds. Refs are client-chosen but server-validated against
// `REF_CHAR_CLASS` so a malformed value (path traversal, oversized blob) is
// rejected before reaching the key file or the native keychain backend.
const REF_CHAR_CLASS = /^[A-Za-z0-9_-]+$/;
const REF_MAX_LENGTH = 64;

function isValidRef(ref: unknown): ref is string {
  return (
    typeof ref === "string" &&
    ref.length > 0 &&
    ref.length <= REF_MAX_LENGTH &&
    REF_CHAR_CLASS.test(ref)
  );
}

export function registerModelsRoutes(
  app: Express,
  largeBody: Handler,
  mw: Handler,
  deps: ModelsRoutesDeps,
): void {
  // Route-live: the value the local-settings and chat-answerer routes answer
  // 404 by while dark. It also decides whether `GET /api/models` is own-window
  // only (#1123 item 31, R2.2) — dark, that read is exactly as before.
  const settingsLive = deps.localModelSettingsEnabled ?? BYO_MODELS_ENABLED;
  app.options(API_MODELS, mw);
  app.get(API_MODELS, mw, makeGetModelsHandler(settingsLive, deps.ownWindow));
  app.post(API_MODELS, mw, largeBody, makePostModelsHandler(deps.ownWindow));
  app.options(API_MODELS_SECRET, mw);
  app.post(API_MODELS_SECRET, mw, largeBody, makePostSecretHandler(deps));
  app.delete(API_MODELS_SECRET, mw, makeDeleteSecretHandler(deps));
  // The body is one boolean. In the server it is read by the pre-parse router
  // (100 kB), after that router's own-window test; `largeBody` here is the
  // backstop that keeps this registration in `ROUTE_OWNED_BODY_PARSERS`'s
  // table. The OPTIONS registration is what answers the preflight — the
  // desktop WebView's JSON POST is cross-origin, and the 204 comes from `mw`.
  app.options(API_MODELS_LOCAL_SETTINGS, mw);
  app.get(API_MODELS_LOCAL_SETTINGS, mw, makeGetLocalSettingsHandler(settingsLive, deps.ownWindow));
  app.post(
    API_MODELS_LOCAL_SETTINGS,
    mw,
    largeBody,
    makePostLocalSettingsHandler(settingsLive, deps.ownWindow),
  );
  // Who answers chat (#1123). Same gating as the local settings: dark 404,
  // own-window POST (decided first in the pre-parse router), loopback GET.
  app.options(API_MODELS_CHAT_ANSWERER, mw);
  app.get(
    API_MODELS_CHAT_ANSWERER,
    mw,
    makeGetChatAnswererHandler(settingsLive, deps.ownWindow, deps.localModelResolvesNow),
  );
  app.post(
    API_MODELS_CHAT_ANSWERER,
    mw,
    largeBody,
    makePostChatAnswererHandler(settingsLive, deps.ownWindow),
  );
}

/**
 * `GET /api/models/chat-answerer` (#1123). 404 while dark; loopback only; and
 * readable only from Tandem's own window (`mayReadOwnWindowSetting`): an own
 * or allowance `Origin`, or none with `Sec-Fetch-Site: same-origin`. The
 * shared CORS middleware grants any `127.0.0.1` port, so without this a page
 * on another loopback port could read which way the switch points.
 *
 * The 200 carries the switch, `localModelResolves`, the run id and — since
 * #1123 part B (R1.3) — `localModelState`, the closed enum that tells the
 * editor "nothing is saved or enabled" from "one is saved but cannot be used"
 * (their remedies differ). It is present on every 200, absent only when the
 * check threw, and carries no name, endpoint, id, path or count. `localSince`
 * (#2461) is there only while chat is set to the local model.
 */
function makeGetChatAnswererHandler(
  live: boolean,
  ownWindow: OwnWindowPolicy,
  resolvesNow?: () => LocalModelState,
): Handler {
  return (req: Request, res: Response) => {
    if (!live) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    if (!isLoopback(req.socket.remoteAddress)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Loopback only." });
      return;
    }
    if (!mayReadOwnWindowSetting(ownWindow, req)) {
      refuseNotOwnWindow(res);
      return;
    }
    // The local model's state (#1123 part B, R1.3): a closed enum, present on
    // every 200 whatever the switch says, and absent when the check threw.
    // Anything outside the enum is treated as a throw, so nothing but the
    // enum can reach the wire.
    let state: LocalModelState | undefined;
    try {
      const answered = resolvesNow ? resolvesNow() : "none";
      if (!LOCAL_MODEL_STATES.includes(answered)) throw new TypeError("not a LocalModelState");
      state = answered;
    } catch (err) {
      console.error(
        `[tandem] GET ${API_MODELS_CHAT_ANSWERER}: could not tell whether a local model resolves (${
          err instanceof Error ? err.name : "error"
        }).`,
      );
    }
    const since = localPeriodSince();
    const body: ChatAnswererResponse = {
      answerer: chatAnswerer(),
      localModelResolves: state === "usable",
      ...(state !== undefined ? { localModelState: state } : {}),
      runGeneration: LOCAL_RUN_GENERATION,
      ...(since !== null ? { localSince: since } : {}),
    };
    res.status(200).json(body);
  };
}

/**
 * `POST /api/models/chat-answerer` (#1123) — body `{ answerer: "claude" |
 * "local" }`. Tandem's own window, then loopback, before anything else, as
 * for the local settings POST (#2404): a switch to Claude is refused from
 * elsewhere exactly as one to the local model, because an exemption would
 * mean reading the body before the origin decision. Nothing is coerced.
 *
 * The answer always carries the EFFECTIVE value, including on a failed write:
 * a failed switch to Claude is still Claude for this run of Tandem.
 *
 * Not licence-gated: it starts nothing and reaches no model; the local model
 * itself is refused per chat event in `collaborator.ts`, and switching to
 * Claude must never be refused.
 */
function makePostChatAnswererHandler(live: boolean, ownWindow: OwnWindowPolicy): Handler {
  return async (req: Request, res: Response) => {
    const source = ownWindow.classify(req);
    if (source === null) {
      refuseNotOwnWindow(res);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    if (!live) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    const answerer = (req.body as { answerer?: unknown } | undefined)?.answerer;
    if (answerer !== "claude" && answerer !== "local") {
      res.status(400).json({
        error: "BAD_REQUEST",
        code: ERROR_CODE_INVALID_CHAT_ANSWERER,
        message: 'Body must be { answerer: "claude" | "local" }.',
      });
      return;
    }
    const result = await setChatAnswerer(answerer, source);
    if (result.superseded) {
      // A later request won before this one settled: nothing failed. 409 with
      // the state the server is in now, so the page can show it.
      const body: ChatAnswererPostResponse = {
        answerer: result.answerer,
        persisted: result.persisted,
        code: ERROR_CODE_CHAT_ANSWERER_SUPERSEDED,
      };
      res.status(409).json(body);
      return;
    }
    const body: ChatAnswererPostResponse = result.persisted
      ? { answerer: result.answerer, persisted: true }
      : {
          answerer: result.answerer,
          persisted: false,
          code: ERROR_CODE_CHAT_ANSWERER_WRITE_FAILED,
        };
    res.status(result.persisted ? 200 : 500).json(body);
  };
}

/**
 * `GET /api/models/local-settings` (#1123). 404 while the feature is dark (to
 * every origin). Loopback only: a non-loopback caller is refused outright
 * rather than scrubbed, so the non-loopback bind (dark, ADR-056) would not
 * expose the setting. And readable only from Tandem's own window (#1123 item
 * 31, R2.1), by the switch's read test (`mayReadOwnWindowSetting`): an own or
 * allowance `Origin`, or none with `Sec-Fetch-Site: same-origin`.
 */
function makeGetLocalSettingsHandler(live: boolean, ownWindow: OwnWindowPolicy): Handler {
  return (req: Request, res: Response) => {
    if (!live) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    if (!isLoopback(req.socket.remoteAddress)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Loopback only." });
      return;
    }
    if (!mayReadOwnWindowSetting(ownWindow, req)) {
      refuseNotOwnWindow(res);
      return;
    }
    const body: LocalModelSettingsResponse = { editing: isLocalModelEditingEnabled() };
    res.status(200).json(body);
  };
}

/**
 * `POST /api/models/local-settings` (#1123) — body `{ editing: boolean }`.
 *
 * Tandem's own window, then loopback, before anything else (#2404): the
 * `Origin` must be exactly one of Tandem's own page origins, so a page on
 * another loopback port is refused whatever it sends, and Off is refused from
 * there exactly as On is — an exemption for Off would mean reading the body
 * before the origin decision. A `text/plain` simple request from Tandem's own
 * page carries no parsed body and is answered 400. The body must hold the
 * boolean itself; nothing is coerced. The server never trusts a client's word
 * per request for what the local model may do: this route is the only writer,
 * and the collaborator reads the result server-side.
 *
 * The answer always carries the EFFECTIVE value, including on a failed write,
 * so the page can show what the server is really doing: a failed Off is still
 * off for this run of Tandem (`editing: false, persisted: false`).
 *
 * Not licence-gated: it starts nothing and reaches no model. The local model
 * itself is refused per chat event in `collaborator.ts`.
 */
function makePostLocalSettingsHandler(live: boolean, ownWindow: OwnWindowPolicy): Handler {
  return async (req: Request, res: Response) => {
    const source = ownWindow.classify(req);
    if (source === null) {
      refuseNotOwnWindow(res);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    if (!live) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    const editing = (req.body as { editing?: unknown } | undefined)?.editing;
    if (typeof editing !== "boolean") {
      res.status(400).json({
        error: "BAD_REQUEST",
        code: ERROR_CODE_INVALID_LOCAL_MODEL_SETTINGS,
        message: "Body must be { editing: <boolean> }.",
      });
      return;
    }
    const result = await setLocalModelEditing(editing, source);
    const body: LocalModelSettingsPostResponse = result.persisted
      ? result
      : { ...result, code: ERROR_CODE_LOCAL_MODEL_SETTINGS_WRITE_FAILED };
    res.status(result.persisted ? 200 : 500).json(body);
  };
}

/**
 * Fields disclosed to a NON-loopback (LAN) `GET /api/models` caller. An
 * **allowlist**, not a denylist (security review): `endpoint` (reveals which
 * inference servers/ports run on the host) and `apiKeyRef` never cross to LAN,
 * and any field added later (an M3 authorship field, a `params` proxy URL) is
 * non-disclosed by default until explicitly promoted here. Loopback callers get
 * the full entry. Mirrors the `GET /api/sessions` basename-scrub contract.
 */
function scrubEntryForLan(entry: ModelsEntry): ModelsEntry {
  return {
    id: entry.id,
    provider: entry.provider,
    displayName: entry.displayName,
    modelId: entry.modelId,
    enabled: entry.enabled,
  };
}

/**
 * `GET /api/models` (#1123 M2) — the client's load source. Serves the warm
 * cache synchronously with a content-hash ETag the client echoes as `ifMatch`
 * on its next write. Loopback → full file; non-loopback authenticated LAN →
 * per-entry allowlist scrub (see `scrubEntryForLan`). No loopback mutation
 * gate and no license gate. The route is live-callable while dark (like
 * `POST /api/models` since M1a) — the client's one-time reconcile reads it at
 * every boot — and the registry holds no plaintext.
 *
 * Once local models are on (`live`, the value the local-settings and
 * chat-answerer routes answer 404 by), every caller must first pass the
 * switch's read test (`mayReadOwnWindowSetting`, #1123 item 31, R2.2): an own
 * or allowance `Origin`, or none with `Sec-Fetch-Site: same-origin`. The
 * shared CORS middleware grants any `127.0.0.1` port, so without it a page on
 * another loopback port could read every saved endpoint and model id. A
 * refused read is answered with the plain refusal, never a write-refused
 * notice. While dark the handler is exactly as before, so a dark response is
 * byte-identical.
 */
function makeGetModelsHandler(live: boolean, ownWindow: OwnWindowPolicy): Handler {
  return (req: Request, res: Response) => {
    if (live && !mayReadOwnWindowSetting(ownWindow, req)) {
      refuseNotOwnWindow(res);
      return;
    }
    const full = getCachedModelsFile();
    if (isLoopback(req.socket.remoteAddress)) {
      const body: ModelsGetResponse = { file: full, etag: getModelsEtag() };
      res.status(200).json(body);
      return;
    }
    // LAN: return the allowlist-scrubbed file AND an etag hashed over THAT file —
    // not the full cache — so the etag can't act as a change-detector for the
    // hidden `endpoint`/`apiKeyRef` fields (security review Q5). A LAN caller can
    // never POST (loopback-gated), so it has no use for the full-file precondition.
    const scrubbed: ModelsFile = { ...full, models: full.models.map(scrubEntryForLan) };
    const body: ModelsGetResponse = { file: scrubbed, etag: hashModelsFile(scrubbed) };
    res.status(200).json(body);
  };
}

/**
 * Whole-file replace of the server-side registry (#1123 M2). Body is an
 * envelope `{ file, ifMatch, reconcile?, autoDefaultId? }`: Tandem's own window (#2404, see the
 * module header) → loopback → `.strict()` safeParse
 * of `file` (defense-in-depth) → optimistic-concurrency check on `ifMatch`
 * (matching `POST /api/integrations`'s gating shape). `ifMatch` is the ETag the
 * client last saw from `GET`; a stale token → 409 so the client reconciles
 * instead of clobbering (the server never returns the file body on 409 — the
 * client re-GETs through the LAN-scrubbed read path). A concurrent in-flight
 * write → 429. Deliberately NOT license-gated — a registry-config write is not
 * an AI action (the local model itself is refused per run in
 * `collaborator.ts`, #1521).
 *
 * This route answers while `BYO_MODELS_ENABLED` is off, because the client's
 * one-time reconcile posts through it while dark; so the own-window test is a
 * live change in a dark build. How the write got in travels with it to the
 * registry's change listeners (`meta`), which is where the notices are decided
 * — the listeners run inside the persist call, before this handler regains
 * control. The handler itself never touches the record of what the user was
 * told: it runs dark, and that record must not.
 *
 * `autoDefaultId` (sent by the Models store when its automatic-default rule
 * marked the default) is copied into `meta` only when it is a string, as
 * `reconcile` is only the literal `true`. The handler does nothing else with
 * it: it is not logged, not echoed and not saved (the file is saved as
 * sent). Whether it is honoured is decided by the change listener against
 * the registry under the write lock, never here.
 */
function makePostModelsHandler(ownWindow: OwnWindowPolicy): Handler {
  return async (req: Request, res: Response) => {
    const source = ownWindow.classify(req);
    if (source === null) {
      refuseNotOwnWindow(res);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    const envelope = req.body as {
      file?: unknown;
      ifMatch?: unknown;
      reconcile?: unknown;
      autoDefaultId?: unknown;
    };
    if (typeof envelope?.ifMatch !== "string") {
      res.status(400).json({
        error: "BAD_REQUEST",
        code: ERROR_CODE_INVALID_MODELS_FILE,
        message: "Body must be { file, ifMatch: <etag string> }.",
      });
      return;
    }
    const parsed = ModelsFileSchema.safeParse(envelope.file);
    if (!parsed.success) {
      res.status(400).json({
        error: "BAD_REQUEST",
        code: ERROR_CODE_INVALID_MODELS_FILE,
        message: "Body failed models-registry validation.",
      });
      return;
    }
    try {
      const result = await persistModelsFileIfMatch(parsed.data, envelope.ifMatch, {
        source,
        // Only the literal `true`, and it only ever suppresses an info notice.
        reconcile: envelope.reconcile === true,
        // Only a string, and it only ever narrows what counts as the user's
        // choice; the collaborator decides whether it is honoured.
        ...(typeof envelope.autoDefaultId === "string"
          ? { autoDefaultId: envelope.autoDefaultId }
          : {}),
      });
      if (result.ok) {
        const ok: ModelsPostResponse = { etag: result.etag };
        res.status(200).json(ok);
      } else if (result.reason === "stale") {
        // No file body — the client re-GETs through the scrubbed read path.
        res.status(409).json({ code: ERROR_CODE_MODELS_STALE, etag: result.currentEtag });
      } else {
        res.status(429).json({ code: ERROR_CODE_MODELS_BUSY });
      }
    } catch (err) {
      // Log the real cause server-side (stderr is safe) — a persistent failure
      // (ENOSPC, read-only store) is otherwise undebuggable. The client response
      // stays generic: no path/detail leak to a possibly-LAN caller.
      console.error(
        `[tandem] POST ${API_MODELS} write failed (${
          err instanceof Error ? err.message : String(err)
        }).`,
      );
      res.status(500).json({ error: "INTERNAL", code: ERROR_CODE_MODELS_WRITE_FAILED });
    }
  };
}

/** The key a save or delete names, or null when the request was refused here. */
function secretRef(deps: ModelsRoutesDeps, req: Request, res: Response): string | null {
  if (deps.ownWindow.classify(req) === null) {
    refuseNotOwnWindow(res);
    return null;
  }
  if (assertLoopbackForMutation(req, res)) return null;
  if (isValidRef(req.params.ref)) return req.params.ref;
  res.status(400).json({ error: "BAD_REQUEST", message: "Invalid :ref" });
  return null;
}

function makePostSecretHandler(deps: ModelsRoutesDeps): Handler {
  return async (req: Request, res: Response) => {
    const ref = secretRef(deps, req, res);
    if (ref === null) return;
    const { secret, endpoint } = (req.body ?? {}) as { secret?: unknown; endpoint?: unknown };
    if (typeof secret !== "string" || !isSendableApiKey(secret)) {
      res.status(400).json({
        error: "BAD_REQUEST",
        code: ERROR_CODE_INVALID_SECRET,
        message: `Body must include { secret: <1 to ${LOCAL_API_KEY_MAX_LENGTH} visible ASCII characters> }`,
      });
      return;
    }
    if (typeof endpoint !== "string" || endpointOrigin(endpoint) === null) {
      res.status(400).json({
        error: "BAD_REQUEST",
        message:
          "Body must include { endpoint: <the model's address on this computer or network> }",
      });
      return;
    }
    try {
      await saveModelKey(ref, secret, endpoint);
      res.status(204).end();
    } catch (err) {
      sendKeyFileError(res, "save", err);
    }
  };
}

function makeDeleteSecretHandler(deps: ModelsRoutesDeps): Handler {
  return async (req: Request, res: Response) => {
    const ref = secretRef(deps, req, res);
    if (ref === null) return;
    try {
      const inFile = await deleteModelKey(ref);
      // Best effort: only an old cloud entry has one there, and a computer with
      // no keychain has none to delete.
      const inKeychain = await deps.keychain.deleteSecret(ref).catch(() => false);
      res.status(200).json({ existed: inFile || inKeychain });
    } catch (err) {
      sendKeyFileError(res, "delete", err);
    }
  };
}

/** Logs the error's code only: a file error's message names a path, never a key. */
function sendKeyFileError(res: Response, action: "save" | "delete", err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code ?? "unknown error";
  console.error(`[tandem] Could not ${action} a local model's API key (${code}).`);
  res.status(500).json({ error: "INTERNAL", message: `Could not ${action} the API key.` });
}
