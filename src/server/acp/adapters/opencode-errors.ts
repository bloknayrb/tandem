import { z } from "zod";

import type { AcpModelRetry, AcpProviderRefusal } from "../turns.js";

/**
 * What OpenCode says when its model provider refuses it, measured on 1.19.6
 * and 2.6.6. Only the kind is taken from it; its words are never shown.
 *
 * 2.x names the kind (`provider.free-limit`, `provider.quota`) and the HTTP
 * status in the error's data. 1.x gives only the provider's sentence. It
 * retries a 429 by itself without a word, so there a limit usually shows as
 * silence.
 */

const AUTH_RE = /auth|api.?key|login|unauthenticated|credential|unauthorized/i;
/** Not a bare "limit": a document too long for the model is no usage limit. */
const LIMIT_RE =
  /usage.?limit|usage exceeded|rate.?limit|too many requests|quota|insufficient (credit|balance|fund)|out of credit/i;
const LIMIT_KINDS: ReadonlySet<unknown> = new Set([
  "provider.free-limit",
  "provider.quota",
  "provider.rate-limit",
]);
const LIMIT_STATUSES: ReadonlySet<unknown> = new Set([402, 429]);
const MAX_MESSAGE = 2_000;

const ErrorSchema = z.object({
  message: z.string().catch(""),
  data: z.object({ errorName: z.unknown(), status: z.unknown() }).partial().catch({}),
});

const RetrySchema = z.object({
  error: z.object({ type: z.unknown(), status: z.unknown() }).partial(),
});

const isLimit = (kind: unknown, status: unknown): boolean =>
  LIMIT_KINDS.has(kind) || LIMIT_STATUSES.has(status);

export function needsSignIn(text: string): boolean {
  return AUTH_RE.test(text);
}

export function classifyOpencodeError(err: unknown): AcpProviderRefusal | "error" {
  const parsed = ErrorSchema.safeParse(err);
  if (!parsed.success) return "error";
  const { data } = parsed.data;
  const message = parsed.data.message.slice(0, MAX_MESSAGE);
  if (isLimit(data.errorName, data.status) || LIMIT_RE.test(message)) return "usage-limit";
  return needsSignIn(message) ? "auth-required" : "error";
}

/** 2.x reports each retry as an object, and null when the next try begins. */
export function opencodeRetry(update: Record<string, unknown>): AcpModelRetry | null {
  const meta = update._meta;
  if (typeof meta !== "object" || meta === null || !("opencode/retry" in meta)) return null;
  const retry = RetrySchema.safeParse(meta["opencode/retry"]);
  if (!retry.success) return { limit: false };
  const { type, status } = retry.data.error;
  return { limit: isLimit(type, status) };
}
