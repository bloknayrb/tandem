/**
 * Tandem license ISSUANCE endpoint (Cloudflare Worker) — the public seam that
 * turns a completed Paddle Billing transaction into an Ed25519-signed license
 * (#1116, ADR-040; Paddle replaced Polar as merchant of record on 2026-10-17).
 *
 * This replaced the loopback-only server handler `src/server/license/webhook.ts`,
 * which no merchant could reach. That handler is now deleted; issuance happens
 * here and nowhere else. The one remaining out-of-band minting path is the
 * operator's own `scripts/sign-license.ts`.
 *
 * Design mirrors the sibling `infra/license-update-worker/`: a pure
 * `handleIssuance(request, deps)` with ALL I/O injected, so the whole flow runs
 * under vitest with a mock KV, a mock mailer, and a real generated Ed25519 key —
 * no Cloudflare runtime needed — plus a thin `default { fetch }` that wires the
 * real bindings.
 *
 * Security posture (see the design review folded into this file):
 *  - `Paddle-Signature` (HMAC-SHA256 over `ts:body`) verified BEFORE any parse
 *    or side effect.
 *  - Fail-closed status mapping, in gate order: non-POST → 405; missing
 *    secret/key → 503; oversized body or missing header → 400; bad signature /
 *    stale timestamp → 401, never alerted (anyone can send one). A validly
 *    signed but unusable payload is `dropped`: Paddle signed it, so it is
 *    schema drift, not an attacker.
 *  - Three idempotency layers: a timestamp window (300 s into the future, but
 *    nearly `EVENT_TTL_S` into the past so a late Paddle retry still verifies;
 *    it bounds how long a captured body stays usable, not whether it replays),
 *    an `event_id` completion set (blocks replays of fully-processed events),
 *    and the durable transaction ledger (blocks re-mint; drives retry-based
 *    recovery). Outcomes that write no completion marker (`dropped`,
 *    `issue()`'s `ignored`, every 500) stay replayable inside the window. `issue()`
 *    and `revoke()` each re-read the ledger immediately before their first
 *    commit (see the "pre-commit recheck" comments below) so a same-transaction
 *    write from a concurrent request — another `transaction.completed`
 *    delivery, or an `adjustment.*` racing it — is deferred to instead of
 *    blindly overwritten. This SHRINKS the window (from the whole request, including
 *    async Ed25519 signing, down to one KV round trip) but Workers KV has no
 *    compare-and-swap, so it does not make the pair atomic: two requests that
 *    are truly simultaneous through both reads can still both commit (a
 *    double-mint, or a mint that lands after a refund's tombstone recheck).
 *    Closing that residual gap needs a Durable Object per transaction — accepted
 *    as a follow-up (see README). Every license minted is indexed under
 *    `txnlic:` so a refund revokes a double mint too.
 *  - PII (the buyer's email) lives ONLY in the issuance-owned ledger KV, never in the
 *    entitlement KV the update Worker reads. Logs carry `{ result, ts }` plus a
 *    non-PII failure `stage` on errors — never an email or license id. The HTTP
 *    response NEVER contains the blob (that would leak it into Paddle's
 *    notification logs); it reaches the buyer by email alone. Paddle's webhook
 *    carries no buyer email, so it is fetched from `GET /customers/{id}` with a
 *    `customer.read` API key.
 */

import {
  importPkcs8Ed25519,
  keyIdOfPkcs8Ed25519,
  type SignBytes,
  signLicense,
  type TimestampTolerance,
  verifyPaddleSignature,
  webCryptoSigner,
} from "./crypto.js";

/** License schema version baked into signed metadata. Drift changes the signed
 * bytes, so keep it in lockstep with the server (`webhook.ts` used "1.0"). */
export const LICENSE_VERSION = "1.0";

/** Ids of the signing keys shipped builds trust: a copy of the ids of
 * `TRUSTED_PUBLIC_KEYS` in src/server/license/public-key.ts (this Worker cannot
 * import from `src/`). A parity test keeps the two equal, so a new key is added
 * to both in one commit. The Worker refuses to sign with a key not listed here.
 * Rotation order: docs/licensing-operations.md §0. */
export const TRUSTED_KEY_IDS: readonly string[] = ["c24dd9f66f449a56"];

// What the fetch handler checks against. Tests sign with throwaway keys (the
// production private key is never in CI), so they swap the list through
// `_setTrustedKeyIdsForTests`; production never touches it.
let trustedKeyIds: readonly string[] = TRUSTED_KEY_IDS;

/** Test-only: replace the trusted list; call with no argument to restore it. */
export function _setTrustedKeyIdsForTests(ids: readonly string[] = TRUSTED_KEY_IDS): void {
  trustedKeyIds = ids;
  signerCache = null;
}

/** TTL for the `event_id` completion marker: Paddle's live retry span is 60
 * attempts over 3 days, plus a day. A late marker miss is harmless — the
 * transaction ledger still answers `duplicate` without re-minting or
 * re-emailing. */
export const EVENT_TTL_S = 4 * 24 * 60 * 60;
/** `Paddle-Signature` freshness, past side. The sandbox run (#2244) could not
 * prove that a live automatic retry carries a fresh `ts` (U1), and a retry can
 * arrive up to 3 days after the first attempt, so a 300 s window could refuse
 * every retry of a failed sale. The timestamp is therefore not the replay
 * defence; the `evt:` completion marker and the permanent `order:` ledger are.
 *
 * Why this is bounded by `EVENT_TTL_S - 3600`: for a delivery signed at or
 * before the event was first processed, the marker is written at processing
 * time P >= ts - 300 (the future side) and lives until P + EVENT_TTL_S, so a
 * capture of it expires (at ts + this window) before its marker does; the hour
 * of margin absorbs the 300 s. Keep it there, and keep it longer than Paddle's
 * retry span (3 days), or retries are lost again.
 *
 * That argument does NOT cover a delivery signed AFTER first processing: an
 * operator replay of an already-processed event, or a Paddle retry after a 200
 * that was lost on the way back. Its `ts` is later than the marker's start, so
 * a capture of it can outlive the marker. Once the marker lapses, replaying it
 * re-runs the event: a full refund re-revokes an order restored by hand (ops
 * §7 re-puts the marker at restore time to cover this), a notice is rewritten,
 * and an alert is sent.
 *
 * Inside the window a captured body can also re-run any outcome that writes no
 * marker at all: `dropped`, `issue()`'s `ignored` (a free order, an off-list
 * sandbox buyer, an out-of-scope price) and every 500. A free order ignored
 * with a `free-*` notice (#2350) rewrites that record, recreating one the
 * operator deleted, and alerts again. Rotating the webhook secret invalidates
 * every captured request. Accepted as #2341 (docs/security.md). */
export const TIMESTAMP_PAST_TOLERANCE_S = EVENT_TTL_S - 3600;
/** `Paddle-Signature` freshness, future side: clock skew only. Paddle's SDK
 * uses 5 s; nothing legitimate is dated ahead, so this side stays narrow. */
export const TIMESTAMP_FUTURE_TOLERANCE_S = 300;

/** Linked from the license email; paths agreed with the tandem-website pages. */
const TERMS_URL = "https://tandem.ink/terms";
const REFUND_POLICY_URL = "https://tandem.ink/refunds";
const PADDLE_BUYER_SUPPORT_URL = "https://paddle.net";

const MAX_EMAIL_LEN = 254; // RFC 5321
/** Paddle's documented `transaction.completed` example is large (U8: measure a
 * real one); 256 KiB leaves headroom. This is defense-in-depth
 * against forcing an unauthenticated caller's oversized body through HMAC +
 * JSON.parse before the signature check can reject it (the secret is not
 * needed to reach the body-read line). */
const MAX_BODY_BYTES = 262_144;
/** The on-device verifier rejects a decoded blob whose length exceeds 4096
 * (`verifier.ts`, measured on the decoded string). Our `>=`-on-bytes check is
 * deliberately stricter (UTF-8 bytes ≥ UTF-16 units), so no blob that passes
 * here can fail on-device. We must never email a blob the buyer's own client
 * can't verify. */
const MAX_BLOB_DECODED_BYTES = 4096;

/** Minimal structural view of the Workers execution context. Declared locally
 *  (same convention as `KvNamespace` below) so this file needs no ambient
 *  Cloudflare types to typecheck alongside the rest of the repo. */
export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Minimal structural view of a Cloudflare KV namespace (read + write). */
export interface KvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string; expiration?: number }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

/** KV's bulk read: up to 100 keys in one call, which counts as ONE operation
 *  against the 1,000-per-invocation limit (developers.cloudflare.com/kv/api/
 *  read-key-value-pairs). A key that does not exist maps to null. Only the
 *  backup uses it; with single gets the export would hit that limit near
 *  1,000 records. */
export interface KvBulkGet {
  get(keys: string[], type: "text"): Promise<Map<string, string | null>>;
}

