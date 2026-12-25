/** The launcher requests behind the palette and Settings actions. */

import { API_LAUNCHER_NONCE, API_LAUNCHER_STATUS } from "../../shared/api-paths.js";
import type { LauncherStatus } from "../../shared/launcher/contract.js";
import { logClientWarning } from "../utils/client-log.js";
import { API_BASE } from "../utils/fileUpload.js";
import type { ActionDeps } from "./executor.js";

export type FetchResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "not-built" | "network" | "server-error"; detail?: string };

export async function fetchLauncherStatus(): Promise<FetchResult<LauncherStatus>> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${API_LAUNCHER_STATUS}`);
  } catch (err) {
    return { ok: false, kind: "network", detail: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 404) return { ok: false, kind: "not-built" };
  if (!res.ok) return { ok: false, kind: "server-error", detail: `HTTP ${res.status}` };
  // Outside the try above, so a malformed body used to reject past every
  // caller's FetchResult handling and land in the generic funnel as a crash.
  const body = (await res.json().catch(() => null)) as LauncherStatus | null;
  if (!body) {
    // Recorded, because moving this parse inside the FetchResult contract also
    // removed the unhandled rejection that used to carry it to crash reporting.
    // Trading a stack for a toast would be a net telemetry loss.
    logClientWarning("launcher", "malformed-status-response");
    return { ok: false, kind: "server-error", detail: "malformed status response" };
  }
  return { ok: true, value: body };
}

export async function fetchLauncherNonce(): Promise<FetchResult<string>> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${API_LAUNCHER_NONCE}`, { method: "GET" });
  } catch (err) {
    return { ok: false, kind: "network", detail: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 404) return { ok: false, kind: "not-built" };
  if (!res.ok) return { ok: false, kind: "server-error", detail: `HTTP ${res.status}` };
  const body = (await res.json().catch(() => null)) as { nonce?: unknown } | null;
  if (typeof body?.nonce !== "string") {
    logClientWarning("launcher", "malformed-nonce-response");
    return { ok: false, kind: "server-error", detail: "malformed nonce response" };
  }
  return { ok: true, value: body.nonce };
}

/**
 * The folder a "relaunch here" would target, from a document path.
 *
 * Exported so the #1282 drift preview asks about the SAME folder the relaunch
 * would use. A second dirname implementation on the query side is how you get a
 * nudge that offers a folder the action then declines to use — the split
 * between a client derivation and a server check being the defect #1282 itself
 * was filed for.
 */
export function deriveCwdFromDocPath(docPath: string | null): string | null {
  if (!docPath) return null;
  // Reject upload:// and other non-filesystem URIs before they reach the API.
  if (/^[a-z]+:\/\//.test(docPath)) return null;
  // path.dirname equivalent that handles both separators.
  const lastSlash = Math.max(docPath.lastIndexOf("/"), docPath.lastIndexOf("\\"));
  return lastSlash > 0 ? docPath.slice(0, lastSlash) : null;
}

/** Convergent tail for both launcher palette actions: acquire a nonce,
 * POST to the endpoint, notify on success/failure. Diverges on the
 * preflight (status check, cwd derivation, confirm prompt) — that lives
 * in each caller. The `extraBody` carries action-specific fields (cwd
 * for relaunch; nothing for start-fresh).
 *
 * Returns the server's error `code` when it matches `opts.retryOnCode`, having
 * deliberately NOT notified — that combination means "the caller asked to
 * handle this failure itself", and a toast here would fire before the caller's
 * recovery attempt. Every other outcome notifies and returns null. */
export async function postLauncherMutation(
  d: ActionDeps,
  endpoint: string,
  extraBody: Record<string, unknown>,
  labels: {
    failPrefix: string;
    requestFailPrefix: string;
    /** A function when the message depends on what the server decided — e.g. a
     * relaunch that sent no cwd and can only learn where it landed from the
     * response. A malformed body reaches it as `{}`, never as a throw. */
    successMessage: string | ((body: Record<string, unknown>) => string);
  },
  opts: { retryOnCode?: string } = {},
): Promise<string | null> {
  const nonceResult = await fetchLauncherNonce();
  if (!nonceResult.ok) {
    d.notify(
      "error",
      `Failed to acquire launcher nonce: ${nonceResult.kind}${nonceResult.detail ? ` (${nonceResult.detail})` : ""}.`,
    );
    return null;
  }
  const nonce = nonceResult.value;
  let success: string;
  try {
    const res = await fetch(`${API_BASE}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...extraBody, nonce }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string; code?: string };
      if (opts.retryOnCode !== undefined && body.code === opts.retryOnCode) {
        return body.code;
      }
      d.notify("error", `${labels.failPrefix}: ${body.message ?? res.statusText}`);
      return null;
    }
    // Resolved inside the try (it is still a response read); DELIVERED outside.
    success =
      typeof labels.successMessage === "string"
        ? labels.successMessage
        : labels.successMessage((await res.json().catch(() => ({}))) as Record<string, unknown>);
  } catch (err) {
    d.notify("error", `${labels.requestFailPrefix}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
  // Outside the try, deliberately. The mutation has ALREADY happened by this
  // point — Claude has been SIGTERMed and respawned — so a throw from `notify`
  // caught by the block above would tell the user "Relaunch request failed"
  // about a relaunch that succeeded. They click again, and Claude is killed a
  // second time. A throw here is not hypothetical: neither launcher call site
  // passes a toast `id`, and App mints `launcher-${Date.now()}`, so two toasts
  // in the same millisecond collide on ToastContainer's `{#each}` key (the id,
  // for a toast with no `dedupKey`; see `toastKey`).
  d.notify("info", success);
  return null;
}
