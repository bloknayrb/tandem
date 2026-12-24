import {
  API_MODELS_CHAT_ANSWERER,
  type ChatAnswerer,
  ERROR_CODE_OWN_WINDOW_ONLY,
  LOCAL_MODEL_STATES,
  type LocalModelState,
} from "../../shared/models/contract.js";
import { API_BASE } from "../utils/fileUpload.js";
import { modelsPageAccess } from "./useModelsWriteAccess.svelte.js";

/**
 * One `GET /api/models/chat-answerer` and what it can end in. Holds no state:
 * `useChatAnswerer.svelte.ts` is its only caller, and the one place that
 * decides when to read and what to keep.
 */

export type ChatAnswererReadStatus =
  | "pending"
  | "known"
  | "refused"
  | "unreadable"
  | "failed"
  | "unavailable";

/** The local model's state from a known read; `"threw"` when the server's
 *  check threw (the field was absent): neither usable nor unusable. */
export type LocalModelReadState = LocalModelState | "threw";

/** What one read ended in. `"dark"` only while the flag is off. */
export type ReadOutcome =
  | {
      status: "known";
      answerer: ChatAnswerer;
      localModelState: LocalModelReadState;
      runGeneration: string;
      /** When the local period began, or null (#2461). */
      localSince: number | null;
    }
  | { status: Exclude<ChatAnswererReadStatus, "known" | "pending"> }
  | { status: "dark" };

/** Long enough for a busy loopback server, short enough that a hung one ends
 *  in the failed state while the user is still looking. */
export const REQUEST_TIMEOUT_MS = 10_000;
export const CHAT_ANSWERER_URL = `${API_BASE}${API_MODELS_CHAT_ANSWERER}`;

function validLocalModelState(v: unknown): v is LocalModelState {
  return typeof v === "string" && (LOCAL_MODEL_STATES as readonly string[]).includes(v);
}

const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);

export async function fetchRead(): Promise<ReadOutcome> {
  let res: Response;
  try {
    res = await fetch(CHAT_ANSWERER_URL, {
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // A page whose own origin the server never answers readably cannot read
    // any answer at all: that is not a failure a Retry could fix.
    if (modelsPageAccess() === "foreign") return { status: "unreadable" };
    console.warn("[chat-answerer] read failed", err);
    return { status: "failed" };
  }
  if (res.status === 404) return { status: "unavailable" };
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 403 && body?.code === ERROR_CODE_OWN_WINDOW_ONLY) return { status: "refused" };
  if (
    res.status !== 200 ||
    body === null ||
    (body.answerer !== "claude" && body.answerer !== "local") ||
    typeof body.runGeneration !== "string" ||
    !("localModelState" in body
      ? validLocalModelState(body.localModelState)
      : body.localModelResolves === false)
  ) {
    console.warn(`[chat-answerer] unreadable answer (${res.status})`);
    return { status: "failed" };
  }
  return {
    status: "known",
    answerer: body.answerer,
    localModelState:
      "localModelState" in body ? (body.localModelState as LocalModelState) : "threw",
    runGeneration: body.runGeneration,
    // Anything but a number reads as "not known", never as a failed read.
    localSince: numberOrNull(body.localSince),
  };
}