/** Minimal structural view of an R2 bucket binding: only what the backup uses. */
export interface R2BucketLike {
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<{ size?: number } | null>;
  /** Object metadata without the body, or null when the key does not exist. */
  head(key: string): Promise<unknown | null>;
  list(opts: {
    prefix: string;
    cursor?: string;
  }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
  delete(keys: string[]): Promise<void>;
}

/** Coarse, closed result enum for logging. `settled` = an authenticated
 * adjustment that needs no action; `noticed` = an authenticated event a human
 * must act on (a durable `notice:` record is written first, and the event is
 * marked done). `ignored` can carry a notice too, unmarked: see NOTICE_POLICY. */
export type ResultKind =
  | "issued"
  | "duplicate"
  | "revoked"
  | "ignored"
  | "settled"
  | "noticed"
  | "dropped"
  | "rejected"
  | "error";

export type FailStage =
  | "config"
  | "config-support-email"
  | "config-resend-from"
  | "config-paddle-api-key"
  | "config-price-ids"
  | "config-env-mismatch"
  | "config-sandbox-until"
  | "config-sandbox-buyers"
  | "email"
  | "paddle-api"
  | "paddle-api-auth"
  | "delivery-check"
  | "backup"
  | "notice-write"
  | "blob-size"
  | "ledger"
  | "unexpected";

export type NoticeStage =
  | "api-key-expiry"
  | "refund-partial"
  | "credit-partial"
  /** A full refund, credit or chargeback whose order has no ledger record, or
   * only a refund tombstone (#2658, #2673): a refund tombstone was written and
   * the `txnlic:` index swept; the operator checks it (ops §7). */
  | "refund-unmatched"
  | "credit-unmatched"
  | "chargeback-unmatched"
  | "credit-reverse"
  | "chargeback-reverse"
  | "adjustment-reversed"
  | "dropped"
  | "free-unlisted"
  | "free-list-empty";

/** How the handler settles each notice: whether it writes the `evt:` completion
 * marker, and the result it replies with. Exhaustive, so a new stage does not
 * compile until someone decides both. The union ties them together: only a
 * `noticed` result is ever marked.
 *
 * Unmarked stages are the ones a replay must be able to run again once the
 * operator fixes the cause. `dropped` is any unfulfillable event. The two
 * `free-*` stages are a $0 order `issue()` ignored (#2350): the §1b recovery
 * lists the address and replays the event, which a marker would answer
 * `duplicate`. They reply `ignored` because nothing was minted and the event is
 * not done, and `noticed` means marked done (ops §3.5a, Result kinds). */
type NoticePolicy =
  | { marked: true; result: "noticed" }
  | { marked: false; result: "dropped" | "ignored" };
const MARKED: NoticePolicy = { marked: true, result: "noticed" };
const NOTICE_POLICY: Record<NoticeStage, NoticePolicy> = {
  "api-key-expiry": MARKED,
  "refund-partial": MARKED,
  "credit-partial": MARKED,
  "refund-unmatched": MARKED,
  "credit-unmatched": MARKED,
  "chargeback-unmatched": MARKED,
  "credit-reverse": MARKED,
  "chargeback-reverse": MARKED,
  "adjustment-reversed": MARKED,
  dropped: { marked: false, result: "dropped" },
  "free-unlisted": { marked: false, result: "ignored" },
  "free-list-empty": { marked: false, result: "ignored" },
};

/** An unmarked notice that replies `ignored`: the ignored-$0 stages. Derived
 * from the table, so a new one cannot miss the shared alert throttle or the
 * daily delivery check's count. */
const isIgnoredNotice = (stage: NoticeStage): boolean => NOTICE_POLICY[stage].result === "ignored";
const IGNORED_NOTICE_STAGES = (Object.keys(NOTICE_POLICY) as NoticeStage[]).filter(isIgnoredNotice);

interface Failure {
  stage: FailStage;
  status?: number;
}

export interface Notice {
  notice: NoticeStage;
  ref: string;
  txnId?: string;
}

export interface LogEntry {
  result: ResultKind;
  ts: number;
  stage?: FailStage;
  /** Upstream HTTP status (email stage only). */
  status?: number;
  notice?: NoticeStage;
  ref?: string;
  /** Delivery check only: how many failed notifications are unresolved. */
  unresolved?: number;
  /** Delivery check only: every reason it alerted (see `DeliveryCheckCause`). */
  causes?: DeliveryCheckCause[];
  /** Delivery check only: how many ignored-$0 `notice:` records exist, and
   * whether there were more than one list page could show. */
  free?: { count: number; more: boolean };
  /** Backup only: which step of the daily `LEDGER_KV` export failed. */
  backupCause?: BackupCause;
}

/** Why the delivery check alerted. `cannot-run`: no usable key, an API or page
 * failure, or a throw. `destination`: this Worker's pinned destination would
 * not deliver a real sale, or its id is unset. `unresolved`: failed
 * notifications nothing records as recovered. `free-notices`: ignored-$0
 * `notice:` records are waiting for the operator (#2350); Paddle got a 200 for
 * those, so they never appear as failed notifications. */
export type DeliveryCheckCause = "cannot-run" | "destination" | "unresolved" | "free-notices";

/** What issue()/revoke() produce. */
type EventOutcome = Exclude<ResultKind, "rejected" | "error" | "noticed"> | Failure | Notice;

export type CustomerLookup = { ok: true; email: unknown } | { ok: false; status?: number };

export interface IssuanceDeps {
  webhookSecret: string;
  signBytes: SignBytes;
  /** The id of the key behind `signBytes`, stamped into every license. Derived
   * from the key (`keyIdOfPkcs8Ed25519`), never configured, so the two cannot
   * disagree. */
  keyId: string;
  /** licenseId → LicenseEntitlement; read by the update Worker. NO PII. */
  entitlementKv: KvNamespace;
  /** issuance-owned store: `order:`, `evt:`, `notice:`, `txnlic:` keys, plus
   * operator-written `ack:` keys (ops §5b; a date and reason code, no PII). */
  ledgerKv: KvNamespace;
  sendEmail: (to: string, blob: string) => Promise<{ ok: boolean; status?: number }>;
  isGrandfathered: (email: string) => boolean;
  /** Whether `GRANDFATHER_EMAILS` has any entry. When it has none, a free
   * order is ignored before the customer lookup (leaving a `free-list-empty`
   * notice on a production Worker), so a leaked 100% code cannot drive Paddle
   * API traffic. */
  hasGrandfathers: boolean;
  /** Set only on a Worker holding a `pdl_sdbx_` key: the lower-cased buyer
   * emails it may mint for (`SANDBOX_BUYER_EMAILS`). Anyone else is ignored. */
  sandboxBuyers?: ReadonlySet<string>;
  /** Paddle `GET /customers/{id}`. */
  lookupCustomer: (customerId: string) => Promise<CustomerLookup>;
  /** Parsed `PADDLE_PRICE_IDS`. */
  priceIds: readonly string[];
  isTest: boolean;
  now: () => number;
  newLicenseId: () => string;
  tolerance?: TimestampTolerance;
  log?: (entry: LogEntry) => void;
}

/** Durable ledger record. Carries the fields needed to re-sign an identical
 * blob on a retry/resend (Ed25519 is deterministic per RFC 8032 — a randomized
 * scheme would break the resend story; across a signing-key rotation a resend
 * is re-signed under the CURRENT key, so it differs from the original but is
 * equally valid — after a leak, deliberately so) plus dedup/refund bookkeeping — no
 * separate copy of the signature. A full refund, credit or chargeback that finds
 * no record writes a TOMBSTONE: `refunded: true` with empty licenseId/email
 * (`revokeUnmatched`). No `name`
 * (docs/licensing-operations.md §0, decision 2): a record written before that
 * change still carries one, and parses, because extra fields are tolerated. */
interface LedgerRecord {
  orderId: string;
  licenseId: string;
  email: string;
  type: "personal" | "grandfathered";
  createdAt: string;
  updateWindowEnd: string | null;
  emailSent: boolean;
  refunded: boolean;
  /** The `LICENSE_VERSION` the license was signed under, so a re-drive after a
   * future version bump re-signs the bytes the buyer already holds (ops §0,
   * decision 3). Absent on records written before 2026-11-02 and on refund
   * tombstones; read through `versionOf`. */
  version?: string;
  /** How many line items the paid transaction had (`data.items.length` at
   * mint), so a refund read from its items can tell "every line refunded
   * whole" from "one line of several refunded whole" (#2658). Absent on
   * records written before it existed and on refund tombstones; an absent or
   * unusable value makes an item-only full refund a notice, never a revoke.
   * Every rewrite (re-drive, refund) saves the parsed record whole, so the
   * field survives them. */
  lines?: number;
}

/** `LICENSE_VERSION` has been "1.0" since it was introduced (321c619c), so a
 * record with no stored version was signed under exactly that. */
const LEGACY_LICENSE_VERSION = "1.0";
const versionOf = (rec: LedgerRecord): string => rec.version ?? LEGACY_LICENSE_VERSION;

// ---------------------------------------------------------------------------
// Mode-scoped ledger keys. EVERY ledger key carries the test/live mode segment
// so a sandbox and a production event can never cross-suppress if they share a
// KV namespace — new key kinds must go through these builders.
// ---------------------------------------------------------------------------

const modeOf = (isTest: boolean): string => (isTest ? "test" : "live");
const orderKeyOf = (isTest: boolean, orderId: string): string =>
  `order:${modeOf(isTest)}:${orderId}`;
const evtKeyOf = (isTest: boolean, eventId: string): string => `evt:${modeOf(isTest)}:${eventId}`;
/** Operator acknowledgement of a failed notification the Worker can never
 * resolve by itself (a sale fulfilled by hand, or a replay that `issue()`
 * ignored). Written only by hand (ops §5b), never by the Worker, and never
 * expires. Deliberately separate from `evt:`: a `done` marker would make a
 * later replay answer `duplicate`, which would stop the §1b recovery replay
 * from minting once the address is added. */
const ackKeyOf = (isTest: boolean, eventId: string): string => `ack:${modeOf(isTest)}:${eventId}`;
const noticeKeyOf = (isTest: boolean, stage: NoticeStage, ref: string): string =>
  `notice:${modeOf(isTest)}:${stage}:${ref}`;
const txnLicPrefixOf = (isTest: boolean, txnId: string): string =>
  `txnlic:${modeOf(isTest)}:${txnId}:`;

/** A ledger record that exists but can't be parsed/validated. Surfaces as a
 * retryable 500 with `stage: "ledger"` — NEVER as a silent re-mint (a corrupt
 * record must not look like "no record", or a refunded order could re-issue and
 * a duplicate could double-mint). */
class LedgerCorruptError extends Error {}

function isLedgerRecord(v: unknown): v is LedgerRecord {
  const r = v as LedgerRecord | null;
  return (
    typeof r?.orderId === "string" &&
    typeof r.licenseId === "string" &&
    typeof r.email === "string" &&
    (r.type === "personal" || r.type === "grandfathered") &&
    typeof r.createdAt === "string" &&
    (r.updateWindowEnd === null || typeof r.updateWindowEnd === "string") &&
    typeof r.emailSent === "boolean" &&
    typeof r.refunded === "boolean" &&
    // Present means signed bytes depend on it, so anything unusable is corrupt
    // rather than silently replaced by the legacy default.
    (r.version === undefined || (typeof r.version === "string" && /^\d+\.\d+$/.test(r.version)))
  );
}

/** Read an order's ledger record; null when absent; LedgerCorruptError when
 * present but unparsable/shape-invalid (→ retryable 500, never a re-mint). */
async function readOrder(deps: IssuanceDeps, orderId: string): Promise<LedgerRecord | null> {
  const raw = await deps.ledgerKv.get(orderKeyOf(deps.isTest, orderId));
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LedgerCorruptError();
  }
  if (!isLedgerRecord(parsed)) throw new LedgerCorruptError();
  return parsed;
}

function writeOrder(deps: IssuanceDeps, rec: LedgerRecord): Promise<void> {
  // A record written before 2026-10-20 may still carry the buyer's `name`.
  // Re-saving it (re-drive, refund) drops the field, so the ledger only ever
  // shrinks toward holding no name (docs/data-locations.md).
  const { name: _legacyName, ...clean } = rec as LedgerRecord & { name?: unknown };
  return deps.ledgerKv.put(orderKeyOf(deps.isTest, rec.orderId), JSON.stringify(clean));
}

// ---------------------------------------------------------------------------
// Input hygiene. Emails are identity → rejected (not silently truncated) when
// implausible.
// ---------------------------------------------------------------------------

/** C0 controls + DEL, as \u escapes so the source carries no control bytes. */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

// Minimal structural check (one "@", a non-empty local + domain part, a dot
// somewhere in the domain not at either end) — not full RFC 5322. Paddle is the
// identity authority here; this only guards against schema drift producing an
// obviously-unusable string, not against a legitimate-but-unusual address.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanEmail(raw: unknown): string | null {
  const e = (typeof raw === "string" ? raw : "").replace(CONTROL_CHARS, "").replace(/\s+/g, "");
  if (!e || e.length > MAX_EMAIL_LEN || !EMAIL_SHAPE.test(e)) return null;
  return e;
}

function entitlementValue(rec: LedgerRecord): string {
  return JSON.stringify({
    updateWindowEnd: rec.updateWindowEnd,
    status: rec.type,
    version: versionOf(rec),
  });
}

function metadataFrom(rec: LedgerRecord, keyId: string) {
  return {
    id: rec.licenseId,
    email: rec.email,
    type: rec.type,
    createdAt: rec.createdAt,
    expiresAt: rec.updateWindowEnd,
    version: versionOf(rec),
    keyId,
  };
}

// ---------------------------------------------------------------------------
// transaction.completed → mint (or idempotently re-drive) a license.
// ---------------------------------------------------------------------------

/** Re-assert entitlement / resend a stuck email for an order that ALREADY has
 * a ledger record — used both for a genuine redelivery and for a fresh-mint
 * attempt that lost a race (see the pre-commit recheck in `issue()` below). If
 * a refund already revoked the order, this is the tiebreaker: never resurrect
 * or re-email. */
async function reDrive(existing: LedgerRecord, deps: IssuanceDeps): Promise<EventOutcome> {
  if (existing.refunded) return "duplicate";
  if (!deps.isTest) {
    await deps.entitlementKv.put(existing.licenseId, entitlementValue(existing)); // idempotent re-assert
  }
  if (!existing.emailSent) {
    // A mint that 500'd after its order write (a failed entitlement put, a
    // dead isolate) never reached `issue()`'s clear, and every retry lands
    // here, so clear again. Every free mint is `grandfathered` (a free order
    // from anyone else is ignored), so a `personal` order, the usual paid case,
    // skips the deletes. A paid order from a listed address is `grandfathered`
    // too and runs them; deleting a missing key is a no-op.
    if (existing.type === "grandfathered") {
      await clearIgnoredNotices(deps, existing.orderId, deps.now());
    }
    const blob = await signLicense(metadataFrom(existing, deps.keyId), deps.signBytes);
    const sent = await deps.sendEmail(existing.email, blob);
    if (!sent.ok) return { stage: "email", status: sent.status };
    existing.emailSent = true;
    // NOTE: if this write itself fails, the exception below collapses to a
    // retryable 500 with `emailSent` still false on disk — a retry re-sends
    // the same (deterministic) blob rather than losing it. Accepted:
    // duplicate delivery of a customer's own license is harmless, unlike a
    // silently-dropped one.
    await writeOrder(deps, existing);
  }
  return "duplicate";
}

// Paddle ids are a prefix plus 26 lower-case characters. The 64 bound keeps
// every KV key built from them far below KV's 512-byte limit, so a drifted id
// can never loop as a 500 on an over-long key.
const TXN_ID = /^txn_[a-z0-9]{1,64}$/;
const CTM_ID = /^ctm_[a-z0-9]{1,64}$/;
const ADJ_ID = /^adj_[a-z0-9]{1,64}$/;
const EVT_ID = /^evt_[a-z0-9]{1,64}$/;
const APIKEY_ID = /^apikey_[a-z0-9]{1,64}$/;

/** The transaction a payload is about — the ledger key both `issue()` and
 * `revoke()` derive everything else from. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function txnIdOf(eventType: string, data: any): string | null {
  const raw =
    eventType === "transaction.completed"
      ? data?.id
      : eventType.startsWith("adjustment.")
        ? data?.transaction_id
        : undefined;
  return typeof raw === "string" && TXN_ID.test(raw) ? raw : null;
}

/** Paddle `details.totals.*` are strings of integer minor units. */
function parseMinor(v: unknown): number | null {
  return typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function issue(data: any, deps: IssuanceDeps, nowMs: number): Promise<EventOutcome> {
  // 1.
  const txnId = txnIdOf("transaction.completed", data);
  if (!txnId) return "dropped";
  // 2.
  if (data?.status !== "completed") return "dropped";
  // 3. Ledger read before anything only the FIRST delivery needs: a redelivery
  // must re-drive even if its price was since removed from PADDLE_PRICE_IDS
  // (the kill switch) or the customer lookup would now fail.
  const existing = await readOrder(deps, txnId);
  if (existing) return reDrive(existing, deps);
  // 4. Totals. Never `balance` (reads 0 on a completed transaction). Unparseable
  // is dropped, not "paid": failing open would let a leaked 100% code mint.
  const grand = parseMinor(data?.details?.totals?.grand_total);
  const total = parseMinor(data?.details?.totals?.total);
  if (grand === null || total === null) return "dropped";
  const free = grand <= 0 && total <= 0;
  // 5. Price scope. A Paddle.js checkout takes a public client token plus ANY
  // active price id, so without this a leftover test price would mint
  // perpetual licenses. One transaction mints one license whatever the quantity.
  // A FREE out-of-scope order is ignored rather than dropped: nobody paid, and
  // a drop's record and alert per free checkout would let anyone holding the
  // client token drain the Resend quota that delivers licenses.
  const items = data?.items;
  if (
    !Array.isArray(items) ||
    items.length === 0 ||
    !items.every(
      (it: any) => typeof it?.price?.id === "string" && deps.priceIds.includes(it.price.id),
    )
  ) {
    return free ? "ignored" : "dropped";
  }
  // 6.
  const customerId = data?.customer_id;
  if (typeof customerId !== "string" || !CTM_ID.test(customerId)) return "dropped";
  // 7. A leaked 100% code cannot drive Paddle API traffic. With no list, a $0
  // in-scope order means a code went out before the list did, so it leaves a
  // notice (#2350). Not on a sandbox Worker: the buyer is not known yet, so the
  // sandbox-buyer filter below has not run, and its ignores stay silent.
  if (free && !deps.hasGrandfathers) {
    return deps.sandboxBuyers ? "ignored" : { notice: "free-list-empty", ref: txnId, txnId };
  }
  // 8. Buyer lookup.
  const found = await deps.lookupCustomer(customerId);
  if (!found.ok) {
    // A missing customer or a request Paddle calls malformed won't fix itself
    // on retry → dropped. Auth, rate limiting, outages, network errors and any
    // other status (1xx/3xx, an unparseable 200) are retried via a 500.
    const s = found.status;
    if (s === undefined) return { stage: "paddle-api" };
    if (s === 401 || s === 403) return { stage: "paddle-api-auth", status: s };
    if (s >= 400 && s < 500 && s !== 408 && s !== 429) return "dropped";
    return { stage: "paddle-api", status: s };
  }
  const email = cleanEmail(found.email);
  if (!email) return "dropped";
  // A sandbox Worker signs with the PRODUCTION key, so anyone holding the
  // sandbox client token and the 4242 test card would otherwise get a real,
  // permanent run license while SANDBOX_SIGNING_UNTIL is open.
  if (deps.sandboxBuyers && !deps.sandboxBuyers.has(email.toLowerCase())) return "ignored";
  // 9. Free-order gate, now that the email is known. A tester who checked out
  // with another address would otherwise get nothing with no trace (#2350), so
  // this leaves a notice (ids only) for the §1b recovery.
  const grandfathered = deps.isGrandfathered(email);
  if (free && !grandfathered) return { notice: "free-unlisted", ref: txnId, txnId };

  // 10. Fresh issuance.
  const licenseId = deps.newLicenseId();
  const type: LedgerRecord["type"] = grandfathered ? "grandfathered" : "personal";
  const rec: LedgerRecord = {
    orderId: txnId,
    licenseId,
    email,
    type,
    createdAt: new Date(nowMs).toISOString(),
    updateWindowEnd: null,
    emailSent: false,
    refunded: false,
    version: LICENSE_VERSION,
    lines: items.length,
  };

  const blob = await signLicense(metadataFrom(rec, deps.keyId), deps.signBytes);
  const padding = blob.endsWith("==") ? 2 : blob.endsWith("=") ? 1 : 0;
  if ((blob.length / 4) * 3 - padding >= MAX_BLOB_DECODED_BYTES) return { stage: "blob-size" };

  const recheck = await readOrder(deps, txnId);
  if (recheck) return reDrive(recheck, deps);

  // Index BEFORE the ledger, so the index is always a superset of it. A slow
  // first request plus a retry can both pass the recheck and both mint; the
  // index is what lets a later refund revoke both.
  await deps.ledgerKv.put(`${txnLicPrefixOf(deps.isTest, txnId)}${licenseId}`, "");
  await writeOrder(deps, rec);
  if (!deps.isTest) await deps.entitlementKv.put(licenseId, entitlementValue(rec));
  // A $0 order that mints is the §1b recovery replay of an earlier ignored one,
  // so its notice is resolved: clear it, or the daily check would keep alerting
  // about a tester who has their key. Here, not after the email: once the order
  // record exists every retry re-drives it (`reDrive`, which never reaches
  // this), and an email that never goes out is the delivery check's
  // `unresolved` case (order present, `emailSent` false). Best-effort: a failed
  // delete is logged and leaves the record, which the daily check reports.
  if (free) await clearIgnoredNotices(deps, txnId, nowMs);

  const sent = await deps.sendEmail(email, blob);
  if (!sent.ok) return { stage: "email", status: sent.status };
  rec.emailSent = true;
  await writeOrder(deps, rec);
  return "issued";
}

async function clearIgnoredNotices(
  deps: IssuanceDeps,
  txnId: string,
  nowMs: number,
): Promise<void> {
  await Promise.all(
    IGNORED_NOTICE_STAGES.map((stage) =>
      deps.ledgerKv.delete(noticeKeyOf(deps.isTest, stage, txnId)).catch(() => {
        // Ids only, like every other log line.
        console.log(
          JSON.stringify({
            result: "notice-clear-failed",
            ts: Math.floor(nowMs / 1000),
            notice: stage,
            ref: txnId,
          }),
        );
      }),
    ),
  );
}

const REVOKED_VALUE = JSON.stringify({ updateWindowEnd: null, status: "revoked" });

/** Every licenseId minted for a transaction: the `txnlic:` index, listed to
 * completion. */
async function indexedLicenseIds(deps: IssuanceDeps, txnId: string): Promise<string[]> {
  const prefix = txnLicPrefixOf(deps.isTest, txnId);
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await deps.ledgerKv.list(cursor === undefined ? { prefix } : { prefix, cursor });
    for (const k of page.keys) ids.push(k.name.slice(prefix.length));
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  return ids;
}

async function applyRefund(rec: LedgerRecord, deps: IssuanceDeps): Promise<EventOutcome> {
  // Ledger flag FIRST: a concurrent redelivery that reads the record between
  // the two writes then sees `refunded` and declines to re-drive, instead of
  // writing the live entitlement back over the tombstone. If an entitlement
  // write below fails, the retry finds the flag and revokes again.
  rec.refunded = true;
  await writeOrder(deps, rec);
  if (!deps.isTest) {
    const ids = new Set(await indexedLicenseIds(deps, rec.orderId));
    if (rec.licenseId) ids.add(rec.licenseId);
    for (const id of ids) {
      if (id) await deps.entitlementKv.put(id, REVOKED_VALUE);
    }
  }
  return "revoked";
}

export const ADJ_ACTIONS = new Set([
  "refund",
  "credit",
  "chargeback",
  "chargeback_warning",
  "chargeback_reverse",
  "chargeback_warning_reverse",
  "credit_reverse",
]);
export const ADJ_STATUSES = new Set(["pending_approval", "approved", "rejected", "reversed"]);
export const ADJ_TYPES = new Set(["full", "partial"]);

/** A refund tombstone: the record `revokeUnmatched` writes (or one an operator
 * writes by hand, ops §7). Every record `issue()` writes has a licenseId. */
function isRefundTombstone(rec: LedgerRecord): boolean {
  return rec.refunded === true && rec.licenseId === "";
}

type RevokingAction = "refund" | "credit" | "chargeback";
const UNMATCHED_STAGE: Record<RevokingAction, NoticeStage> = {
  refund: "refund-unmatched",
  credit: "credit-unmatched",
  chargeback: "chargeback-unmatched",
};

/** The one way a full refund, credit or chargeback ends when the order has no
 * ledger record, or only a refund tombstone (#2673): fail closed and tell the
 * operator. It writes the tombstone (or rewrites the one found), which
 * `issue()` honours, so a later purchase re-drives as `duplicate` and mints
 * nothing, and sweeps the `txnlic:` index, so a license `issue()` indexed
 * before the tombstone landed is revoked too. A license issued by hand (§1a)
 * has neither a record nor an index entry, which is why the result is always
 * an alerted notice and never a bare `revoked`. A found tombstone counts as
 * unmatched because it carries no proof the operator's §7 procedure ran: a
 * redelivery after a failed notice write must alert again, not settle
 * silently. The only caller of `refundTombstone`; a source test pins that. */
async function revokeUnmatched(
  deps: IssuanceDeps,
  txnId: string,
  nowMs: number,
  found: LedgerRecord | null,
): Promise<void> {
  await applyRefund(found ?? refundTombstone(txnId, nowMs), deps);
}

/** The item path to "full" for a refund or credit whose top-level `type` is
 * `partial` (#2658). A full refund issued from Paddle's dashboard arrives as
 * top-level `partial` with a single `full` item for the whole total, so the
 * top-level type alone misreads it. But an item being `full` means that LINE
 * was refunded whole, not the transaction, so the adjusted items must also
 * cover every line the order had (`LedgerRecord.lines`). Returns:
 * - `{ kind: "full", rec }` when they do, so the caller revokes without
 *   reading the record again;
 * - `{ kind: "partial" }` when the items alone rule it out: missing, empty or non-array
 *   `items` (`[].every` is true), a null or non-object item, any item typed
 *   `partial`, `tax`, `proration` or something undocumented, an item without
 *   a string `item_id` (Paddle's `txnitm_…` line id), or a repeated `item_id`
 *   (one line listed twice must not stand in for two); and also when the
 *   record has no usable `lines` (written before the field existed) or a
 *   count that differs from the items';
 * - `{ kind: "unmatched", found }` when the items could be a full refund but the order has
 *   no ledger record (the refund beat `transaction.completed`, or no purchase
 *   will write one), or only a refund tombstone. See the caller for why that
 *   fails closed. */
async function itemsCoverEveryLine(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  deps: IssuanceDeps,
  txnId: string,
): Promise<
  | { kind: "full"; rec: LedgerRecord }
  | { kind: "partial" }
  | { kind: "unmatched"; found: LedgerRecord | null }
> {
  const items = data?.items;
  if (
    !Array.isArray(items) ||
    items.length === 0 ||
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    !items.every((it: any) => it?.type === "full" && typeof it.item_id === "string") ||
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    new Set(items.map((it: any) => it.item_id)).size !== items.length
  ) {
    return { kind: "partial" };
  }
  const rec = await readOrder(deps, txnId);
  if (!rec || isRefundTombstone(rec)) return { kind: "unmatched", found: rec };
  // Strict equality with a positive integer also rejects an absent or
  // non-number `lines`, so no separate type check is needed. With the ids
  // distinct, this makes the distinct count equal `lines` as well. It
  // assumes the paid transaction's `items` and the lines an adjustment's
  // `item_id`s name (`details.line_items`) correspond one to one. Paddle
  // doesn't promise that; it is probe-contingent (ops §3.5a).
  if (items.length !== rec.lines) return { kind: "partial" };
  return { kind: "full", rec };
}

async function revoke(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any,
  deps: IssuanceDeps,
  nowMs: number,
  fallbackRef: string,
): Promise<EventOutcome> {
  const data = payload?.data;
  const { action, status, type } = data ?? {};
  // First match wins, in this order. An undocumented enum value is schema
  // drift, never a decision.
  if (!ADJ_ACTIONS.has(action) || !ADJ_STATUSES.has(status) || !ADJ_TYPES.has(type)) {
    return "dropped";
  }
  const txnId = txnIdOf(payload.event_type, data);
  if (!txnId) return "dropped";
  const ref = typeof data?.id === "string" && ADJ_ID.test(data.id) ? data.id : fallbackRef;
  const notice = (n: NoticeStage): Notice => ({ notice: n, ref, txnId });

  if (status === "pending_approval" || status === "rejected") return "settled";
  // A reversal never re-revokes, whatever the action: a won dispute is
  // restored by hand (ops §7).
  if (status === "reversed") return notice("adjustment-reversed");
  if (status !== "approved") return "dropped";
  // Approved. Partials keep the license and leave a notice (Bryan, 2026-10-18):
  // an automatic revoke-at-full needs an accumulator KV cannot keep safely.
  // A refund or credit is full by its top-level `type`, or by its items when
  // they cover every line of the order (`itemsCoverEveryLine`, #2658).
  // The item path needs the ledger record to decide, so it reads it here,
  // before the decision, and hands it on to the revoke below instead of a
  // second read. Revoking here tombstones the UPDATE entitlement only; the
  // run license the buyer holds keeps working, as the Terms say.
  let full = false;
  let known: LedgerRecord | null = null;
  switch (action) {
    case "refund":
    case "credit":
      if (type !== "full") {
        const v = await itemsCoverEveryLine(data, deps, txnId);
        if (v.kind === "partial") {
          return notice(action === "refund" ? "refund-partial" : "credit-partial");
        }
        // The items say every line was refunded whole, but the order has no
        // ledger record (or only a refund tombstone), so there is no `lines`
        // to count against. Either the refund beat `transaction.completed`,
        // or no purchase will ever write a record: `issue()` writes none on
        // its dropped and ignored paths, and a §1a hand-issued license has
        // none. Fail closed at once (`revokeUnmatched`). Every order in this
        // one-price store has `lines` = 1, so the tombstone is right for
        // every reachable case: a dropped or ignored sale never mints; a §1a
        // hand-issued license is untouched and the operator revokes it by
        // hand; a purchase that lands later is blocked rather than minting a
        // key for a refunded order. A genuinely partial refund of a
        // multi-line order (unreachable with one price) would wrongly block
        // the buyer, but the operator is alerted and can undo the tombstone
        // and mint by hand (ops §7).
        if (v.kind === "unmatched") {
          await revokeUnmatched(deps, txnId, nowMs, v.found);
          return notice(UNMATCHED_STAGE[action as RevokingAction]);
        }
        known = v.rec;
      }
      full = true;
      break;
    case "chargeback":
      full = true;
      break;
    case "chargeback_warning":
    case "chargeback_warning_reverse":
      return "settled";
    case "chargeback_reverse":
      return notice("chargeback-reverse");
    case "credit_reverse":
      return notice("credit-reverse");
  }
  if (!full) return "dropped";

  // `known` is never a tombstone: the item path routes those above. The
  // recheck narrows (does not close) the window in which a purchase lands
  // between this read and the tombstone write; the `txnlic:` sweep in
  // `revokeUnmatched` and the notice cover the rest (#2245's bound).
  const rec = known ?? (await readOrder(deps, txnId)) ?? (await readOrder(deps, txnId));
  if (rec && !isRefundTombstone(rec)) return applyRefund(rec, deps);
  await revokeUnmatched(deps, txnId, nowMs, rec);
  return notice(UNMATCHED_STAGE[action as RevokingAction]);
}

/** The ledger record for a refund whose order has no record: `refunded: true`
 * with empty licenseId/email, so a later `transaction.completed` re-drives as
 * `duplicate` and mints nothing. Written only by `revokeUnmatched` (#2673). */
function refundTombstone(txnId: string, nowMs: number): LedgerRecord {
  return {
    orderId: txnId,
    licenseId: "",
    email: "",
    type: "personal",
    createdAt: new Date(nowMs).toISOString(),
    updateWindowEnd: null,
    emailSent: true,
    refunded: true,
  };
}

// ---------------------------------------------------------------------------
// Pure request handler.
// ---------------------------------------------------------------------------

function jsonResponse(status: number): Response {
  return new Response(JSON.stringify({ ok: status < 400 }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A `dropped` record's ref is normally the `event_id`, but a non-JSON or
 * `event_id`-less payload has none. Fall back to a digest of the signed body,
 * which a replay reproduces, so the record stays idempotent. */
async function bodyRef(rawBody: string): Promise<string> {
  const d = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  return `body_${[...new Uint8Array(d).subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function handleIssuance(request: Request, deps: IssuanceDeps): Promise<Response> {
  const nowMs = deps.now();
  const ts = Math.floor(nowMs / 1000);
  const reply = (status: number, result: ResultKind, extra?: Failure | Notice): Response => {
    const entry: LogEntry = { result, ts };
    if (extra && "stage" in extra) {
      entry.stage = extra.stage;
      if (extra.status !== undefined) entry.status = extra.status;
    }
    if (extra && "notice" in extra) {
      entry.notice = extra.notice;
      entry.ref = extra.ref;
    }
    deps.log?.(entry);
    return jsonResponse(status);
  };
  try {
    if (request.method !== "POST") return reply(405, "rejected");
    if (!deps.webhookSecret) return reply(503, "error", { stage: "config" });

    const declaredLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      return reply(400, "rejected");
    }
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) return reply(400, "rejected");

    const sigHeader = request.headers.get("paddle-signature");
    if (!sigHeader) return reply(400, "rejected");
    const ok = await verifyPaddleSignature(
      sigHeader,
      rawBody,
      deps.webhookSecret,
      nowMs,
      deps.tolerance ?? {
        pastS: TIMESTAMP_PAST_TOLERANCE_S,
        futureS: TIMESTAMP_FUTURE_TOLERANCE_S,
      },
    );
    if (!ok) return reply(401, "rejected");

    // Every notice (a drop included) leaves a durable record BEFORE the 200
    // reply, because Paddle will not retry a 200 and the alert is best-effort.
    // A failed write is a 500 (alertable), so Paddle retries; the put is
    // idempotent. Ids only, no PII. `eventId` is the event's ref (an `evt_…` id,
    // or the `body_…` digest), which the operator needs to find the
    // notification to replay and to key an `ack:`.
    //
    // Then NOTICE_POLICY decides the marker: an unmarked notice (a drop, an
    // ignored $0 order) stays replayable so a replay after the operator fixes
    // the cause still works. `evtKey` is absent only before the event id is
    // known, where the only notice is a drop (unmarked).
    const settleNotice = async (
      n: Notice,
      eventType: unknown,
      eventId: string,
      evtKey?: string,
    ): Promise<Response> => {
      const policy = NOTICE_POLICY[n.notice];
      // Fail safe, never a silent skip: a marked notice settled without its
      // marker would answer `noticed` and then re-run on every redelivery. The
      // throw is a 500 (`unexpected`, not alerted in-band), so the event stays
      // unmarked, Paddle retries, and the daily check lists it if it never lands.
      if (policy.marked && !evtKey) throw new Error("a marked notice needs its event key");
      try {
        await deps.ledgerKv.put(
          noticeKeyOf(deps.isTest, n.notice, n.ref),
          JSON.stringify({
            stage: n.notice,
            ...(n.txnId ? { txnId: n.txnId } : {}),
            eventId,
            eventType: typeof eventType === "string" ? eventType : null,
            at: new Date(nowMs).toISOString(),
          }),
        );
      } catch {
        return reply(500, "error", { stage: "notice-write" });
      }
      if (policy.marked && evtKey) {
        await deps.ledgerKv.put(evtKey, "done", { expirationTtl: EVENT_TTL_S });
      }
      return reply(200, policy.result, n);
    };
    const drop = (ref: string, eventType: unknown, txnId?: string | null): Promise<Response> =>
      settleNotice({ notice: "dropped", ref, ...(txnId ? { txnId } : {}) }, eventType, ref);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return drop(await bodyRef(rawBody), null);
    }
    const eventType = payload?.event_type;
    const eventId = payload?.event_id;
    if (typeof eventId !== "string" || eventId === "") {
      return drop(await bodyRef(rawBody), eventType);
    }
    const eventRef = EVT_ID.test(eventId) ? eventId : await bodyRef(rawBody);
    if (typeof eventType !== "string") return drop(eventRef, eventType);

    // eventRef, not the raw id: an id outside the documented shape could be
    // long enough to exceed KV's key limit and 500 on every retry.
    const evtKey = evtKeyOf(deps.isTest, eventRef);
    if ((await deps.ledgerKv.get(evtKey)) === "done") return reply(200, "duplicate");

    let outcome: EventOutcome;
    if (eventType === "transaction.completed") {
      outcome = await issue(payload.data, deps, nowMs);
    } else if (eventType === "adjustment.created" || eventType === "adjustment.updated") {
      outcome = await revoke(payload, deps, nowMs, eventRef);
    } else if (eventType === "api_key.expiring" || eventType === "api_key.expired") {
      const id = payload?.data?.id;
      outcome = {
        notice: "api-key-expiry",
        ref: typeof id === "string" && APIKEY_ID.test(id) ? id : eventRef,
      };
    } else {
      await deps.ledgerKv.put(evtKey, "done", { expirationTtl: EVENT_TTL_S });
      return reply(200, "ignored");
    }

    // Notice before Failure: both are objects, and a Notice routed to the
    // Failure arm would reply 500 to an event that needs no retry.
    if (typeof outcome !== "string" && "notice" in outcome) {
      return settleNotice(outcome, eventType, eventRef, evtKey);
    }
    if (typeof outcome !== "string") return reply(500, "error", outcome);
    if (outcome === "dropped") return drop(eventRef, eventType, txnIdOf(eventType, payload.data));

    if (
      outcome === "issued" ||
      outcome === "duplicate" ||
      outcome === "revoked" ||
      outcome === "settled"
    ) {
      await deps.ledgerKv.put(evtKey, "done", { expirationTtl: EVENT_TTL_S });
    }
    return reply(200, outcome);
  } catch (err) {
    return reply(500, "error", {
      stage: err instanceof LedgerCorruptError ? "ledger" : "unexpected",
    });
  }
}

// ---------------------------------------------------------------------------
// Cloudflare entry point — wires real bindings. Config failures fail closed.
// ---------------------------------------------------------------------------

interface WorkerEnv {
  PADDLE_WEBHOOK_SECRET: string;
  /** `pdl_live_apikey_…` / `pdl_sdbx_apikey_…`, scope `customer.read` (+ the
   *  notification read scopes for the scheduled delivery check). */
  PADDLE_API_KEY?: string;
  /** Comma-separated `pri_…` ids this Worker may mint for. REQUIRED. */
  PADDLE_PRICE_IDS?: string;
  /** `ntfset_…` id of this Worker's own notification destination. Read only by
   *  the daily delivery check, which alerts while it is unusable; never a
   *  webhook config guard. */
  PADDLE_NOTIFICATION_SETTING_ID?: string;
  /** Full ISO timestamp with a zone, ≤ 7 days ahead; REQUIRED on any Worker
   *  holding a `pdl_sdbx_` key (`sandboxSigningAllowed`). */
  SANDBOX_SIGNING_UNTIL?: string;
  TANDEM_PRIVATE_KEY: string; // PEM PKCS#8
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  /** Monitored inbox used as the license email's `reply_to` and named in its
   *  body. Keep in sync with TANDEM_SUPPORT_EMAIL in src/shared/constants.ts.
   *  REQUIRED: validated at the top of every request (see `supportEmailProblem`)
   *  and a bad value fails the Worker closed rather than emailing a buyer. */
  SUPPORT_EMAIL: string;
  TANDEM_ISSUANCE_ENV?: string; // "sandbox" | "production" (default production)
  LICENSE_KV: KvNamespace; // SAME namespace the update Worker reads
  LEDGER_KV: KvNamespace & KvBulkGet; // issuance-owned; holds PII
  /** Private R2 bucket for the daily `LEDGER_KV` export (ops §6). Optional:
   *  without it the backup cron logs one line and does nothing, so a Worker
   *  deployed before the bucket exists (or the sandbox) stays quiet. */
  LEDGER_BACKUP?: R2BucketLike;
  /** Whole days of exports to keep; default `DEFAULT_BACKUP_RETENTION_DAYS`. */
  LEDGER_BACKUP_RETENTION_DAYS?: string;
  GRANDFATHER_EMAILS?: string; // comma/space-separated, optional
  /** Required with a `pdl_sdbx_` key: the only buyers a sandbox Worker mints for. */
  SANDBOX_BUYER_EMAILS?: string;
  /** Incoming-webhook URL (Slack/Discord/ntfy) for operator alerts. Required to
   *  be alerted about EMAIL failures — those can't go through Resend. */
  ALERT_WEBHOOK_URL?: string;
  /** Operator inbox for non-email-stage alerts, sent via Resend. */
  ALERT_EMAIL?: string;
}

// Isolate-scope caches, keyed on the raw env value: Workers reuse module state
// across requests on the same isolate, so the Ed25519 import and grandfather
// Set are built once per isolate (and rebuilt if a secret rotates). A failed
// key import is never cached — it re-attempts (and 503s) per request.
let signerCache: { pem: string; signBytes: SignBytes; keyId: string } | null = null;
let grandfatherCache: { raw: string; set: Set<string> } | null = null;

function emailSetOf(raw: string): Set<string> {
  return new Set(
    raw
      .split(/[,\s]+/)
      .map((e) => e.toLowerCase().trim())
      .filter(Boolean),
  );
}

function grandfatherSetOf(raw: string): Set<string> {
  if (grandfatherCache?.raw !== raw) grandfatherCache = { raw, set: emailSetOf(raw) };
  return grandfatherCache.set;
}

/**
 * Wrap the blob so no line exceeds `width` characters.
 *
 * This is delivery correctness, not cosmetics. A 484-character unbroken line is
 * what pushes a mail transfer agent to re-encode the body as quoted-printable,
 * whose soft line break (`=` at end of line) base64 reads as padding — silently
 * TRUNCATING the key.
 *
 * `width` is 72, deliberately **below** the quoted-printable line limit rather
 * than at it. QP's 76 counts the trailing `=` itself, so wrapping at exactly 76
 * still leaves lines an encoder wants to break. 72 is the long-standing safe
 * mail width and leaves headroom.
 *
 * Wrapping alone is not sufficient — see `licenseEmailText`, which also keeps
 * the body pure 7-bit ASCII so an encoder has no reason to reach for QP at all.
 * And even that is belt-and-braces: the receiving end repairs soft breaks
 * (`normalizePastedLicense`), and the `.license` attachment bypasses the body
 * entirely. Three independent defenses, because the failure is silent.
 *
 * Base64 ignores whitespace on decode, so the wrapped copy pastes back exactly
 * as issued. The cost is that double-tap-to-select-line on mobile no longer
 * grabs the whole key — acceptable now that the attachment is the primary path.
 */
export function wrapBlob(blob: string, width = 72): string {
  const lines: string[] = [];
  for (let i = 0; i < blob.length; i += width) lines.push(blob.slice(i, i + width));
  return lines.join("\n");
}

/**
 * Build the Resend attachment for the license.
 *
 * `content` must be base64 of the FILE'S BYTES. The blob is already base64
 * *text*, so it has to be base64-encoded a second time — passing the blob
 * straight through produces a file containing raw `{"metadata":…}` JSON, which
 * `activateLicense` rejects. `.license` is the extension the CLI and the runbook
 * already use (`tandem activate ./jane.license`).
 */
export function licenseAttachment(blob: string): { content: string; filename: string } {
  return { content: btoa(blob), filename: "tandem.license" };
}

/** What is wrong with `SUPPORT_EMAIL`, or `null` if nothing is. All of them fail
 *  the Worker closed; they are named separately because the operator-visible
 *  symptom differs (an unset value silently omits the support block from a paid
 *  customer's email, a placeholder prints `REPLACE_WITH_SUPPORT_INBOX` to them
 *  instead, a too-long one is a perfectly good address that would truncate the
 *  license key it is sent with, and so would one holding anything but printable
 *  ASCII, a control character included: the body must stay 7-bit or an MTA
 *  re-encodes it as quoted-printable). */
export type SupportEmailProblem =
  | "unset"
  | "placeholder"
  | "malformed"
  | "too-long"
  | "non-printable";

/** Placeholder shapes that actually occur here, not an invented list: the
 *  deploy template ships `SUPPORT_EMAIL = "REPLACE_WITH_SUPPORT_INBOX"` and
 *  `RESEND_FROM = "REPLACE_WITH_VERIFIED_SENDER"`, and the comment above the
 *  latter offers `Tandem <noreply@yourdomain.com>` as its example — the strings
 *  an operator can plausibly leave behind or half-edit. Matched against the raw
 *  value, so a display-name wrapper can't smuggle one past. Shared by BOTH
 *  config guards (hence the name): the two leftovers are the same two shapes,
 *  and a second regex would drift from this one. */
const CONFIG_PLACEHOLDER = /replace_with|yourdomain/i;

/** Longest value that still renders inside the body's line ceiling: the address
 *  gets its own line under a two-space indent, and `wrapBlob`'s 72 is the width
 *  below which no line invites an MTA to re-encode. Bounding it here is what
 *  giving it its own line was reaching for — that only caps the *sentence*, and
 *  a 70+ character value (the display-name form permitted below is exactly the
 *  long shape) pushes the rendered line back over 72, at which point QP's soft
 *  break silently truncates the base64 license key printed above it. A valid
 *  address is worth refusing when sending it is what breaks activation. */
const MAX_SUPPORT_EMAIL_LEN = 70;

/**
 * Validate the operator-configured support inbox.
 *
 * Deliberately NOT an RFC 5322 parser. It rejects the shapes a misconfiguration
 * actually produces — unset, whitespace, a leftover placeholder, a value with no
 * `@`, an empty local or domain part, embedded whitespace, a dotless domain, one
 * too long to wrap, anything but printable ASCII — and accepts everything else.
 * The checks run on the trimmed value, so callers must print and send
 * `supportEmailValue(raw)`, never `raw`: `.trim()` also strips Unicode spaces
 * such as U+00A0 and U+FEFF, which the body must not carry. The proof that the mailbox
 * exists and is read is the runbook's end-to-end send test; a stricter regex
 * here would only add ways to fail a valid address closed, which for this Worker
 * means refusing sales.
 *
 * A `Name <addr@example.com>` wrapper is accepted because `RESEND_FROM`'s
 * documented example uses exactly that form, so an operator copying its shape
 * across is a likely and legitimate configuration — not a defect to 503 on.
 */
export function supportEmailProblem(raw: string | undefined | null): SupportEmailProblem | null {
  const value = (raw ?? "").trim();
  if (value === "") return "unset";
  if (CONFIG_PLACEHOLDER.test(value)) return "placeholder";
  const wrapped = /^[^<>]*<([^<>]*)>$/.exec(value);
  const address = (wrapped ? wrapped[1] : value).trim();
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(address)) return "malformed";
  if (value.length > MAX_SUPPORT_EMAIL_LEN) return "too-long";
  // Printable ASCII only: space (0x20) through tilde (0x7e).
  if (/[^ -~]/.test(value)) return "non-printable";
  return null;
}

/** The `SUPPORT_EMAIL` value as validated: what the email prints and what
 *  `reply_to` carries. */
export function supportEmailValue(raw: string | undefined | null): string {
  return (raw ?? "").trim();
}

/** Everything `supportEmailProblem` can find in a value that is NOT printed in
 *  the email body. The one divergence is deliberate — see below. */
export type ResendFromProblem = Exclude<SupportEmailProblem, "too-long" | "non-printable">;

/**
 * Validate the operator-configured Resend sender.
 *
 * The same checks as `supportEmailProblem`, with `"too-long"` and
 * `"non-printable"` mapped to `null`, and deliberately NOT a second regex: the two vars carry the same two
 * leftovers and a copy would drift.
 *
 * WHY THE LENGTH DIVERGES. `MAX_SUPPORT_EMAIL_LEN` exists because
 * `SUPPORT_EMAIL` is PRINTED in the email body, on its own line beneath the
 * wrapped base64 key: push that line past 72 columns and an MTA re-encodes the
 * body as quoted-printable, whose soft line break truncates the key.
 * `RESEND_FROM` is a header, never rendered into the body, so the cap buys
 * nothing there and would 503 a perfectly legal
 * `Long Display Name <noreply@…>` — refusing every sale over a value that
 * works. The printable-ASCII rule is mapped away for the same reason: it guards
 * the body, and a header may carry an encoded non-ASCII display name. This
 * keeps `RESEND_FROM` exactly as permissive as before the rule existed; whether
 * Resend accepts a non-ASCII ADDRESS is untested.
 */
export function resendFromProblem(raw: string | undefined | null): ResendFromProblem | null {
  const problem = supportEmailProblem(raw);
  return problem === "too-long" || problem === "non-printable" ? null : problem;
}

/** Paddle API host from the key prefix; null for a missing, legacy-format or
 *  unrecognised key. */
export function paddleApiBase(key: string | undefined): string | null {
  if (!key) return null;
  if (key.startsWith("pdl_sdbx_")) return "https://sandbox-api.paddle.com";
  if (key.startsWith("pdl_live_")) return "https://api.paddle.com";
  return null;
}

/** `PADDLE_PRICE_IDS` → ids, or null when any entry is malformed or none is
 *  given. Empty entries (a trailing or doubled comma) are ignored. */
export function parsePriceIds(raw: string | undefined): string[] | null {
  const ids = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (ids.length === 0 || ids.some((s) => !/^pri_[a-z0-9]+$/.test(s))) return null;
  return ids;
}

const SANDBOX_MAX_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/** True when `SANDBOX_SIGNING_UNTIL` permits signing at `nowMs`: a full ISO
 *  timestamp with a zone (`2026-10-24T00:00:00Z`), not past, at most 7 days
 *  ahead. A date-only value is refused: it parses as UTC midnight, so the
 *  operator's "until today" would already have expired. */
export function sandboxSigningAllowed(raw: string | undefined, nowMs: number): boolean {
  if (!raw || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    return false;
  }
  const until = Date.parse(raw);
  if (!Number.isFinite(until)) return false;
  return until >= nowMs && until - nowMs <= SANDBOX_MAX_AHEAD_MS;
}

async function lookupViaPaddle(
  apiKey: string,
  base: string,
  customerId: string,
): Promise<CustomerLookup> {
  try {
    const resp = await fetch(`${base}/customers/${encodeURIComponent(customerId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!resp.ok) return { ok: false, status: resp.status };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json: any = await resp.json();
    // Only the email: a license carries no name (docs/licensing-operations.md §0,
    // decision 2), so the Paddle name is never read even though checkout asks for it.
    return { ok: true, email: json?.data?.email };
  } catch {
    // A network error or an unparseable 200 body: retryable (`paddle-api`).
    return { ok: false };
  }
}

async function sendViaResend(env: WorkerEnv, to: string, blob: string) {
  // Not configured counts as a delivery failure so the event stays retryable
  // (the handler's 500 path logs it) rather than silently dropping a paid
  // customer's license. RESEND_FROM is belt-and-braces here — the fetch handler
  // now 503s on an unset/placeholder/malformed value BEFORE anything is minted
  // — but RESEND_API_KEY is a *secret*, deliberately unvalidated up front, and
  // an unset one still needs to land as the alertable `stage: "email"`.
  if (!env.RESEND_API_KEY || !env.RESEND_FROM) return { ok: false };
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.RESEND_FROM,
        to,
        // A buyer whose activation fails needs somewhere to write that isn't the
        // public issue tracker — the natural instinct is to paste the key, and
        // the key carries their own email address. `RESEND_FROM` is a noreply
        // address, so without this there is no inbound channel at all. It used
        // to be conditional, which made a missing var invisible; the fetch
        // handler now validates it up front, so it is unconditional here.
        reply_to: supportEmailValue(env.SUPPORT_EMAIL),
        subject: "Your Tandem license",
        text: licenseEmailText(blob, supportEmailValue(env.SUPPORT_EMAIL)),
        attachments: [licenseAttachment(blob)],
      }),
    });
    // Carry the upstream status into the error log (`stage: "email"`) — a 422
    // (unverified sender domain) vs 401 (bad key) vs 429 (rate limit) is the
    // difference between a five-minute fix and a blind redeploy loop.
    return { ok: resp.ok, status: resp.status };
  } catch {
    return { ok: false };
  }
}

/**
 * The plain-text license email.
 *
 * Deliberately pure 7-bit ASCII — no em dashes, no smart quotes, no accented
 * characters. A single non-ASCII byte anywhere in the body is enough for a mail
 * transfer agent to re-encode the whole thing as quoted-printable, and QP's soft
 * line breaks are the one transformation that silently truncates a base64
 * license key. The buyer's name used to be the one exception; it is no longer
 * greeted by name (a license carries no name), so the whole body is ASCII.
 */
export function licenseEmailText(blob: string, supportEmail: string): string {
  return [
    "Hello,",
    "",
    "Thank you for buying Tandem. Your license is attached as",
    "tandem.license, and is also printed below.",
    "",
    // The CLI route is offered to npm installs only: the desktop bundle ships
    // no `tandem` command, and an npm CLI writes into its own app-data
    // directory, so a desktop buyer would see "activated" and stay unlicensed.
    // SettingsLicenseTab.svelte hides the same clause on desktop.
    "To activate, open Tandem -> Settings -> License and paste the key",
    "below. If you installed Tandem with npm, you can instead run",
    "`tandem activate ./tandem.license`, pointing at the attached file.",
    "",
    // Wrapped so an MTA doesn't re-encode the body as quoted-printable and
    // truncate the key. Base64 ignores the line breaks on paste.
    wrapBlob(blob),
    "",
    "Keep this email - it's your proof of purchase, and it lets you",
    "re-activate Tandem whenever you need to. Your license never",
    "expires, and it includes all future updates. There is no guarantee",
    "that future updates will be released.",
    "",
    "Please don't post the key publicly - it contains your email",
    "address.",
    "",
    // No "reply here": a reply would quote the key printed above into the
    // support inbox. `reply_to` still points there on purpose, as the inbound
    // channel when RESEND_FROM is a no-reply address, so this only stops
    // inviting it.
    "If activation gives you any trouble, write to:",
    // Its own line: the address is operator-configured and interpolating it
    // mid-sentence made this line's length unbounded (85 chars with a short
    // address, and the whole point of the 72 ceiling is that no line invites an
    // MTA to re-encode).
    `  ${supportEmail}`,
    "",
    // Paddle is the merchant of record, and its seller handbook asks for the
    // Terms, the Refund Policy and its own buyer-support site to be linked.
    // The two tandem.ink pages must be live before a live Worker sends this.
    "Your order was processed by Paddle, which handles payment, receipts",
    "and refunds. For anything about the payment itself:",
    `  ${PADDLE_BUYER_SUPPORT_URL}`,
    "",
    // Pre-1.0 window on /refunds: after the first 14 days a pre-1.0 buyer
    // writes to the support address printed earlier, not Paddle, whose buyer
    // support may apply its default 14 days. Removed at the v1.0.0 release
    // step (.claude/skills/release/SKILL.md, step 7).
    "Bought before Tandem 1.0? Your refund window is longer. After the",
    "first 14 days, write to the support address given earlier, not Paddle.",
    "",
    `Terms of sale: ${TERMS_URL}`,
    `Refund policy: ${REFUND_POLICY_URL}`,
    "",
    "-- Bryan Kolb",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Operator alerting.
//
// `wrangler tail` is a debugging tool, not an alert: no history, no thresholds,
// no notification, and it dies with the terminal session. Cloudflare offers
// nothing free that emails on a log condition. So the alert is raised in-band,
// from the same log entry the handler already produces.
//
// Worth waking someone for (exact set in `isAlertable`):
//   - `dropped`  — a payload we couldn't fulfil. A paid sale may be behind it.
//   - `noticed`  — an adjustment or API-key event a human must act on.
//   - `ignored` with a `free-*` notice — a $0 order from an unlisted address
//     (or with the list empty): a beta tester may be waiting (#2350).
//   - `stage:"email"` — the license was minted but not delivered.
//   - `paddle-api*` / `notice-write` — a sale is waiting on Paddle or on KV.
//   - the `config*` stages — the Worker is 503ing every webhook, so no sale can
//     complete at all. These are the only ones raised before signature
//     verification; see `isAlertable` for that bound.
//   - `delivery-check`, raised by the daily cron, not by a webhook.
//
// CRITICAL: the email-stage alert must NOT go through Resend, which is the thing
// that just failed. It degrades to ALERT_WEBHOOK_URL (any incoming-webhook
// endpoint — Slack, Discord, ntfy). If only one channel is configured, an
// email-stage alert with no webhook is deliberately dropped rather than sent
// through the broken path, and says so in the log.
// ---------------------------------------------------------------------------

/** Best-effort per-isolate throttle. Paddle retries a failing delivery up to 60
 *  times over 3 days;
 *  without this a single misconfiguration emits an alert per retry per order.
 *  Isolates are short-lived, so this narrows the storm rather than eliminating
 *  it — which is the right trade for an alert you must not miss entirely.
 *
 *  LEASE, THEN CONFIRM (#2710). A claim holds the key for `ALERT_RETRY_MS`
 *  only; a DELIVERED send (either channel) then extends it to
 *  `ALERT_THROTTLE_MS` from the claim. A failed, thrown or runtime-cancelled
 *  send does nothing, so the lease lapses and the next event retries a minute
 *  later. The old shape took the five-minute slot before the send, so a send
 *  the runtime cancelled (a `waitUntil` that never settles) silenced the next
 *  alert for five minutes — and a release step after the send cannot fix that,
 *  because a cancelled task never reaches it. The lease must stay longer than
 *  the worst-case send (two fetches of `alertFetchTimeoutMs` each), or a second
 *  event could start a parallel send. While both channels are down that is one
 *  attempt per minute per isolate per key, not one per five. The same
 *  mechanism, duplicated on purpose, is in the update Worker. */
const ALERT_THROTTLE_MS = 5 * 60 * 1000;
const ALERT_RETRY_MS = 60 * 1000;
let alertFetchTimeoutMs = 5_000;
const alertSlots = new Map<string, { until: number; token: number }>();
/** Never reset, not even by `_resetAlertThrottleForTests`: tokens must stay
 *  unique for the isolate's life. A timestamp would not do — the Workers
 *  clock is frozen within a request, so two claims can read the same time. */
let alertSeq = 0;

/** Take the key's lease, or null while a lease or a confirmed slot holds it. */
function claimAlert(key: string, nowMs: number): number | null {
  const slot = alertSlots.get(key);
  if (slot !== undefined && nowMs < slot.until) return null;
  alertSeq += 1;
  alertSlots.set(key, { until: nowMs + ALERT_RETRY_MS, token: alertSeq });
  return alertSeq;
}

/** After a delivered send: hold the key for the full window from the claim.
 *  A no-op if a later claim has replaced this one (its lease lapsed and
 *  another send started), so a slow send cannot shorten or clobber that
 *  claim's slot. */
function confirmAlert(key: string, token: number, claimAtMs: number): void {
  const slot = alertSlots.get(key);
  if (slot?.token === token) alertSlots.set(key, { until: claimAtMs + ALERT_THROTTLE_MS, token });
}

/** Test-only: clear the throttle so each case starts from a clean isolate.
 *  Without this the second test to provoke a given result is silently
 *  suppressed, and any "does not alert" assertion passes vacuously. Leaves
 *  `alertSeq` alone on purpose (see there). */
export function _resetAlertThrottleForTests(): void {
  alertSlots.clear();
}

/** Test-only: the per-fetch alert timeout. Omit the argument to restore 5 s. */
export function _setAlertFetchTimeoutForTests(ms = 5_000): void {
  alertFetchTimeoutMs = ms;
}

/** ntfy turns a body over 4,096 bytes into an attachment, which the phone
 *  shows as a file rather than the text. */
const NTFY_BODY_MAX_BYTES = 3_900;
const TRUNCATED_MARKER = "\n[truncated]";

/** `text` cut to at most `maxBytes` UTF-8 bytes, marker included, on a
 *  character boundary. Unchanged when it already fits. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= maxBytes) return text;
  const budget = maxBytes - enc.encode(TRUNCATED_MARKER).length;
  let used = 0;
  let out = "";
  for (const ch of text) {
    const n = enc.encode(ch).length;
    if (used + n > budget) break;
    used += n;
    out += ch;
  }
  return out + TRUNCATED_MARKER;
}

/** The webhook request for `body`. ntfy.sh shows a JSON body as raw JSON, so
 *  for that host the alert goes as plain text with a `Title` header. Every
 *  other host (Slack, Discord, a self-hosted ntfy) keeps `{"text": ...}`.
 *  `new URL` can throw on a malformed secret; the caller's try covers it. */
export function webhookRequest(webhookUrl: string, title: string, body: string): RequestInit {
  if (new URL(webhookUrl).hostname === "ntfy.sh") {
    return {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        // Header values must be ASCII; every title here is built from enums.
        Title: title.replace(/[^\x20-\x7e]/g, "?"),
      },
      body: truncateUtf8(body, NTFY_BODY_MAX_BYTES),
    };
  }
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: body }),
  };
}

/**
 * The stages that mean "the Worker is misconfigured and refusing every
 * webhook". ENUMERATED, not prefix-matched: `stage?.startsWith("config")`
 * would silently adopt every future stage that happens to start with those six
 * characters. One list, read by both `alertBody` and `isAlertable`, so the two
 * cannot disagree about what counts as a config failure.
 */
const CONFIG_STAGES: readonly FailStage[] = [
  "config",
  "config-support-email",
  "config-resend-from",
  "config-paddle-api-key",
  "config-price-ids",
  "config-env-mismatch",
  "config-sandbox-until",
  "config-sandbox-buyers",
];

function isConfigStage(stage: FailStage | undefined): boolean {
  return stage !== undefined && CONFIG_STAGES.includes(stage);
}

/** Exported so a test can pin the two `-partial` texts to the ops §7 bullet
 *  they name: an older order's FULL dashboard refund also lands here, and a
 *  straight hand revoke there writes no tombstone when the order has no record
 *  (#2682). */
export const NOTICE_TEXT: Record<NoticeStage, string> = {
  "api-key-expiry": "The Paddle API key is expiring or has expired; replace it before sales fail",
  "refund-partial":
    'A refund was approved that the Worker could not read as full, so the license was kept. It may be a full refund of an older order: follow ops §7 "What a refund through Paddle does to the key"',
  "credit-partial":
    'A credit was approved that the Worker could not read as full, so the license was kept. It may be a full credit of an older order: follow ops §7 "What a refund through Paddle does to the key"',
  "refund-unmatched":
    "A full refund was approved for an order the ledger had no record of, or only a refund tombstone; the tombstone now blocks any later mint, and every license in the txnlic: index was revoked. Check for a §1a script-issued or dropped sale, revoke a hand-issued license by hand, and, if the refund was full only by its items and Paddle shows it was partial, restore it (ops §7, An -unmatched notice)",
  "credit-unmatched":
    "A full credit was approved for an order the ledger had no record of, or only a refund tombstone; the tombstone now blocks any later mint, and every license in the txnlic: index was revoked. Check for a §1a script-issued or dropped sale, revoke a hand-issued license by hand, and, if the credit was full only by its items and Paddle shows it was partial, restore it (ops §7, An -unmatched notice)",
  "chargeback-unmatched":
    "A chargeback was approved for an order the ledger had no record of, or only a refund tombstone; the tombstone now blocks any later mint, and every license in the txnlic: index was revoked. Check for a §1a script-issued or dropped sale and revoke a hand-issued license by hand (ops §7, An -unmatched notice)",
  "credit-reverse":
    "A credit was reversed; restore the license by hand (or hand-sign one if it was never issued)",
  "chargeback-reverse":
    "A chargeback was reversed; restore the license by hand (or hand-sign one if it was never issued)",
  "adjustment-reversed":
    "An adjustment was reversed; restore the license by hand (or hand-sign one if it was never issued)",
  dropped: "A signed webhook event could not be fulfilled (a paid sale may be behind it)",
  "free-unlisted":
    "A $0 order came from an address not in GRANDFATHER_EMAILS, so nothing was issued: a beta tester may have checked out with another email, or a code leaked. There may be more than one: list the `notice:<mode>:free-unlisted:` keys (ops §1b step 4)",
  "free-list-empty":
    "A $0 order arrived while GRANDFATHER_EMAILS is empty, so nothing was issued: put the full list, then replay each `notice:<mode>:free-list-empty:` record (ops §1b step 4)",
};

const STAGE_TEXT: Partial<Record<FailStage, string>> = {
  email: "A license was minted but could NOT be emailed",
  "paddle-api": "The Paddle API could not be reached to look up a buyer; the sale is waiting",
  "paddle-api-auth":
    "The Paddle API key is expired or lacks customer.read; every sale fails until it is replaced",
  ledger:
    "A ledger record is corrupt; every retry for that order fails until the record is repaired by hand",
  "notice-write":
    "A notice or dropped-event record could not be written to LEDGER_KV; Paddle will retry the event",
  backup: "The daily LEDGER_KV backup to R2 did not complete; the ledger itself is untouched",
  "delivery-check":
    "The daily delivery check found failed Paddle notifications the Worker has no record of recovering, or an inactive destination (or could not run)",
};

/** Alert text. Carries the coarse result/stage — never an email, a license id,
 *  a webhook ref, or payload bytes, so an alert channel is not a PII sink. The
 *  one exception is the delivery check, which names how many notifications are
 *  unresolved and the first one's Paddle `ntf_`/`evt_` id: Paddle ids, no PII,
 *  and without them a new failure reads exactly like a standing one. */
function alertWhat(entry: LogEntry, freeOnly: boolean): string {
  if (isConfigStage(entry.stage)) {
    return "The Worker is refusing every webhook (misconfiguration) — no sale can complete";
  }
  if (freeOnly) {
    return "The daily delivery check found ignored $0 orders waiting in `notice:` records (a beta tester may have checked out with another email)";
  }
  if (entry.notice) return NOTICE_TEXT[entry.notice];
  if (entry.result === "dropped") return NOTICE_TEXT.dropped;
  return (
    (entry.stage && STAGE_TEXT[entry.stage]) ??
    "A webhook event could not be fulfilled (a paid sale may be behind it)"
  );
}

function alertTail(entry: LogEntry, check: boolean, freeOnly: boolean): string[] {
  // The backup is about no webhook at all, so neither tail below applies.
  if (entry.stage === "backup") {
    return [
      ...(entry.backupCause === "missing"
        ? [
            "Today's 04:00 UTC export does not exist. Possible causes:",
            "- the 04:00 run failed: look for an earlier stage=backup alert today, whose cause= says which step;",
            "- a deploy landed after 04:00 UTC today, or an erasure after 04:00 UTC deleted today's export (expected once);",
            "- the deployed config dropped the 0 4 * * * cron, or its string no longer matches (logs show cron-unrecognised);",
            "- the run was killed by a CPU or memory limit (no earlier alert, no backup-written log line).",
          ]
        : []),
      "No sale is affected. The newest export already in the bucket is the last good backup;",
      "see docs/licensing-operations.md §6 and the Worker's logs for this run.",
    ];
  }
  // The cron's own alert is about no particular delivery, so the retry tail
  // would mislead.
  if (check) {
    return [
      ...(freeOnly
        ? []
        : [
            "Check Paddle > Developer tools > Notifications and the destination, then reconcile:",
            "docs/licensing-operations.md §5.",
          ]),
      ...(entry.free
        ? [
            "Ignored $0 orders: list the `notice:<mode>:free-unlisted:` and `notice:<mode>:free-list-empty:` keys",
            "and follow docs/licensing-operations.md §1b step 4. A record clears itself when its replay issues; otherwise this repeats daily until it is deleted.",
          ]
        : []),
    ];
  }
  // Every notice is settled with a 200, so Paddle will not retry it.
  if (entry.result === "dropped" || entry.notice !== undefined) {
    return ["Paddle will not retry this; see the `notice:` keys in LEDGER_KV (ops §5)."];
  }
  return [
    "Paddle retries for up to 3 days (60 attempts), then marks the notification failed.",
    "Check Paddle > Developer tools > Notifications, replay after fixing, then reconcile:",
    "docs/licensing-operations.md §5.",
  ];
}

function alertBody(entry: LogEntry): string {
  const check = entry.stage === "delivery-check";
  const freeOnly = check && entry.causes?.length === 1 && entry.causes[0] === "free-notices";
  return [
    `Tandem license issuance: ${alertWhat(entry, freeOnly)}.`,
    `result=${entry.result} stage=${entry.stage ?? entry.notice ?? "-"} status=${entry.status ?? "-"}`,
    ...(check && entry.causes?.length ? [`causes=${entry.causes.join(",")}`] : []),
    ...(entry.backupCause ? [`cause=${entry.backupCause}`] : []),
    ...(check && entry.unresolved !== undefined
      ? [`unresolved=${entry.unresolved} first=${entry.ref ?? "-"}`]
      : []),
    ...(check && entry.free
      ? [`free_notices=${entry.free.count}${entry.free.more ? "+" : ""}`]
      : []),
    "",
    ...alertTail(entry, check, freeOnly),
  ].join("\n");
}

/** True when either channel delivered; the caller confirms its throttle claim
 *  only then. Can still reject (a throw from `alertBody`, or from reading
 *  `env`), and every caller handles that without confirming. */
async function sendOperatorAlert(env: WorkerEnv, entry: LogEntry): Promise<boolean> {
  const body = alertBody(entry);
  // Resend is the thing that just failed — do not report an email failure
  // through it. `config-resend-from` joins it for a sharper reason: the
  // ALERT_EMAIL fallback below sends `from: env.RESEND_FROM`, so reporting a
  // broken RESEND_FROM through Resend uses the broken address and the alert
  // dies with the thing it is about. `config` and `config-support-email` leave
  // Resend perfectly usable.
  const resendIsSuspect = entry.stage === "email" || entry.stage === "config-resend-from";

  if (env.ALERT_WEBHOOK_URL) {
    try {
      const resp = await fetch(env.ALERT_WEBHOOK_URL, {
        ...webhookRequest(
          env.ALERT_WEBHOOK_URL,
          `Tandem issuance: ${entry.stage ?? entry.notice ?? entry.result}`,
          body,
        ),
        // Bounded, so a hung channel falls through to the next one well
        // inside the claim's lease.
        signal: AbortSignal.timeout(alertFetchTimeoutMs),
      });
      // A non-ok response counts as a failure, not a delivery. A retired Slack
      // webhook 404s rather than throwing, and treating that as success loses
      // the alert silently — in the one piece of code whose entire purpose is
      // to not be missed.
      if (resp.ok) return true;
    } catch {
      // fall through (a throw, a malformed URL, or the timeout)
    }
  }

  if (!resendIsSuspect && env.ALERT_EMAIL && env.RESEND_API_KEY && env.RESEND_FROM) {
    try {
      const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.RESEND_FROM,
          to: env.ALERT_EMAIL,
          subject: "[Tandem] license issuance needs attention",
          text: body,
        }),
        signal: AbortSignal.timeout(alertFetchTimeoutMs),
      });
      if (resp.ok) return true;
    } catch {
      // An alert that fails to send must never fail the webhook.
    }
  }

  // Both channels are exhausted, timed out, or the only viable one wasn't
  // configured. Say so in the log — otherwise the lease is held and nothing
  // records that the alert never landed.
  logUndeliverable(entry);
  return false;
}

/** The alert never landed. `threw` marks a send that rejected outright (it
 *  never reached the channel loop), so that case is not silent either. */
function logUndeliverable(entry: LogEntry, threw = false): void {
  console.log(
    JSON.stringify({
      result: "alert-undeliverable",
      ts: Math.floor(Date.now() / 1000),
      ...(entry.stage ? { stage: entry.stage } : {}),
      ...(threw ? { cause: "threw" } : {}),
    }),
  );
}

/**
 * Does this log entry warrant waking the operator?
 *
 * The `config*` stages come from `CONFIG_STAGES`, which is ENUMERATED
 * rather than prefix-matched for the reason stated there. The other rejected
 * shorthand is `result === "error"`, which sweeps in `unexpected` and
 * `blob-size` — transient failures that would storm the channel. `ledger` is
 * listed: it means a corrupt record, which fails every retry for that one order
 * until a human fixes it, so it is per-order rather than a storm. Every other
 * alertable outcome is reached only AFTER `verifyPaddleSignature`, which is why
 * a bad signature never alerts: a fresh header with a random `h1` costs an
 * outsider nothing, and an alert per request would drain the Resend quota that
 * delivers licenses. A wrong secret is caught by the daily delivery check.
 *
 * THE BOUND, written down because it is unusual: the config stages are the only
 * alertable class reachable BEFORE `verifyPaddleSignature` — every config guard
 * runs in `default.fetch`, ahead of the signature gate — so their volume is
 * bounded by inbound requests rather than by authenticated ones, against a
 * per-isolate throttle. That is acceptable only because they fire exactly while
 * the Worker is already refusing every sale, which is the thing you must not
 * miss. Do NOT move the guards behind verification to tighten it: that puts
 * `RESEND_FROM` back after the mint, which is the defect they exist to fix.
 */
export function isAlertable(entry: LogEntry): boolean {
  return (
    entry.result === "dropped" ||
    (entry.result === "error" &&
      (entry.stage === "email" ||
        entry.stage === "paddle-api" ||
        entry.stage === "paddle-api-auth" ||
        entry.stage === "notice-write" ||
        entry.stage === "ledger")) ||
    entry.notice !== undefined ||
    isConfigStage(entry.stage)
  );
}

/** Noticed/dropped throttle by ref, so two transactions never share a key.
 * The ignored-$0 notices (#2350) are the exception: they share ONE key per
 * stage, because anyone holding a leaked 100% code can make many distinct
 * transactions and a per-ref key would send an alert for each. Their records
 * are all written, and the daily delivery check reports any that remain, so a
 * swallowed alert is late by a day at most. */
export function alertThrottleKey(entry: LogEntry): string {
  if (entry.notice !== undefined && isIgnoredNotice(entry.notice)) {
    return `ignored:${entry.notice}`;
  }
  if (entry.result === "noticed" || entry.result === "dropped") {
    return `${entry.result}:${entry.notice ?? "-"}:${entry.ref ?? "-"}`;
  }
  return `${entry.result}:${entry.stage ?? "-"}`;
}

async function paddleGet(apiKey: string, url: string): Promise<unknown | null> {
  try {
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/** Test or live mode, read the same way by the webhook handler and the
 * delivery check, so the check looks up markers under the mode that wrote them. */
function isTestEnv(env: WorkerEnv): boolean {
  return (env.TANDEM_ISSUANCE_ENV ?? "production").toLowerCase() !== "production";
}

/** Paddle's list-notifications reference: "Notifications older than 90 days
 * aren't retained" (developer.paddle.com/api-reference/notifications/
 * list-notifications). One day short of that keeps the `from` bound inside what
 * the endpoint can return. */
const DELIVERY_CHECK_LOOKBACK_MS = 89 * 24 * 60 * 60 * 1000;
/** 2 pages of 150 rows at up to three KV reads each (`evt:`, `ack:`, `order:`)
 * is 900, plus one `list` per ignored-$0 notice stage (`countFreeNotices`) is
 * 902, under the Workers limit of 1,000 KV operations per invocation. More
 * pages than this alerts rather than reading as healthy. */
const DELIVERY_CHECK_PER_PAGE = 150;
const DELIVERY_CHECK_MAX_PAGES = 2;

/** The non-sale event types the Worker subscribes to, and so the only ones
 * allowed to age out with their `evt:` marker. A missing, unknown or renamed
 * type is judged like a sale: it stays unresolved until a marker, a ledger
 * record or an operator ack proves otherwise, so a schema change cannot
 * silently retire a failure. */
const AGEING_EVENT_TYPES: ReadonlySet<string> = new Set([
  "adjustment.created",
  "adjustment.updated",
  "api_key.expiring",
  "api_key.expired",
]);

/**
 * Whether a failed or `needs_retry` notification still needs a human.
 *
 * A replay creates a NEW notification and leaves the original `failed` forever
 * (#2244, U12), so "anything in the failed list" alerted daily after every
 * recovered failure. A failure counts as recovered when the Worker itself
 * recorded the outcome: the event's `evt:` completion marker, or, for a sale,
 * the permanent `order:` ledger record showing the email went out or the order
 * was refunded. An operator `ack:` key resolves any type: it is how a failure
 * the Worker can never resolve itself (a sale fulfilled by hand, a replay that
 * `issue()` ignored) stops repeating for 89 days. Everything the check cannot
 * prove recovered is `unresolved`, because a check that guesses healthy is
 * worse than none.
 *
 * `ignored` is the one exception: a known non-sale event (`AGEING_EVENT_TYPES`)
 * older than `EVENT_TTL_S` may have outlived its marker, so it is no longer
 * evaluated (accepted as #2340; the §5b reconcile is the backstop). A sale
 * never ages out this way, because its ledger record is permanent.
 */
async function notificationState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  note: any,
  ledgerKv: KvNamespace,
  isTest: boolean,
  nowMs: number,
): Promise<"resolved" | "unresolved" | "ignored"> {
  try {
    const payload = note?.payload;
    if (typeof payload !== "object" || payload === null) return "unresolved";
    const ages = AGEING_EVENT_TYPES.has(payload.event_type);
    if (ages) {
      const occurredMs = typeof note.occurred_at === "string" ? Date.parse(note.occurred_at) : NaN;
      if (!Number.isFinite(occurredMs)) return "unresolved";
      if (nowMs - occurredMs > EVENT_TTL_S * 1000) return "ignored";
    }
    const eventId = payload.event_id;
    if (typeof eventId !== "string" || !EVT_ID.test(eventId)) return "unresolved";
    if ((await ledgerKv.get(evtKeyOf(isTest, eventId))) === "done") return "resolved";
    if ((await ledgerKv.get(ackKeyOf(isTest, eventId))) !== null) return "resolved";
    if (!ages) {
      const txnId = payload.data?.id;
      if (typeof txnId !== "string" || !TXN_ID.test(txnId)) return "unresolved";
      const raw = await ledgerKv.get(orderKeyOf(isTest, txnId));
      if (raw !== null) {
        const rec = JSON.parse(raw);
        if (rec?.emailSent === true || rec?.refunded === true) return "resolved";
      }
    }
    return "unresolved";
  } catch {
    // A KV read that throws (including the per-invocation limit) or a record
    // that will not parse proves nothing, so it fails toward the alert.
    return "unresolved";
  }
}

/** Every failed or `needs_retry` notification in the lookback, or null when
 * the list could not be read completely. */
async function listFailedNotifications(
  apiKey: string,
  base: string,
  nowMs: number,
): Promise<unknown[] | null> {
  // The `status` filter's comma syntax was confirmed in the sandbox (#2244).
  // Built by hand rather than with URLSearchParams, which would encode that
  // comma. `from` and `per_page` come after `status`.
  const from = new Date(nowMs - DELIVERY_CHECK_LOOKBACK_MS).toISOString();
  let url =
    `${base}/notifications?status=failed,needs_retry` +
    `&from=${encodeURIComponent(from)}&per_page=${DELIVERY_CHECK_PER_PAGE}`;
  const notes: unknown[] = [];
  for (let page = 1; ; page++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body: any = await paddleGet(apiKey, url);
    const pagination = body?.meta?.pagination;
    if (!Array.isArray(body?.data) || typeof pagination?.has_more !== "boolean") return null;
    notes.push(...body.data);
    // `next` is "Always returned, even if `has_more` is `false`" (the same
    // list-notifications reference), so `has_more` decides.
    if (!pagination.has_more) return notes;
    if (page >= DELIVERY_CHECK_MAX_PAGES) return null;
    // The API key goes with every request, so never follow a link off Paddle.
    const next = pagination.next;
    if (typeof next !== "string" || !next.startsWith(`${base}/`)) return null;
    url = next;
  }
}

/** Daily delivery check. Signature failures never alert (see `isAlertable`),
 * so a webhook secret regenerated in Paddle without a matching `wrangler secret
 * put`, or a destination Paddle deactivated, would otherwise leave sales sitting
 * in Paddle's failed list with no signal. Authenticated by the Worker's own API
 * key, so no outsider can trigger it. Returns true when it raised an alert. */
export async function runDeliveryCheck(env: WorkerEnv, nowMs: number): Promise<boolean> {
  const base = paddleApiBase(env.PADDLE_API_KEY);
  // Every cause that applies is reported, so an operator fixing one sees
  // whether another is still behind the same alert.
  const causes: DeliveryCheckCause[] = [];
  let unresolved = 0;
  let firstRef: string | undefined;
  // Needs no Paddle key, so it runs whatever the key's state. A throw is the
  // check being unable to say, never zero records.
  const free = await countFreeNotices(env.LEDGER_KV, isTestEnv(env)).catch(() => {
    // `cannot-run` alone would read as a Paddle problem; say it was the KV list.
    console.log(
      JSON.stringify({
        result: "error",
        ts: Math.floor(nowMs / 1000),
        stage: "delivery-check",
        note: "free-notice-list-failed",
      }),
    );
    return null;
  });
  if (!base || !env.PADDLE_API_KEY) {
    causes.push("cannot-run"); // a check that cannot run must say so, or it reads as healthy
  } else {
    const notes = await listFailedNotifications(env.PADDLE_API_KEY, base, nowMs);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const settings: any = await paddleGet(env.PADDLE_API_KEY, `${base}/notification-settings`);
    // An API failure or an incomplete list alerts too, for the same reason; the
    // half that did load is still judged.
    if (notes === null || !Array.isArray(settings?.data)) causes.push("cannot-run");
    if (Array.isArray(settings?.data)) {
      if (!ourDestinationDeliversSales(settings.data, env.PADDLE_NOTIFICATION_SETTING_ID)) {
        causes.push("destination");
      }
    }
    if (notes !== null) {
      const isTest = isTestEnv(env);
      for (const note of notes) {
        if ((await notificationState(note, env.LEDGER_KV, isTest, nowMs)) !== "unresolved") {
          continue;
        }
        unresolved++;
        firstRef ??= firstRefOf(note);
      }
      if (unresolved > 0) causes.push("unresolved");
    }
  }
  if (free === null && !causes.includes("cannot-run")) causes.push("cannot-run");
  if (free !== null && free.count > 0) causes.push("free-notices");
  if (causes.length === 0) return false;
  return raiseDeliveryCheckAlert(env, nowMs, {
    causes,
    ...(unresolved > 0 ? { unresolved, ref: firstRef ?? "-" } : {}),
    ...(free?.count ? { free } : {}),
  });
}

/** Ignored-$0 `notice:` records still waiting for the operator (#2350). Paddle
 * got a 200 for each, so the failed-notification list never shows them; this
 * is what repeats their alert daily until an issuing replay clears them or the
 * operator deletes them. One list call per stage. A stage with more keys than
 * one page reports the page and `more`, not `cannot-run`: the check knows
 * there is work, it just cannot count it all. */
async function countFreeNotices(
  ledgerKv: KvNamespace,
  isTest: boolean,
): Promise<{ count: number; more: boolean }> {
  const pages = await Promise.all(
    IGNORED_NOTICE_STAGES.map((stage) => ledgerKv.list({ prefix: noticeKeyOf(isTest, stage, "") })),
  );
  return {
    count: pages.reduce((n, p) => n + p.keys.length, 0),
    more: pages.some((p) => !p.list_complete),
  };
}

/** The notification's own `ntf_` id, else its event's `evt_` id, so an alert
 * can tell a new failure from a standing one. Shape-checked: it reaches the
 * alert channel, which must carry Paddle ids only. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function firstRefOf(note: any): string {
  if (typeof note?.id === "string" && /^ntf_[a-z0-9]{1,64}$/.test(note.id)) return note.id;
  const evt = note?.payload?.event_id;
  return typeof evt === "string" && EVT_ID.test(evt) ? evt : "-";
}

const NTFSET_ID = /^ntfset_[a-z0-9]{1,64}$/;

/**
 * Whether THIS Worker's own notification destination would deliver a sale.
 *
 * The destination is pinned by `PADDLE_NOTIFICATION_SETTING_ID`, because "some
 * healthy destination exists" stays green while ours is deactivated beside an
 * unrelated one. An unset, malformed or placeholder id fails closed: the check
 * alerts rather than skipping, since a check that cannot say which destination
 * is ours cannot say sales are arriving. The id is what identifies our entry,
 * so the destination URL is not matched (the Worker does not know its own
 * public URL). An entry whose URL was edited to point elsewhere therefore
 * still passes here; if that address answers 200, Paddle records no failure
 * either, and only the ops §5b reconcile (sales with no ledger record) sees it.
 *
 * Shape from Paddle's list-notification-settings reference
 * (developer.paddle.com/api-reference/notification-settings/
 * list-notification-settings): `id` is `ntfset_…`, `active` is a boolean,
 * `type` is `url` or `email`, `traffic_source` is `platform`, `simulation` or
 * `all` ("whether Paddle should deliver real platform events, simulation events
 * or both"), and `subscribed_events` is an array of objects whose `name` is
 * the event type. A `simulation`-only destination receives no real sale, so
 * its failed list staying empty proves nothing. `active` must be strictly
 * `true`: a missing or drifted field must not read as healthy.
 */
function ourDestinationDeliversSales(destinations: unknown[], settingId: unknown): boolean {
  if (typeof settingId !== "string" || !NTFSET_ID.test(settingId)) return false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d: any = destinations.find((x: any) => x?.id === settingId);
  return (
    d?.active === true &&
    d.type === "url" &&
    (d.traffic_source === "platform" || d.traffic_source === "all") &&
    Array.isArray(d.subscribed_events) &&
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    d.subscribed_events.some((e: any) => e?.name === "transaction.completed")
  );
}

/** Log and alert the cron's own entry. Alerts directly rather than via
 * isAlertable: this entry is never a webhook's. `bypassThrottle` is for the
 * path where the check itself threw: that alert is the only signal that the
 * check is broken, so a held lease or slot must not swallow it. A bypassing
 * send holds no claim, so it never confirms and cannot touch the holder's.
 * Returns whether an alert was raised (sent), not whether it was delivered. */
async function raiseDeliveryCheckAlert(
  env: WorkerEnv,
  nowMs: number,
  extra: Pick<LogEntry, "unresolved" | "ref" | "free"> & { causes: DeliveryCheckCause[] },
  bypassThrottle = false,
): Promise<boolean> {
  const entry: LogEntry = {
    result: "error",
    ts: Math.floor(nowMs / 1000),
    stage: "delivery-check",
    ...extra,
  };
  console.log(JSON.stringify(entry));
  // Claimed on the clock NOW, not at `nowMs`: the check may have spent up to
  // 903 KV/R2 operations since the cron started, and a claim dated then could
  // already be past its lease.
  const key = alertThrottleKey(entry);
  const claimAt = Date.now();
  const token = claimAlert(key, claimAt);
  if (token === null && !bypassThrottle) return false;
  // A throw propagates as before (the scheduled handler's catch alerts
  // cannot-run); it skips the confirm, so the lease just lapses.
  const delivered = await sendOperatorAlert(env, entry);
  if (delivered && token !== null) confirmAlert(key, token, claimAt);
  return true;
}

// ---------------------------------------------------------------------------
// Daily LEDGER_KV backup to a private R2 bucket (ops §6, #2662).
//
// Its own cron, so its own invocation: the delivery check already budgets 902
// of the 1,000 KV operations an invocation may make, and a KV failure there
// fails toward a delivery alert. Sharing one invocation would let a large
// ledger turn into false delivery alerts.
// ---------------------------------------------------------------------------

/** The two entries of `[triggers] crons` in wrangler.toml (a test reads the
 *  file). The backup cron runs the backup; every other cron, recognised or not,
 *  and a call with none, runs the delivery check, and an unrecognised one is
 *  logged. The delivery check also confirms today's export exists
 *  (`checkTodaysBackup`), which is what notices a backup cron that was dropped
 *  from a deploy, edited out of step with this constant, or killed mid-run. */
export const DELIVERY_CHECK_CRON = "0 13 * * *";
export const LEDGER_BACKUP_CRON = "0 4 * * *";
export const LEDGER_BACKUP_PREFIX = "ledger/";
/** Keep this many days of exports (today's included). /privacy promises that
 *  backups are deleted within 31 days, which is how an erased email leaves
 *  them: nothing edits an export by hand. Two things keep that true. This
 *  prune does it while the job works; the bucket's 29-day lifecycle rule
 *  (§6 "Create the bucket") does it when the job fails, since a failed
 *  export prunes nothing. The cap stops the var from promising longer
 *  retention than the rule and /privacy allow. */
export const DEFAULT_BACKUP_RETENTION_DAYS = 30;
const MAX_BACKUP_RETENTION_DAYS = 30;
const KV_BULK_GET_MAX = 100;
const R2_DELETE_MAX = 1000;
const DAY_MS = 86_400_000;
const BACKUP_KEY = /^ledger\/(\d{4})-(\d{2})-(\d{2})\.ndjson$/;

/** Which step failed. `export`: listing or reading LEDGER_KV; `write`: the R2
 *  put; `retention-config`: LEDGER_BACKUP_RETENTION_DAYS is not a whole number
 *  of days in range, so nothing was pruned; `prune`: listing or deleting old
 *  exports. From the delivery check's dead-man check: `missing`, today's export
 *  does not exist at 13:00 UTC; `unverified`, the check could not ask R2. No
 *  cause carries an error message, which could quote a value. */
export type BackupCause =
  | "export"
  | "write"
  | "retention-config"
  | "prune"
  | "missing"
  | "unverified";

export type BackupOutcome =
  | { status: "skipped" }
  | { status: "written"; key: string; records: number; bytes?: number; pruned: number }
  | { status: "failed"; cause: BackupCause; key?: string; records?: number };

/** `ledger/YYYY-MM-DD.ndjson` for the UTC day of `nowMs`, built from date
 *  components (never by parsing a date string). */
export function backupObjectKey(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${LEDGER_BACKUP_PREFIX}${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}.ndjson`;
}

/** The UTC day number (days since the epoch) an export key names, or null for
 *  anything that is not exactly an export key with a real calendar date. Null
 *  keys are never pruned: the job deletes only what it could have written. */
export function backupKeyDay(key: string): number | null {
  const m = BACKUP_KEY.exec(key);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  // Date.UTC rolls 2026-02-30 over to March 2; a key like that is not ours.
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    return null;
  }
  return ms / DAY_MS;
}

/** null when the var is set but not a whole number in 1..30: the caller then
 *  prunes nothing and alerts, rather than guessing how much history to drop. */
export function parseRetentionDays(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return DEFAULT_BACKUP_RETENTION_DAYS;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= 1 && n <= MAX_BACKUP_RETENTION_DAYS ? n : null;
}

/** A ledger value as stored in the export: a JSON object or array is embedded
 *  as JSON, anything else stays the raw string. Restoring is then lossless: a
 *  string goes back as-is, anything else through JSON.stringify. (Parsing
 *  scalars too would make the stored text `"5"` and `5` restore the same.) */
function exportValue(raw: string): unknown {
  try {
    const v: unknown = JSON.parse(raw);
    if (v !== null && typeof v === "object") return v;
  } catch {
    // not JSON: kept raw
  }
  return raw;
}

/** Every key in LEDGER_KV as NDJSON lines `{"key","value"[,"expiration"]}`.
 *  `expiration` (epoch seconds) is kept so a restore does not make `evt:`
 *  replay markers permanent. A key that vanishes between the list and the read
 *  (an expiring `evt:` marker) is left out. Throws on any KV failure, so a
 *  partial export is never written. */
export async function exportLedger(kv: KvNamespace & KvBulkGet): Promise<string[]> {
  const lines: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix: "", ...(cursor ? { cursor } : {}) });
    for (let i = 0; i < page.keys.length; i += KV_BULK_GET_MAX) {
      const batch = page.keys.slice(i, i + KV_BULK_GET_MAX);
      const values = await kv.get(
        batch.map((k) => k.name),
        "text",
      );
      for (const k of batch) {
        const raw = values.get(k.name);
        if (raw === null || raw === undefined) continue;
        lines.push(
          JSON.stringify({
            key: k.name,
            value: exportValue(raw),
            ...(typeof k.expiration === "number" ? { expiration: k.expiration } : {}),
          }),
        );
      }
    }
    if (page.list_complete) return lines;
    // An incomplete page with no cursor cannot be continued; stopping here
    // would write a short export that looks complete.
    if (!page.cursor) throw new Error("incomplete KV list without a cursor");
    cursor = page.cursor;
  }
}

/** Delete exports whose key date is `retentionDays` or more days before the
 *  UTC day of `nowMs`. Keys that are not export keys are never touched. */
export async function pruneBackups(
  bucket: R2BucketLike,
  nowMs: number,
  retentionDays: number,
): Promise<number> {
  const today = Math.floor(nowMs / DAY_MS);
  const old: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix: LEDGER_BACKUP_PREFIX, ...(cursor ? { cursor } : {}) });
    for (const o of page.objects) {
      const day = backupKeyDay(o.key);
      if (day !== null && today - day >= retentionDays) old.push(o.key);
    }
    if (!page.truncated) break;
    if (!page.cursor) throw new Error("truncated R2 list without a cursor");
    cursor = page.cursor;
  }
  for (let i = 0; i < old.length; i += R2_DELETE_MAX) {
    await bucket.delete(old.slice(i, i + R2_DELETE_MAX));
  }
  return old.length;
}

/** One backup run. Never throws: every failure comes back as `failed` with a
 *  coarse cause. Old exports are pruned only after today's export is written,
 *  so a job that has been failing for N days does not delete every good one. */
export async function runLedgerBackup(env: WorkerEnv, nowMs: number): Promise<BackupOutcome> {
  const bucket = env.LEDGER_BACKUP;
  if (!bucket) return { status: "skipped" };
  const key = backupObjectKey(nowMs);
  let lines: string[];
  try {
    lines = await exportLedger(env.LEDGER_KV);
  } catch {
    return { status: "failed", cause: "export", key };
  }
  const body = lines.length ? `${lines.join("\n")}\n` : "";
  // R2 reports the stored size, so the log line needs no third copy of the
  // export just to count its bytes.
  let bytes: number | undefined;
  try {
    const stored = await bucket.put(key, body, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
    if (typeof stored?.size === "number") bytes = stored.size;
  } catch {
    return { status: "failed", cause: "write", key, records: lines.length };
  }
  const retentionDays = parseRetentionDays(env.LEDGER_BACKUP_RETENTION_DAYS);
  if (retentionDays === null) {
    return { status: "failed", cause: "retention-config", key, records: lines.length };
  }
  let pruned: number;
  try {
    pruned = await pruneBackups(bucket, nowMs, retentionDays);
  } catch {
    return { status: "failed", cause: "prune", key, records: lines.length };
  }
  return {
    status: "written",
    key,
    records: lines.length,
    ...(bytes !== undefined ? { bytes } : {}),
    pruned,
  };
}

/** Log a backup failure and alert on it. Never rejects. */
async function raiseBackupAlert(env: WorkerEnv, nowMs: number, cause: BackupCause): Promise<void> {
  const entry: LogEntry = {
    result: "error",
    ts: Math.floor(nowMs / 1000),
    stage: "backup",
    backupCause: cause,
  };
  console.log(JSON.stringify(entry));
  try {
    // The claim reads the clock now, like the delivery check's, rather than
    // the run's start time.
    const key = alertThrottleKey(entry);
    const claimAt = Date.now();
    const token = claimAlert(key, claimAt);
    if (token === null) return;
    const delivered = await sendOperatorAlert(env, entry).catch(() => {
      logUndeliverable(entry, true);
      return false;
    });
    if (delivered) confirmAlert(key, token, claimAt);
  } catch {
    // An alert that fails to send must not fail the cron.
  }
}

/** The dead-man check, run by the 13:00 delivery-check cron: today's export
 *  (written at 04:00) must exist. Without it, a deploy that dropped the backup
 *  cron, a cron string out of step with LEDGER_BACKUP_CRON, or a run the runtime
 *  killed would all be silent. One R2 `head`. It is not a KV operation, but
 *  KV's limits page puts KV and R2 under one 1,000-operation per-invocation
 *  limit ("for example, 500 Workers KV reads and 500 R2 reads",
 *  developers.cloudflare.com/kv/platform/limits, footnote 1), so it is counted
 *  with the delivery check's 902: 903 in all. (The Workers limits page has
 *  given Paid 10,000 subrequests per invocation since 2026-02; the stricter
 *  KV figure is the one budgeted here until the two pages agree.)
 *  Skipped without the binding (the sandbox). Never rejects. Returns whether it
 *  alerted. */
export async function checkTodaysBackup(env: WorkerEnv, nowMs: number): Promise<boolean> {
  const bucket = env.LEDGER_BACKUP;
  if (!bucket) return false;
  let cause: BackupCause | null;
  try {
    cause = (await bucket.head(backupObjectKey(nowMs))) === null ? "missing" : null;
  } catch {
    cause = "unverified";
  }
  if (cause === null) return false;
  await raiseBackupAlert(env, nowMs, cause);
  return true;
}

/** The backup cron: run, log one line (counts and the object key only, never a
 *  value), and alert on failure. Never rejects, so it cannot fail the cron. */
export async function scheduledLedgerBackup(env: WorkerEnv, nowMs: number): Promise<BackupOutcome> {
  const ts = Math.floor(nowMs / 1000);
  const outcome = await runLedgerBackup(env, nowMs).catch(
    (): BackupOutcome => ({ status: "failed", cause: "export" }),
  );
  if (outcome.status === "skipped") {
    // One line a day, no alert: the expected state before the bucket exists,
    // and always on the sandbox Worker, which binds no bucket.
    console.log(
      JSON.stringify({ result: "backup-skipped", ts, stage: "backup", reason: "no-binding" }),
    );
    return outcome;
  }
  if (outcome.status === "written") {
    const { key, records, bytes, pruned } = outcome;
    console.log(
      JSON.stringify({
        result: "backup-written",
        ts,
        stage: "backup",
        key,
        records,
        bytes,
        pruned,
      }),
    );
    return outcome;
  }
  await raiseBackupAlert(env, nowMs, outcome.cause);
  return outcome;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const log = (entry: LogEntry) => {
      console.log(JSON.stringify(entry));
      // Alert AFTER logging and outside the response path — `waitUntil` keeps
      // the isolate alive for the send without delaying Paddle's 200/500.
      // `ctx` is always supplied by the real runtime; the optional guard keeps
      // the handler callable from a two-arg test harness. Falling back to a
      // floating promise (with its rejection swallowed) is right here: an alert
      // must never be able to fail the webhook it is reporting on.
      // Confirmed only on delivery; a cancelled task never confirms, and its
      // lease lapses on its own (#2710).
      if (!isAlertable(entry)) return;
      const key = alertThrottleKey(entry);
      const claimAt = Date.now();
      const token = claimAlert(key, claimAt);
      if (token === null) return;
      const pending = sendOperatorAlert(env, entry)
        .then((delivered) => {
          if (delivered) confirmAlert(key, token, claimAt);
        })
        .catch(() => logUndeliverable(entry, true));
      if (ctx) ctx.waitUntil(pending);
    };

    // Import the signing key up front — a bad/missing key fails closed (503)
    // before any webhook processing. So does a key no shipped build trusts: its
    // licenses would fail verification on every device, and the buyer would be
    // told their key is bad, after the sale had already gone through.
    // `!signerCache` is not redundant: on a cold isolate with the secret unset,
    // `signerCache?.pem` and the key are both undefined and compare equal, so the
    // import would be skipped and the destructure below would throw a 500 that
    // logs and alerts nothing.
    if (!signerCache || signerCache.pem !== env.TANDEM_PRIVATE_KEY) {
      try {
        const key = await importPkcs8Ed25519(env.TANDEM_PRIVATE_KEY);
        const keyId = await keyIdOfPkcs8Ed25519(env.TANDEM_PRIVATE_KEY);
        if (!trustedKeyIds.includes(keyId)) throw new Error("untrusted signing key");
        signerCache = { pem: env.TANDEM_PRIVATE_KEY, signBytes: webCryptoSigner(key), keyId };
      } catch {
        log({ result: "error", ts: Math.floor(Date.now() / 1000), stage: "config" });
        return jsonResponse(503);
      }
    }
    const { signBytes, keyId } = signerCache;

    // Same fail-closed treatment as the signing key, and for the same reason: a
    // bad SUPPORT_EMAIL is not detectable from a successful-looking response.
    //
    // WHY HERE and not at the point of use in `sendViaResend`: by the time the
    // email is composed the license has already been minted, the entitlement
    // written to LICENSE_KV and the order recorded in the ledger. A point-of-use
    // refusal would leave an issued-but-undeliverable license behind and a 500
    // retry loop that can never succeed, and it would only fire for buyers —
    // i.e. after a bad deploy has already cost a sale. Checking before any
    // webhook processing means nothing durable is written, Paddle simply
    // re-delivers, and the untouched event is fulfilled once the var is fixed.
    //
    // All the problem kinds share one stage: they name the same `[vars]` line
    // and the operator reads the value to tell them apart. What the stage must
    // distinguish is this from the signing key's `config` — different fix.
    if (supportEmailProblem(env.SUPPORT_EMAIL) !== null) {
      log({
        result: "error",
        ts: Math.floor(Date.now() / 1000),
        stage: "config-support-email",
      });
      return jsonResponse(503);
    }

    // Same treatment, same reason, one stage further: RESEND_FROM.
    //
    // WHY HERE and not at the point of use in `sendViaResend`. That guard is a
    // bare `!env.RESEND_FROM`, which the SHIPPED value passes — the deploy
    // template's `REPLACE_WITH_VERIFIED_SENDER` is present, just not a sender.
    // Resend answers 422, the handler collapses to a retryable 500, and Paddle
    // retries until it marks the notification failed — AFTER the license was minted, the
    // entitlement written to LICENSE_KV and the order recorded in the ledger.
    // The buyer is charged, the license exists, and the email never sends.
    // Checking here means nothing durable is written, the untouched event is
    // simply re-delivered once the var is fixed, and the failure is visible on
    // the first request rather than the first sale.
    //
    // An UNSET value fails here too, deliberately: `if (env.RESEND_FROM && …)`
    // would keep the old point-of-use behaviour for the one case a fresh deploy
    // is most likely to hit. Its own stage, because the stage is the only thing
    // telling an operator which `[vars]` line to edit.
    if (resendFromProblem(env.RESEND_FROM) !== null) {
      log({
        result: "error",
        ts: Math.floor(Date.now() / 1000),
        stage: "config-resend-from",
      });
      return jsonResponse(503);
    }

    const configFail = (stage: FailStage) => {
      log({ result: "error", ts: Math.floor(Date.now() / 1000), stage });
      return jsonResponse(503);
    };
    const apiKey = env.PADDLE_API_KEY;
    const apiBase = paddleApiBase(apiKey);
    if (!apiKey || !apiBase) return configFail("config-paddle-api-key");
    const priceIds = parsePriceIds(env.PADDLE_PRICE_IDS);
    if (!priceIds) return configFail("config-price-ids");
    // A live key never runs in a test-mode Worker. A sandbox key may run with
    // `production` (the ops §8 end-to-end setup) only because it must also
    // carry SANDBOX_SIGNING_UNTIL: a sandbox Worker signs with the PRODUCTION
    // key, and a sandbox checkout needs only a public token and the 4242 test
    // card, so a forgotten one would mint real licenses forever.
    const isTest = isTestEnv(env);
    if (apiKey.startsWith("pdl_live_") && isTest) return configFail("config-env-mismatch");
    if (
      apiKey.startsWith("pdl_sdbx_") &&
      !sandboxSigningAllowed(env.SANDBOX_SIGNING_UNTIL, Date.now())
    ) {
      return configFail("config-sandbox-until");
    }
    let sandboxBuyers: ReadonlySet<string> | undefined;
    if (apiKey.startsWith("pdl_sdbx_")) {
      sandboxBuyers = emailSetOf(env.SANDBOX_BUYER_EMAILS ?? "");
      // Every entry must be address-shaped, so the shipped placeholder 503s
      // like every other one instead of silently ignoring every test order.
      if (sandboxBuyers.size === 0 || [...sandboxBuyers].some((e) => !EMAIL_SHAPE.test(e))) {
        return configFail("config-sandbox-buyers");
      }
    }

    const grandfatherSet = grandfatherSetOf(env.GRANDFATHER_EMAILS ?? "");

    return handleIssuance(request, {
      webhookSecret: env.PADDLE_WEBHOOK_SECRET,
      signBytes,
      keyId,
      entitlementKv: env.LICENSE_KV,
      ledgerKv: env.LEDGER_KV,
      sendEmail: (to, blob) => sendViaResend(env, to, blob),
      isGrandfathered: (email) => grandfatherSet.has(email.toLowerCase().trim()),
      hasGrandfathers: grandfatherSet.size > 0,
      ...(sandboxBuyers ? { sandboxBuyers } : {}),
      lookupCustomer: (id) => lookupViaPaddle(apiKey, apiBase, id),
      priceIds,
      isTest,
      now: () => Date.now(),
      newLicenseId: () => globalThis.crypto.randomUUID(),
      log,
    });
  },

  async scheduled(controller: unknown, env: WorkerEnv, ctx?: ExecutionContext): Promise<void> {
    const cron = (controller as { cron?: unknown } | null | undefined)?.cron;
    if (cron === LEDGER_BACKUP_CRON) {
      const backup = scheduledLedgerBackup(env, Date.now());
      if (ctx) ctx.waitUntil(backup);
      await backup;
      return;
    }
    if (typeof cron === "string" && cron !== DELIVERY_CHECK_CRON) {
      // A cron string this build does not know: run the delivery check as
      // before, and say so. A backup cron edited out of step lands here, and
      // the dead-man check below alerts on the export it did not write.
      console.log(
        JSON.stringify({ result: "cron-unrecognised", ts: Math.floor(Date.now() / 1000), cron }),
      );
    }
    const check = runDeliveryCheck(env, Date.now()).catch(async () => {
      // A check that cannot run must never read as healthy, so a throw alerts,
      // past the throttle: an earlier alert holding the key (a five-minute slot
      // once delivered, a one-minute lease otherwise) may have been about
      // something else entirely. The alert itself must not fail the
      // cron.
      try {
        return await raiseDeliveryCheckAlert(env, Date.now(), { causes: ["cannot-run"] }, true);
      } catch {
        return false;
      }
    });
    // After the check, never instead of it: its result is untouched, and
    // `checkTodaysBackup` never rejects.
    const run = check.then(async (alerted) => {
      await checkTodaysBackup(env, Date.now());
      return alerted;
    });
    if (ctx) ctx.waitUntil(run);
    await run;
  },
};
